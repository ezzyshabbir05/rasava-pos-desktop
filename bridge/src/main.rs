mod catalog;
mod db;
mod dpapi;
mod lan_hub;
mod lease;
mod ops;
mod pos;
mod printer;
mod staff;
mod sync;

use anyhow::Result;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::IntoResponse;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::convert::Infallible;
use std::env;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::sync::broadcast;
use tracing_subscriber::EnvFilter;

use crate::db::{LocalDb, LocalIdentity, LocalLicense, LocalOutlet};
use crate::lease::{
    default_trusted_keys, evaluate_offline_state_bound, generate_device_keypair_b64,
    hardware_fingerprint_hash, is_pinned_server_key_valid, is_valid_sync_code_format,
    sign_device_pop, verify_license_lease, DeviceRole, LeaseEvalInput, DEFAULT_API_BASE_URL,
};
use crate::staff::{local_staff_login, local_staff_logout, local_staff_pin_verify};
use crate::sync::{
    perform_delta_pull, perform_heartbeat, spawn_background_daemon, spawn_realtime_sse_daemon,
    CloudErrorEnvelope, CloudOutletSnapshot,
};

pub(crate) const HEARTBEAT_INTERVAL_LIVE_SECS: u64 = 15 * 60;
pub(crate) const HEARTBEAT_INTERVAL_FALLBACK_SECS: u64 = 5 * 60;
pub(crate) const DAILY_BACKUP_INTERVAL_SECS: i64 = 24 * 3600;
pub(crate) const BACKUP_KEEP_COUNT: usize = 7;

#[derive(Clone)]
pub(crate) struct AppState {
    pub db: Arc<LocalDb>,
    pub http: reqwest::Client,
    pub sse_http: reqwest::Client,
    pub bridge_token: String,
    pub lan_port: u16,
    pub backup_dir: PathBuf,
    pub db_integrity: String,
    pub clock_skew_secs: Arc<AtomicI64>,
    pub realtime_connected: Arc<AtomicBool>,
    pub cloud_reachable: Arc<AtomicBool>,
    pub last_sync_error: Arc<RwLock<Option<String>>>,
    pub app_update: Arc<RwLock<serde_json::Value>>,
    pub local_events: broadcast::Sender<serde_json::Value>,
    pub heartbeat_lock: Arc<tokio::sync::Mutex<()>>,
    pub delta_pull_lock: Arc<tokio::sync::Mutex<()>>,
}

impl AppState {
    pub(crate) fn sync_state_str(&self) -> &'static str {
        if self.realtime_connected.load(Ordering::Relaxed) {
            "LIVE"
        } else if self.cloud_reachable.load(Ordering::Relaxed) {
            if self.last_sync_error.read().ok().and_then(|v| v.clone()).is_some() {
                "ERROR"
            } else {
                "ONLINE"
            }
        } else {
            "OFFLINE"
        }
    }

    pub(crate) fn set_last_error(&self, err: Option<String>) {
        if let Ok(mut w) = self.last_sync_error.write() {
            *w = err;
        }
    }

    pub(crate) fn emit_local(&self, event_type: &str) {
        let _ = self.local_events.send(serde_json::json!({
            "type": event_type,
            "sync_state": self.sync_state_str(),
            "realtime_connected": self.realtime_connected.load(Ordering::Relaxed),
            "cloud_reachable": self.cloud_reachable.load(Ordering::Relaxed),
            "ts": Utc::now().timestamp(),
        }));
    }
}

#[derive(Debug, Deserialize)]
struct CloudPairResponse {
    device_id: String,
    device_code: String,
    device_name: String,
    device_role: String,
    device_token: String,
    server_ed25519_kid: String,
    server_ed25519_pubkey_b64: String,
    outlet: CloudOutletSnapshot,
    license_lease_jwt: String,
    server_time_utc: DateTime<Utc>,
}

#[derive(Debug, Deserialize)]
struct LocalUnlinkRequest {
    #[serde(default)]
    force_offline: bool,
}

#[derive(Debug, Deserialize)]
struct LocalPreviewRequest {
    sync_code: String,
}

#[derive(Debug, Deserialize)]
struct LocalPairRequest {
    sync_code: String,
    os_info: Option<String>,
    app_version: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct BridgeError {
    error: BridgeErrorPayload,
}

#[derive(Debug, Serialize)]
struct BridgeErrorPayload {
    code: String,
    message: String,
}

pub(crate) fn json_err(status: StatusCode, code: &str, message: impl Into<String>) -> (StatusCode, Json<BridgeError>) {
    (status, Json(BridgeError { error: BridgeErrorPayload { code: code.into(), message: message.into() } }))
}

pub(crate) fn require_bridge_token(headers: &HeaderMap, expected: &str) -> Result<(), (StatusCode, Json<BridgeError>)> {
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
        "integrity": state.db_integrity,
        "last_backup": state.db.latest_backup_info(&state.backup_dir),
    });

    let (Some(ident), Some(outlet), Some(lic)) = (ident, outlet, lic) else {
        return serde_json::json!({
            "paired": false,
            "license_state": "UNPAIRED",
            "db": db_info,
        });
    };

    let keys = default_trusted_keys(Some(&ident.server_kid), Some(&ident.server_pubkey_b64));
    let (effective, hdr, claims, days_remaining) = evaluate_offline_state_bound(
        &LeaseEvalInput {
            lease_jwt: &lic.license_lease_jwt,
            device_status: &ident.device_status,
            expected_device_id: &ident.device_id,
            expected_tenant_id: &ident.tenant_id,
            expected_outlet_id: &ident.outlet_id,
            last_seen_wall_utc: lic.last_seen_wall_utc,
            now_utc: now,
        },
        &keys,
    );
    if effective != "CLOCK_TAMPER_LOCK" {
        let _ = state.db.bump_wall_watermark(now);
    }

    let revoked_reason = if effective == "REVOKED" {
        state.db.latest_revoked_reason()
    } else {
        None
    };

    let app_update = state
        .app_update
        .read()
        .map(|v| v.clone())
        .unwrap_or_else(|_| serde_json::json!({ "status": "OK" }));
    let last_sync_error = state.last_sync_error.read().ok().and_then(|v| v.clone());
    let (settings_v, staff_v, catalog_v, tables_v) = state.db.load_cursors();

    serde_json::json!({
        "paired": true,
        "license_state": effective,
        "revoked_reason": revoked_reason,
        "days_remaining": days_remaining,
        "sync_state": state.sync_state_str(),
        "realtime_connected": state.realtime_connected.load(Ordering::Relaxed),
        "cloud_reachable": state.cloud_reachable.load(Ordering::Relaxed),
        "last_sync_error": last_sync_error,
        "sync_cursors": {
            "settings_version": settings_v,
            "staff_version": staff_v,
            "catalog_version": catalog_v,
            "tables_version": tables_v,
        },
        "clock_skew_secs": state.clock_skew_secs.load(Ordering::Relaxed),
        "app_update": app_update,
        "staff_count": state.db.active_staff_count(),
        "menu_count": state.db.active_menu_item_count(),
        "lease_kid": hdr.map(|h| h.kid),
        "lease_version": claims.as_ref().map(|c| c.license_version).unwrap_or(lic.license_version),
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
    Json(serde_json::json!({ "status": "ok", "service": "rasava-pos-bridge" }))
}

async fn local_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(build_status_payload(&state)))
}

async fn local_config(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(state.db.load_config_payload()))
}

async fn local_pair_preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<LocalPreviewRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let sync_code = req.sync_code.trim();
    if !is_valid_sync_code_format(sync_code) {
        return Err(json_err(
            StatusCode::BAD_REQUEST,
            "SYNC_CODE_INVALID_FORMAT",
            "Sync Code must be 12 characters (XXXX-XXXX-XXXX) without 0, O, 1, or I.",
        ));
    }
    let url = format!("{}/api/v1/devices/pair/preview", DEFAULT_API_BASE_URL.trim_end_matches('/'));
    let resp = state
        .http
        .post(&url)
        .json(&serde_json::json!({ "sync_code": sync_code }))
        .send()
        .await
        .map_err(|e| {
            tracing::warn!("cloud pair preview failed: {e}");
            json_err(
                StatusCode::BAD_GATEWAY,
                "CLOUD_UNREACHABLE",
                "Could not reach Rasava Cloud. Please check your internet connection.",
            )
        })?;
    if !resp.status().is_success() {
        let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_REQUEST);
        let text = resp.text().await.unwrap_or_default();
        let (code, msg) = serde_json::from_str::<CloudErrorEnvelope>(&text)
            .map(|e| (e.error.code, e.error.message))
            .unwrap_or_else(|_| ("PREVIEW_FAILED".into(), format!("Preview rejected ({status})")));
        return Err(json_err(status, &code, msg));
    }
    let data = resp
        .json::<serde_json::Value>()
        .await
        .map_err(|e| json_err(StatusCode::BAD_GATEWAY, "BAD_CLOUD_RESPONSE", e.to_string()))?;
    Ok(Json(data))
}

async fn local_pair(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<LocalPairRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let sync_code = req.sync_code.trim();
    if sync_code.is_empty() {
        return Err(json_err(StatusCode::BAD_REQUEST, "MISSING_FIELDS", "Sync Code is required"));
    }
    if !is_valid_sync_code_format(sync_code) {
        return Err(json_err(
            StatusCode::BAD_REQUEST,
            "SYNC_CODE_INVALID_FORMAT",
            "Sync Code must be 12 characters (XXXX-XXXX-XXXX) without 0, O, 1, or I.",
        ));
    }
    if state
        .db
        .load_identity()
        .ok()
        .flatten()
        .is_some_and(|existing| existing.device_status == "ACTIVE")
    {
        return Err(json_err(
            StatusCode::CONFLICT,
            "ALREADY_PAIRED",
            "This PC is already linked to a Master Station. Unlink it before pairing a new Sync Code.",
        ));
    }
    let (priv_b64, pub_b64) = generate_device_keypair_b64();
    let hw_hash = hardware_fingerprint_hash();
    let url = format!("{}/api/v1/devices/pair", DEFAULT_API_BASE_URL.trim_end_matches('/'));
    let now = Utc::now().timestamp();

    let resp = state.http.post(&url).json(&serde_json::json!({
        "sync_code": sync_code,
        "device_pubkey_b64": pub_b64,
        "hardware_id_hash": hw_hash,
        "os_info": req.os_info,
        "app_version": req.app_version,
    })).send().await.map_err(|e| {
        let _ = state.db.add_sync_log("PAIR", "OFFLINE", "Cloud unreachable", now);
        tracing::warn!("cloud pair request failed: {e}");
        json_err(
            StatusCode::BAD_GATEWAY,
            "CLOUD_UNREACHABLE",
            "Could not reach Rasava Cloud. Please check your internet connection.",
        )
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

    if !is_pinned_server_key_valid(&data.server_ed25519_kid, &data.server_ed25519_pubkey_b64) {
        let _ = state.db.add_sync_log("PAIR", "ERROR", "Server returned mismatched pinned Ed25519 key", now);
        return Err(json_err(
            StatusCode::BAD_GATEWAY,
            "SERVER_KEY_MISMATCH",
            "Cloud server signing key does not match the pinned Rasava public key.",
        ));
    }

    let keys = default_trusted_keys(Some(&data.server_ed25519_kid), Some(&data.server_ed25519_pubkey_b64));
    let (_, claims) = verify_license_lease(&data.license_lease_jwt, &keys).map_err(|e| {
        let _ = state.db.add_sync_log("PAIR", "ERROR", &e.to_string(), now);
        json_err(StatusCode::BAD_GATEWAY, "LEASE_VERIFY_FAILED", e.to_string())
    })?;
    if claims.device_id.to_string() != data.device_id
        || claims.outlet_id.to_string() != data.outlet.outlet_id
        || claims.tenant_id.to_string() != data.outlet.tenant_id
        || claims.device_role != DeviceRole::MasterPc
    {
        let _ = state.db.add_sync_log("PAIR", "ERROR", "License lease claims did not match paired Master Station identity", now);
        return Err(json_err(
            StatusCode::BAD_GATEWAY,
            "LEASE_IDENTITY_MISMATCH",
            "Signed lease claims did not match the paired Master Station.",
        ));
    }

    let server_ts = data.server_time_utc.timestamp();
    state.clock_skew_secs.store((server_ts - now).abs(), Ordering::Relaxed);
    let ident = LocalIdentity {
        device_id: data.device_id, tenant_id: data.outlet.tenant_id.clone(), outlet_id: data.outlet.outlet_id.clone(),
        device_code: data.device_code.clone(), device_name: data.device_name.clone(), device_role: data.device_role,
        device_status: "ACTIVE".into(), device_privkey_b64: priv_b64, device_pubkey_b64: pub_b64,
        device_token: data.device_token, server_kid: data.server_ed25519_kid,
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
    let _ = state.db.add_sync_log("PAIR", "SUCCESS", &format!("Paired {} ({}) to {}", data.device_name, data.device_code, outlet.trade_name), server_ts);
    state.cloud_reachable.store(true, Ordering::Relaxed);
    state.set_last_error(None);
    let _ = perform_delta_pull(&state, true).await;
    state.emit_local("PAIRED");
    Ok(Json(build_status_payload(&state)))
}

#[derive(Debug, Deserialize, Default)]
struct LocalSyncRequest {
    #[serde(default)]
    force_full: bool,
}

async fn local_sync(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let req: LocalSyncRequest = if body.is_empty() {
        LocalSyncRequest::default()
    } else {
        serde_json::from_slice(&body).unwrap_or_default()
    };
    let (online, msg) = perform_heartbeat(&state).await?;
    if online && req.force_full {
        let _ = perform_delta_pull(&state, true).await;
    }
    let mut payload = build_status_payload(&state);
    payload["online"] = serde_json::json!(online);
    payload["sync_message"] = serde_json::json!(if req.force_full && online {
        "Full sync completed".to_string()
    } else {
        msg
    });
    Ok(Json(payload))
}

async fn local_backup(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let info = state
        .db
        .create_backup(&state.backup_dir, BACKUP_KEEP_COUNT)
        .map_err(|e| json_err(StatusCode::INTERNAL_SERVER_ERROR, "BACKUP_FAILED", e.to_string()))?;
    let _ = state.db.add_sync_log("BACKUP", "SUCCESS", &format!("Created {}", info.file_name), info.created_at);
    Ok(Json(serde_json::json!({ "backup": info })))
}

async fn local_diagnostics(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let logs = state.db.list_sync_logs(50).unwrap_or_default();
    let ident = state.db.load_identity().ok().flatten();
    let outlet = state.db.load_outlet().ok().flatten();
    let hw_hash = hardware_fingerprint_hash();
    Ok(Json(serde_json::json!({
        "generated_at_utc": Utc::now().to_rfc3339(),
        "bridge_version": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "hardware_hash_prefix": &hw_hash[..12],
        "clock_skew_secs": state.clock_skew_secs.load(Ordering::Relaxed),
        "db": {
            "journal_mode": state.db.journal_mode(),
            "size_bytes": state.db.file_size_bytes(),
            "integrity": state.db_integrity,
            "last_backup": state.db.latest_backup_info(&state.backup_dir),
        },
        "device": ident.map(|i| serde_json::json!({
            "device_id": i.device_id,
            "device_code": i.device_code,
            "device_name": i.device_name,
            "device_role": i.device_role,
            "device_status": i.device_status,
            "server_kid": i.server_kid,
            "paired_at": i.paired_at,
        })),
        "outlet_code": outlet.map(|o| o.outlet_code),
        "recent_sync_logs": logs,
    })))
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

async fn local_shutdown(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    state.db.checkpoint_wal();
    tracing::info!("local bridge WAL checkpointed cleanly for shutdown");
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn local_unlink(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let req: LocalUnlinkRequest = if body.is_empty() {
        LocalUnlinkRequest { force_offline: false }
    } else {
        serde_json::from_slice(&body).unwrap_or(LocalUnlinkRequest { force_offline: false })
    };
    let now = Utc::now().timestamp();
    if let Some(ident) = state.db.load_identity().ok().flatten() {
        // If already marked REVOKED or UNLINKED, cloud has already invalidated the token;
        // wipe local state immediately even while offline.
        if ident.device_status == "ACTIVE" {
            let url = format!("{}/api/v1/devices/unlink", DEFAULT_API_BASE_URL.trim_end_matches('/'));
            let pop_sig = sign_device_pop(&ident.device_privkey_b64, &ident.device_id, now);
            let mut req_builder = state
                .http
                .post(&url)
                .bearer_auth(&ident.device_token)
                .header("x-device-timestamp", now.to_string());
            if let Some(sig) = pop_sig {
                req_builder = req_builder.header("x-device-signature", sig);
            }
            let cloud_ok = match req_builder.send().await {
                Ok(r) => {
                    r.status().is_success()
                        || r.status() == reqwest::StatusCode::FORBIDDEN
                        || r.status() == reqwest::StatusCode::UNAUTHORIZED
                        || r.status() == reqwest::StatusCode::NOT_FOUND
                }
                Err(_) => false,
            };
            if !cloud_ok && !req.force_offline {
                return Err(json_err(
                    StatusCode::CONFLICT,
                    "UNLINK_REQUIRES_ONLINE",
                    "Could not notify Rasava Cloud. Reconnect to unlink cleanly, or confirm force offline unlink (you will need to Revoke/Transfer on the dashboard).",
                ));
            }
        }
    }
    state.db.wipe_pairing()
        .map_err(|e| json_err(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()))?;
    state.realtime_connected.store(false, Ordering::Relaxed);
    let _ = state.db.add_sync_log("UNLINK", "SUCCESS", "Device unlinked locally", now);
    state.emit_local("UNLINKED");
    Ok(Json(build_status_payload(&state)))
}

async fn local_events(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let rx = state.local_events.subscribe();
    let stream = futures_util::stream::unfold(
        rx,
        |mut rx| async move {
            loop {
                match rx.recv().await {
                    Ok(v) => return Some((Ok::<Event, Infallible>(Event::default().data(v.to_string())), rx)),
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => return None,
                }
            }
        },
    );
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(20)).text("ping")))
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
    let lan_port: u16 = parse_arg(&args, "--lan-port").and_then(|s| s.parse().ok()).unwrap_or(7000);
    let bridge_token = parse_arg(&args, "--token").unwrap_or_else(|| "dev-local-token".into());
    let data_dir = parse_arg(&args, "--data-dir").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("./rasava-local-data"));

    let db_path = data_dir.join("rasava-local.sqlite");
    let backup_dir = data_dir.join("backups");
    let db = Arc::new(LocalDb::open(&db_path)?);
    let db_integrity = db.quick_check();
    let http = reqwest::Client::builder().timeout(Duration::from_secs(12)).build()?;
    let sse_http = reqwest::Client::builder().connect_timeout(Duration::from_secs(12)).build()?;
    let (local_events_tx, _) = broadcast::channel(64);

    let state = AppState {
        db: db.clone(),
        http,
        sse_http,
        bridge_token,
        lan_port,
        backup_dir,
        db_integrity,
        clock_skew_secs: Arc::new(AtomicI64::new(0)),
        realtime_connected: Arc::new(AtomicBool::new(false)),
        cloud_reachable: Arc::new(AtomicBool::new(false)),
        last_sync_error: Arc::new(RwLock::new(None)),
        app_update: Arc::new(RwLock::new(serde_json::json!({ "status": "OK" }))),
        local_events: local_events_tx,
        heartbeat_lock: Arc::new(tokio::sync::Mutex::new(())),
        delta_pull_lock: Arc::new(tokio::sync::Mutex::new(())),
    };
    spawn_background_daemon(state.clone());
    spawn_realtime_sse_daemon(state.clone());
    sync::spawn_outbox_flusher(state.clone());
    printer::spawn_print_worker(state.clone());
    lan_hub::spawn_lan_hub(state.clone(), lan_port);

    let app = Router::new()
        .route("/local/health", get(local_health))
        .route("/local/status", get(local_status))
        .route("/local/config", get(local_config))
        .route("/local/menu", get(catalog::local_menu))
        .route("/local/menu/{id}/availability", post(catalog::local_set_item_availability))
        .route("/local/floorplan", get(catalog::local_floorplan))
        .route("/local/pos/state", get(pos::local_pos_state))
        .route("/local/orders", post(pos::local_create_order))
        .route("/local/orders/{id}", get(pos::local_get_order))
        .route("/local/orders/{id}/items", post(pos::local_add_order_item))
        .route("/local/orders/{id}/items/{item_id}", patch(pos::local_update_staged_item))
        .route("/local/orders/{id}/items/{item_id}/void", post(pos::local_void_item))
        .route("/local/orders/{id}/items/{item_id}/comp", post(pos::local_comp_item))
        .route("/local/orders/{id}/fire-kot", post(pos::local_fire_kot))
        .route("/local/orders/{id}/discount", post(pos::local_discount))
        .route("/local/orders/{id}/guest", patch(pos::local_guest))
        .route("/local/orders/{id}/hold", post(pos::local_hold))
        .route("/local/orders/{id}/move-table", post(pos::local_move_table))
        .route("/local/orders/{id}/reopen", post(pos::local_reopen_order))
        .route("/local/orders/{id}/bill", post(pos::local_generate_bill))
        .route("/local/kots", get(pos::local_list_kots))
        .route("/local/kots/{id}/status", post(pos::local_update_kot_status))
        .route("/local/invoices", get(pos::local_list_invoices))
        .route("/local/invoices/{id}/settle", post(pos::local_settle_invoice))
        .route("/local/invoices/{id}/reprint", post(pos::local_reprint_invoice))
        .route("/local/invoices/{id}/cancel", post(pos::local_cancel_invoice))
        .route("/local/customers", get(pos::local_list_customers).post(pos::local_upsert_customer))
        .route("/local/customers/{id}/ledger", get(pos::local_customer_ledger))
        .route("/local/customers/{id}/payments", post(pos::local_customer_payment))
        .route("/local/reservations", get(pos::local_list_reservations).post(pos::local_upsert_reservation))
        .route("/local/reservations/{id}/status", post(pos::local_reservation_status))
        .route("/local/waitlist", get(pos::local_list_waitlist).post(pos::local_upsert_waitlist))
        .route("/local/waitlist/{id}/status", post(pos::local_waitlist_status))
        .route("/local/outbox", get(pos::local_outbox))
        .route("/local/outbox/flush", post(pos::local_outbox_flush))
        .route("/local/shifts/current", get(ops::local_current_shift))
        .route("/local/shifts/open", post(ops::local_open_shift))
        .route("/local/shifts/cash-event", post(ops::local_cash_event))
        .route("/local/shifts/close", post(ops::local_close_shift))
        .route("/local/day-end", get(ops::local_list_day_end).post(ops::local_create_day_end))
        .route("/local/printers", get(ops::local_list_printers).post(ops::local_upsert_printer))
        .route("/local/printers/{id}", axum::routing::delete(ops::local_delete_printer))
        .route("/local/print-jobs", get(ops::local_list_print_jobs).post(ops::local_enqueue_print_job))
        .route("/local/print-jobs/retry", post(ops::local_retry_print_jobs))
        .route("/local/print-jobs/dismiss", post(ops::local_dismiss_print_jobs))
        .route("/local/lan/status", get(ops::local_lan_status))
        .route("/local/lan/pin", post(ops::local_lan_rotate_pin))
        .route("/local/lan/clients/{id}/revoke", post(ops::local_lan_revoke_client))
        .route("/local/staff/login", post(local_staff_login))
        .route("/local/staff/pin-switch", post(local_staff_login))
        .route("/local/staff/pin-verify", post(local_staff_pin_verify))
        .route("/local/staff/logout", post(local_staff_logout))
        .route("/local/events", get(local_events))
        .route("/local/pair/preview", post(local_pair_preview))
        .route("/local/pair", post(local_pair))
        .route("/local/sync", post(local_sync))
        .route("/local/sync-logs", get(local_sync_logs))
        .route("/local/backup", post(local_backup))
        .route("/local/diagnostics", get(local_diagnostics))
        .route("/local/unlink", post(local_unlink))
        .route("/local/shutdown", post(local_shutdown))
        .with_state(state);

    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!("rasava-pos-bridge listening on http://{addr}");
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    db.checkpoint_wal();
    Ok(())
}
