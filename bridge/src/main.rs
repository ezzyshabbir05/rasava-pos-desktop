mod db;
mod lease;

use anyhow::Result;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::env;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tracing_subscriber::EnvFilter;

use crate::db::{LocalDb, LocalIdentity, LocalLicense, LocalOutlet};
use crate::lease::{
    default_trusted_keys, evaluate_offline_state, generate_device_keypair_b64, verify_license_lease,
    DEFAULT_API_BASE_URL,
};

#[derive(Clone)]
struct AppState {
    db: Arc<LocalDb>,
    http: reqwest::Client,
    bridge_token: String,
    default_api_url: String,
}

#[derive(Debug, Deserialize)]
struct CloudPairResponse {
    device_id: String,
    device_code: String,
    device_role: String,
    device_token: String,
    server_ed25519_kid: String,
    server_ed25519_pubkey_b64: String,
    outlet: CloudOutletSnapshot,
    license_lease_jwt: String,
    server_time_utc: DateTime<Utc>,
}

#[derive(Debug, Deserialize)]
struct CloudHeartbeatResponse {
    device_status: String,
    outlet: CloudOutletSnapshot,
    license_lease_jwt: String,
    server_time_utc: DateTime<Utc>,
}

#[derive(Debug, Deserialize)]
struct CloudOutletSnapshot {
    outlet_id: String,
    tenant_id: String,
    outlet_code: String,
    trade_name: String,
    legal_name: String,
    gstin: Option<String>,
    gst_state_code: Option<String>,
    fssai_number: Option<String>,
    address_line1: String,
    city: String,
    state_name: String,
    pincode: String,
    phone: String,
    timezone: String,
    financial_year_start: i64,
    day_cutoff_hour: i64,
}

#[derive(Debug, Deserialize)]
struct CloudErrorEnvelope {
    error: CloudErrorDetail,
}

#[derive(Debug, Deserialize)]
struct CloudErrorDetail {
    code: String,
    message: String,
}

#[derive(Debug, Deserialize)]
struct LocalPairRequest {
    sync_code: String,
    device_name: String,
    api_base_url: Option<String>,
    os_info: Option<String>,
    app_version: Option<String>,
}

#[derive(Debug, Serialize)]
struct BridgeError {
    error: BridgeErrorPayload,
}

#[derive(Debug, Serialize)]
struct BridgeErrorPayload {
    code: String,
    message: String,
}

fn json_err(status: StatusCode, code: &str, message: impl Into<String>) -> (StatusCode, Json<BridgeError>) {
    (status, Json(BridgeError { error: BridgeErrorPayload { code: code.into(), message: message.into() } }))
}

fn require_bridge_token(headers: &HeaderMap, expected: &str) -> Result<(), (StatusCode, Json<BridgeError>)> {
    let got = headers.get("x-bridge-token").and_then(|v| v.to_str().ok()).unwrap_or("");
    if got != expected {
        return Err(json_err(StatusCode::UNAUTHORIZED, "INVALID_BRIDGE_TOKEN", "Unauthorized local request"));
    }
    Ok(())
}

fn build_status_payload(state: &AppState) -> serde_json::Value {
    let now = Utc::now().timestamp();
    let ident = state.db.load_identity().ok().flatten();
    let outlet = state.db.load_outlet().ok().flatten();
    let lic = state.db.load_license().ok().flatten();
    let db_info = serde_json::json!({
        "path": state.db.path,
        "journal_mode": state.db.journal_mode(),
        "size_bytes": state.db.file_size_bytes(),
    });

    let (Some(ident), Some(outlet), Some(lic)) = (ident, outlet, lic) else {
        return serde_json::json!({
            "paired": false,
            "license_state": "UNPAIRED",
            "default_api_url": state.default_api_url,
            "db": db_info,
        });
    };

    let keys = default_trusted_keys(Some(&ident.server_kid), Some(&ident.server_pubkey_b64));
    let (effective, hdr, claims, days_remaining) = evaluate_offline_state(
        &lic.license_lease_jwt, &ident.device_status, lic.last_seen_wall_utc, now, &keys,
    );
    if effective != "CLOCK_TAMPER_LOCK" {
        let _ = state.db.bump_wall_watermark(now);
    }

    serde_json::json!({
        "paired": true,
        "license_state": effective,
        "days_remaining": days_remaining,
        "lease_kid": hdr.map(|h| h.kid),
        "lease_version": claims.as_ref().map(|c| c.license_version).unwrap_or(lic.license_version),
        "api_base_url": ident.api_base_url,
        "device": {
            "device_id": ident.device_id, "device_code": ident.device_code,
            "device_name": ident.device_name, "device_role": ident.device_role,
            "device_status": ident.device_status, "paired_at": ident.paired_at,
        },
        "outlet": outlet,
        "license": {
            "plan_code": lic.plan_code, "plan_name": lic.plan_name, "status": effective,
            "valid_until_utc": lic.valid_until_utc, "grace_until_utc": lic.grace_until_utc,
            "last_cloud_sync_utc": lic.last_cloud_sync_utc, "last_seen_wall_utc": lic.last_seen_wall_utc,
        },
        "db": db_info,
    })
}

async fn local_health() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "status": "ok", "service": "rasava-local-bridge" }))
}

async fn local_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(build_status_payload(&state)))
}

async fn local_pair(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<LocalPairRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let sync_code = req.sync_code.trim();
    let device_name = req.device_name.trim();
    if sync_code.is_empty() || device_name.is_empty() {
        return Err(json_err(StatusCode::BAD_REQUEST, "MISSING_FIELDS", "Sync Code and terminal name are required"));
    }
    let api_base = req.api_base_url.as_deref().map(str::trim).filter(|s| !s.is_empty())
        .unwrap_or(&state.default_api_url).trim_end_matches('/').to_string();

    let (priv_b64, pub_b64) = generate_device_keypair_b64();
    let url = format!("{api_base}/api/v1/devices/pair");
    let now = Utc::now().timestamp();

    let resp = state.http.post(&url).json(&serde_json::json!({
        "sync_code": sync_code, "device_name": device_name,
        "device_pubkey_b64": pub_b64, "os_info": req.os_info, "app_version": req.app_version,
    })).send().await.map_err(|e| {
        let _ = state.db.add_sync_log("PAIR", "OFFLINE", &e.to_string(), now);
        json_err(StatusCode::BAD_GATEWAY, "CLOUD_UNREACHABLE", format!("Could not reach {api_base}: {e}"))
    })?;

    if !resp.status().is_success() {
        let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_REQUEST);
        let text = resp.text().await.unwrap_or_default();
        let (code, msg) = serde_json::from_str::<CloudErrorEnvelope>(&text)
            .map(|e| (e.error.code, e.error.message))
            .unwrap_or_else(|_| ("PAIR_FAILED".into(), format!("Pairing rejected ({status})")));
        let _ = state.db.add_sync_log("PAIR", "ERROR", &msg, now);
        return Err(json_err(status, &code, msg));
    }

    let data = resp.json::<CloudPairResponse>().await
        .map_err(|e| json_err(StatusCode::BAD_GATEWAY, "BAD_CLOUD_RESPONSE", e.to_string()))?;

    let keys = default_trusted_keys(Some(&data.server_ed25519_kid), Some(&data.server_ed25519_pubkey_b64));
    let (_, claims) = verify_license_lease(&data.license_lease_jwt, &keys).map_err(|e| {
        let _ = state.db.add_sync_log("PAIR", "ERROR", &e.to_string(), now);
        json_err(StatusCode::BAD_GATEWAY, "LEASE_VERIFY_FAILED", e.to_string())
    })?;

    let server_ts = data.server_time_utc.timestamp();
    let ident = LocalIdentity {
        device_id: data.device_id, tenant_id: data.outlet.tenant_id.clone(), outlet_id: data.outlet.outlet_id.clone(),
        device_code: data.device_code.clone(), device_name: device_name.into(), device_role: data.device_role,
        device_status: "ACTIVE".into(), device_privkey_b64: priv_b64, device_pubkey_b64: pub_b64,
        device_token: data.device_token, api_base_url: api_base, server_kid: data.server_ed25519_kid,
        server_pubkey_b64: data.server_ed25519_pubkey_b64, paired_at: server_ts,
    };
    let outlet = LocalOutlet {
        outlet_id: data.outlet.outlet_id, tenant_id: data.outlet.tenant_id, outlet_code: data.outlet.outlet_code,
        trade_name: data.outlet.trade_name, legal_name: data.outlet.legal_name, gstin: data.outlet.gstin,
        gst_state_code: data.outlet.gst_state_code, fssai_number: data.outlet.fssai_number,
        address_line1: data.outlet.address_line1, city: data.outlet.city, state_name: data.outlet.state_name,
        pincode: data.outlet.pincode, phone: data.outlet.phone, timezone: data.outlet.timezone,
        financial_year_start: data.outlet.financial_year_start, day_cutoff_hour: data.outlet.day_cutoff_hour,
        synced_at: server_ts,
    };
    let lic = LocalLicense {
        license_lease_jwt: data.license_lease_jwt, plan_code: claims.plan_code, plan_name: claims.plan_name,
        status: format!("{:?}", claims.status).to_uppercase(), valid_until_utc: claims.valid_until_utc,
        grace_until_utc: claims.grace_until_utc, license_version: claims.license_version,
        last_cloud_sync_utc: server_ts, last_seen_wall_utc: server_ts.max(now),
    };

    state.db.save_pair_state(&ident, &outlet, &lic)
        .map_err(|e| json_err(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()))?;
    let _ = state.db.add_sync_log("PAIR", "SUCCESS", &format!("Paired {} ({}) to {}", device_name, data.device_code, outlet.trade_name), server_ts);
    Ok(Json(build_status_payload(&state)))
}

async fn local_sync(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let now = Utc::now().timestamp();
    let ident = state.db.load_identity().ok().flatten()
        .ok_or_else(|| json_err(StatusCode::BAD_REQUEST, "NOT_PAIRED", "Device is not paired"))?;

    let url = format!("{}/api/v1/devices/heartbeat", ident.api_base_url);
    let resp = match state.http.post(&url).bearer_auth(&ident.device_token)
        .json(&serde_json::json!({ "app_version": env!("CARGO_PKG_VERSION") })).send().await {
        Ok(r) => r,
        Err(e) => {
            let _ = state.db.add_sync_log("HEARTBEAT", "OFFLINE", &e.to_string(), now);
            let mut payload = build_status_payload(&state);
            payload["online"] = serde_json::json!(false);
            payload["sync_message"] = serde_json::json!("Offline — using verified local license lease");
            return Ok(Json(payload));
        }
    };

    if !resp.status().is_success() {
        let msg = format!("Cloud heartbeat returned {}", resp.status());
        let _ = state.db.add_sync_log("HEARTBEAT", "ERROR", &msg, now);
        return Err(json_err(StatusCode::BAD_GATEWAY, "SYNC_FAILED", msg));
    }

    let hb = resp.json::<CloudHeartbeatResponse>().await
        .map_err(|e| json_err(StatusCode::BAD_GATEWAY, "BAD_CLOUD_RESPONSE", e.to_string()))?;
    let keys = default_trusted_keys(Some(&ident.server_kid), Some(&ident.server_pubkey_b64));
    let (_, claims) = verify_license_lease(&hb.license_lease_jwt, &keys)
        .map_err(|e| json_err(StatusCode::BAD_GATEWAY, "LEASE_VERIFY_FAILED", e.to_string()))?;

    let server_ts = hb.server_time_utc.timestamp();
    let outlet = LocalOutlet {
        outlet_id: hb.outlet.outlet_id, tenant_id: hb.outlet.tenant_id, outlet_code: hb.outlet.outlet_code,
        trade_name: hb.outlet.trade_name, legal_name: hb.outlet.legal_name, gstin: hb.outlet.gstin,
        gst_state_code: hb.outlet.gst_state_code, fssai_number: hb.outlet.fssai_number,
        address_line1: hb.outlet.address_line1, city: hb.outlet.city, state_name: hb.outlet.state_name,
        pincode: hb.outlet.pincode, phone: hb.outlet.phone, timezone: hb.outlet.timezone,
        financial_year_start: hb.outlet.financial_year_start, day_cutoff_hour: hb.outlet.day_cutoff_hour,
        synced_at: server_ts,
    };
    let lic = LocalLicense {
        license_lease_jwt: hb.license_lease_jwt, plan_code: claims.plan_code, plan_name: claims.plan_name,
        status: format!("{:?}", claims.status).to_uppercase(), valid_until_utc: claims.valid_until_utc,
        grace_until_utc: claims.grace_until_utc, license_version: claims.license_version,
        last_cloud_sync_utc: server_ts, last_seen_wall_utc: server_ts,
    };
    state.db.update_sync_snapshot(&hb.device_status, &outlet, &lic)
        .map_err(|e| json_err(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()))?;
    let _ = state.db.add_sync_log("HEARTBEAT", "SUCCESS", &format!("Synced license v{} ({})", lic.license_version, hb.device_status), server_ts);

    let mut payload = build_status_payload(&state);
    payload["online"] = serde_json::json!(true);
    payload["sync_message"] = serde_json::json!("Synced with Rasava Cloud");
    Ok(Json(payload))
}

async fn local_sync_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let logs = state.db.list_sync_logs(50)
        .map_err(|e| json_err(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()))?;
    Ok(Json(serde_json::json!({ "logs": logs })))
}

async fn local_unlink(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let now = Utc::now().timestamp();
    if let Some(ident) = state.db.load_identity().ok().flatten() {
        let url = format!("{}/api/v1/devices/unlink", ident.api_base_url);
        let _ = state.http.post(&url).bearer_auth(&ident.device_token).send().await;
    }
    state.db.wipe_pairing()
        .map_err(|e| json_err(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()))?;
    let _ = state.db.add_sync_log("UNLINK", "SUCCESS", "Device unlinked locally", now);
    Ok(Json(build_status_payload(&state)))
}

fn parse_arg(args: &[String], flag: &str) -> Option<String> {
    args.windows(2).find(|w| w[0] == flag).map(|w| w[1].clone())
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        .init();

    let args: Vec<String> = env::args().collect();
    let port: u16 = parse_arg(&args, "--port").and_then(|s| s.parse().ok()).unwrap_or(17890);
    let bridge_token = parse_arg(&args, "--token").unwrap_or_else(|| "dev-local-token".into());
    let data_dir = parse_arg(&args, "--data-dir").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("./rasava-local-data"));
    let default_api_url = parse_arg(&args, "--api-url").unwrap_or_else(|| DEFAULT_API_BASE_URL.to_string()).trim_end_matches('/').to_string();

    let db_path = data_dir.join("rasava-local.sqlite");
    let db = Arc::new(LocalDb::open(&db_path)?);
    let http = reqwest::Client::builder().timeout(Duration::from_secs(12)).build()?;

    let app = Router::new()
        .route("/local/health", get(local_health))
        .route("/local/status", get(local_status))
        .route("/local/pair", post(local_pair))
        .route("/local/sync", post(local_sync))
        .route("/local/sync-logs", get(local_sync_logs))
        .route("/local/unlink", post(local_unlink))
        .with_state(AppState { db, http, bridge_token, default_api_url });

    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!("rasava-local-bridge listening on http://{addr}");
    axum::serve(listener, app).await?;
    Ok(())
}
