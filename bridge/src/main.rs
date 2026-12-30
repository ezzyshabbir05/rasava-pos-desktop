mod catalog;
mod db;
mod dpapi;
mod error;
mod escpos;
mod lan_hub;
mod lease;
mod mdns;
mod ops;
mod permissions;
mod pos;
mod printer;
mod protocol;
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
use std::collections::VecDeque;
use std::convert::Infallible;
use std::env;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::sync::broadcast;
use tracing_subscriber::EnvFilter;

use crate::db::{LocalDb, LocalIdentity, LocalLicense, LocalOutlet};
use crate::lease::{
    api_base_url, default_trusted_keys, evaluate_offline_state_bound, generate_device_keypair_b64,
    hardware_fingerprint_hash, is_pinned_server_key_valid, verify_license_lease,
    LeaseEvalInput,
};
use crate::lan_hub::PendingLanRequests;
use crate::mdns::MdnsManager;
use crate::staff::{local_staff_login, local_staff_logout, local_staff_restore, local_staff_switch, local_staff_verify_approval};
use crate::sync::{
    build_signed_station_request, perform_delta_pull, perform_heartbeat, spawn_background_daemon,
    spawn_realtime_sse_daemon, CloudErrorEnvelope, CloudOutletSnapshot,
};

pub(crate) const DEFAULT_LAN_PORT: u16 = 47890;
pub(crate) const HEARTBEAT_INTERVAL_LIVE_SECS: u64 = 15 * 60;
pub(crate) const HEARTBEAT_INTERVAL_FALLBACK_SECS: u64 = 5 * 60;
pub(crate) const DAILY_BACKUP_INTERVAL_SECS: i64 = 24 * 3600;
pub(crate) const BACKUP_KEEP_COUNT: usize = 7;

#[derive(Clone)]
pub(crate) struct PendingPairingSession {
    pub privkey_b64: String,
    pub pubkey_b64: String,
    pub poll_secret: String,
}

const EVENT_HISTORY_CAP: usize = 128;

#[derive(Clone)]
pub(crate) struct AppState {
    pub db: Arc<LocalDb>,
    pub http: reqwest::Client,
    pub sse_http: reqwest::Client,
    pub bridge_token: String,
    pub lan_preferred_port: u16,
    pub lan_port: Arc<AtomicU16>,
    pub lan_hub_handle: Arc<tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>>,
    pub lan_pair_requests: Arc<PendingLanRequests>,
    pub event_seq: Arc<AtomicU64>,
    pub event_history: Arc<RwLock<VecDeque<(u64, serde_json::Value)>>>,
    pub mdns: Arc<MdnsManager>,
    pub backup_dir: PathBuf,
    pub db_integrity: String,
    pub clock_skew_secs: Arc<AtomicI64>,
    pub realtime_connected: Arc<AtomicBool>,
    pub cloud_reachable: Arc<AtomicBool>,
    pub last_sync_error: Arc<RwLock<Option<String>>>,
    pub app_update: Arc<RwLock<serde_json::Value>>,
    pub pending_pairing: Arc<RwLock<Option<PendingPairingSession>>>,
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
        self.emit_local_extra(event_type, serde_json::json!({}));
    }

    pub(crate) fn emit_local_extra(&self, event_type: &str, extra: serde_json::Value) {
        let seq = self.event_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let mut obj = serde_json::Map::new();
        obj.insert("seq".into(), serde_json::json!(seq));
        obj.insert("type".into(), serde_json::json!(event_type));
        obj.insert("sync_state".into(), serde_json::json!(self.sync_state_str()));
        obj.insert("realtime_connected".into(), serde_json::json!(self.realtime_connected.load(Ordering::Relaxed)));
        obj.insert("cloud_reachable".into(), serde_json::json!(self.cloud_reachable.load(Ordering::Relaxed)));
        obj.insert("ts".into(), serde_json::json!(Utc::now().timestamp()));
        if let Some(ext) = extra.as_object() {
            for (k, v) in ext {
                obj.insert(k.clone(), v.clone());
            }
        }
        let val = serde_json::Value::Object(obj);
        if let Ok(mut hist) = self.event_history.write() {
            hist.push_back((seq, val.clone()));
            while hist.len() > EVENT_HISTORY_CAP {
                hist.pop_front();
            }
        }
        let _ = self.local_events.send(val);
    }
}

#[derive(Debug, Deserialize)]
struct CloudPairingInitResponse {
    user_code: String,
    poll_secret: String,
    verify_url: String,
    expires_at: DateTime<Utc>,
    poll_interval_secs: u64,
}

#[derive(Debug, Deserialize)]
struct CloudPairingPollResponse {
    status: String,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    station_id: Option<String>,
    #[serde(default)]
    station_code: Option<String>,
    #[serde(default)]
    station_token: Option<String>,
    #[serde(default)]
    server_ed25519_kid: Option<String>,
    #[serde(default)]
    server_ed25519_pubkey_b64: Option<String>,
    #[serde(default)]
    outlet: Option<CloudOutletSnapshot>,
    #[serde(default)]
    license_lease_jwt: Option<String>,
    #[serde(default)]
    server_time_utc: Option<DateTime<Utc>>,
}

#[derive(Debug, Deserialize)]
struct LocalUnlinkRequest {
    #[serde(default)]
    force_offline: bool,
}

#[derive(Debug, Deserialize, Default)]
struct LocalPairingStartRequest {
    os_info: Option<String>,
    app_version: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct BridgeError {
    pub(crate) error: BridgeErrorPayload,
}

#[derive(Debug, Serialize)]
pub(crate) struct BridgeErrorPayload {
    pub(crate) code: String,
    pub(crate) message: String,
}

pub(crate) use error::json_err;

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
            expected_station_id: &ident.device_id,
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
    let inventory_v = state.db.get_inventory_cursor();

    serde_json::json!({
        "paired": true,
        "app_version": env!("CARGO_PKG_VERSION"),
        "protocol_version": crate::protocol::PROTOCOL_VERSION,
        "min_protocol_version": crate::protocol::MIN_LAN_PROTOCOL_VERSION,
        "schema_version": state.db.schema_version(),
        "pending_full_resync": state.db.is_pending_full_resync(),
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
            "inventory_version": inventory_v,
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
            "device_status": ident.device_status,
            "paired_at": ident.paired_at,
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

async fn local_health(State(state): State<AppState>) -> Json<serde_json::Value> {
    let instance_id = db::sha256_hex(&state.bridge_token)[..12].to_string();
    Json(serde_json::json!({
        "status": "ok",
        "service": "rasava-pos-bridge",
        "app_version": env!("CARGO_PKG_VERSION"),
        "protocol_version": crate::protocol::PROTOCOL_VERSION,
        "min_protocol_version": crate::protocol::MIN_LAN_PROTOCOL_VERSION,
        "schema_version": state.db.schema_version(),
        "instance_id": instance_id,
    }))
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

async fn local_pairing_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let req: LocalPairingStartRequest = if body.is_empty() {
        LocalPairingStartRequest::default()
    } else {
        serde_json::from_slice(&body).unwrap_or_default()
    };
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
            "This PC is already linked to a Host Terminal. Unlink it before starting a new link.",
        ));
    }
    let (priv_b64, pub_b64) = generate_device_keypair_b64();
    let hw_hash = hardware_fingerprint_hash();
    let hostname = env::var("COMPUTERNAME")
        .or_else(|_| env::var("HOSTNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty());
    let url = format!("{}/api/v1/master-station/pairing/init", api_base_url());
    let app_ver = req
        .app_version
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(env!("CARGO_PKG_VERSION"));
    let resp = state
        .http
        .post(&url)
        .header(crate::protocol::PROTOCOL_HEADER, crate::protocol::PROTOCOL_VERSION.to_string())
        .header(crate::protocol::APP_VERSION_HEADER, app_ver)
        .header(crate::protocol::CLIENT_KIND_HEADER, "master")
        .header(crate::protocol::REQUEST_ID_HEADER, uuid::Uuid::now_v7().to_string())
        .json(&serde_json::json!({
            "device_pubkey_b64": pub_b64,
            "hardware_id_hash": hw_hash,
            "hostname": hostname,
            "os_info": req.os_info,
            "app_version": app_ver,
        }))
        .send()
        .await
        .map_err(|e| {
            tracing::warn!("cloud pairing init failed: {e}");
            json_err(
                StatusCode::BAD_GATEWAY,
                "CLOUD_UNREACHABLE",
                "Could not reach Rasava Meridian. Please check your internet connection.",
            )
        })?;
    if !resp.status().is_success() {
        let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_REQUEST);
        let text = resp.text().await.unwrap_or_default();
        let (code, msg) = serde_json::from_str::<CloudErrorEnvelope>(&text)
            .map(|e| (e.error.code, e.error.message))
            .unwrap_or_else(|_| ("PAIR_INIT_FAILED".into(), format!("Pairing init rejected ({status})")));
        return Err(json_err(status, &code, msg));
    }
    let init = resp
        .json::<CloudPairingInitResponse>()
        .await
        .map_err(|e| error::bad_cloud_response("pairing_init", e))?;

    let session = PendingPairingSession {
        privkey_b64: priv_b64,
        pubkey_b64: pub_b64,
        poll_secret: init.poll_secret,
    };
    let prev_secret = state
        .pending_pairing
        .write()
        .ok()
        .and_then(|mut w| w.replace(session))
        .map(|s| s.poll_secret);
    if let Some(old_secret) = prev_secret {
        let cancel_url = format!("{}/api/v1/master-station/pairing/cancel", api_base_url());
        let http = state.http.clone();
        tokio::spawn(async move {
            let _ = http
                .post(&cancel_url)
                .json(&serde_json::json!({ "poll_secret": old_secret }))
                .send()
                .await;
        });
    }
    Ok(Json(serde_json::json!({
        "user_code": init.user_code,
        "verify_url": init.verify_url,
        "expires_at": init.expires_at,
        "poll_interval_secs": init.poll_interval_secs,
        "hostname": hostname,
    })))
}

async fn local_pairing_cancel(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let prev_secret = state
        .pending_pairing
        .write()
        .ok()
        .and_then(|mut w| w.take())
        .map(|s| s.poll_secret);
    if let Some(poll_secret) = prev_secret {
        let url = format!("{}/api/v1/master-station/pairing/cancel", api_base_url());
        let _ = state
            .http
            .post(&url)
            .header(crate::protocol::PROTOCOL_HEADER, crate::protocol::PROTOCOL_VERSION.to_string())
            .header(crate::protocol::APP_VERSION_HEADER, env!("CARGO_PKG_VERSION"))
            .header(crate::protocol::CLIENT_KIND_HEADER, "master")
            .header(crate::protocol::REQUEST_ID_HEADER, uuid::Uuid::now_v7().to_string())
            .json(&serde_json::json!({ "poll_secret": poll_secret }))
            .send()
            .await;
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn local_pairing_poll(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let session = state
        .pending_pairing
        .read()
        .ok()
        .and_then(|r| r.clone())
        .ok_or_else(|| json_err(StatusCode::BAD_REQUEST, "NO_ACTIVE_PAIRING", "Start pairing first."))?;

    let now = Utc::now().timestamp();
    let url = format!("{}/api/v1/master-station/pairing/poll", api_base_url());
    let resp = state
        .http
        .post(&url)
        .header(crate::protocol::PROTOCOL_HEADER, crate::protocol::PROTOCOL_VERSION.to_string())
        .header(crate::protocol::APP_VERSION_HEADER, env!("CARGO_PKG_VERSION"))
        .header(crate::protocol::CLIENT_KIND_HEADER, "master")
        .header(crate::protocol::REQUEST_ID_HEADER, uuid::Uuid::now_v7().to_string())
        .json(&serde_json::json!({ "poll_secret": session.poll_secret }))
        .send()
        .await
        .map_err(|_| json_err(StatusCode::BAD_GATEWAY, "CLOUD_UNREACHABLE", "Unable to reach Rasava Meridian. Check your internet connection."))?;

    if !resp.status().is_success() {
        let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_REQUEST);
        let text = resp.text().await.unwrap_or_default();
        let (code, msg) = serde_json::from_str::<CloudErrorEnvelope>(&text)
            .map(|e| (e.error.code, e.error.message))
            .unwrap_or_else(|_| ("PAIR_POLL_FAILED".into(), format!("Poll rejected ({status})")));
        return Err(json_err(status, &code, msg));
    }
    let data = resp
        .json::<CloudPairingPollResponse>()
        .await
        .map_err(|e| error::bad_cloud_response("pairing_poll", e))?;

    if data.status == "PENDING" {
        return Ok(Json(serde_json::json!({ "status": "PENDING" })));
    }
    if data.status == "REJECTED" || data.status == "EXPIRED" {
        if let Ok(mut w) = state.pending_pairing.write() {
            *w = None;
        }
        return Ok(Json(serde_json::json!({
            "status": data.status,
            "reason": data.reason,
        })));
    }

    // APPROVED -> verify pinned server key & Ed25519 lease before saving permanently
    let (
        Some(station_id),
        Some(station_code),
        Some(station_token),
        Some(server_kid),
        Some(server_pub),
        Some(outlet_snap),
        Some(lease_jwt),
        Some(server_time_utc),
    ) = (
        data.station_id,
        data.station_code,
        data.station_token,
        data.server_ed25519_kid,
        data.server_ed25519_pubkey_b64,
        data.outlet,
        data.license_lease_jwt,
        data.server_time_utc,
    )
    else {
        return Err(json_err(StatusCode::BAD_GATEWAY, "BAD_CLOUD_RESPONSE", "Incomplete pairing response."));
    };

    if !is_pinned_server_key_valid(&server_kid, &server_pub) {
        let _ = state.db.add_sync_log("PAIR", "ERROR", "Server returned mismatched pinned Ed25519 key", now);
        return Err(json_err(
            StatusCode::BAD_GATEWAY,
            "SERVER_KEY_MISMATCH",
            "Cloud server signing key does not match the pinned Rasava public key.",
        ));
    }

    let keys = default_trusted_keys(Some(&server_kid), Some(&server_pub));
    let (_, claims) = verify_license_lease(&lease_jwt, &keys).map_err(|e| {
        let _ = state.db.add_sync_log("PAIR", "ERROR", "License verification failed", now);
        error::license_verify_err(e)
    })?;
    if claims.station_id.to_string() != station_id
        || claims.outlet_id.to_string() != outlet_snap.outlet_id
        || claims.tenant_id.to_string() != outlet_snap.tenant_id
    {
        return Err(json_err(
            StatusCode::BAD_GATEWAY,
            "LEASE_IDENTITY_MISMATCH",
            "Signed lease claims did not match the approved Host Terminal.",
        ));
    }

    let server_ts = server_time_utc.timestamp();
    state.clock_skew_secs.store((server_ts - now).abs(), Ordering::Relaxed);
    let device_name = state
        .db
        .load_identity()
        .ok()
        .flatten()
        .map(|i| i.device_name)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Billing PC".into());
    let ident = LocalIdentity {
        device_id: station_id,
        tenant_id: outlet_snap.tenant_id.clone(),
        outlet_id: outlet_snap.outlet_id.clone(),
        device_code: station_code.clone(),
        device_name: device_name.clone(),
        device_role: "MASTER_PC".into(),
        device_status: "ACTIVE".into(),
        device_privkey_b64: session.privkey_b64,
        device_pubkey_b64: session.pubkey_b64,
        device_token: station_token,
        server_kid,
        server_pubkey_b64: server_pub,
        paired_at: server_ts,
    };
    let outlet = LocalOutlet {
        outlet_id: outlet_snap.outlet_id,
        tenant_id: outlet_snap.tenant_id,
        outlet_code: outlet_snap.outlet_code,
        trade_name: outlet_snap.trade_name,
        legal_name: outlet_snap.legal_name,
        gstin: outlet_snap.gstin,
        gst_state_code: outlet_snap.gst_state_code,
        fssai_number: outlet_snap.fssai_number,
        address_line1: outlet_snap.address_line1,
        city: outlet_snap.city,
        state_name: outlet_snap.state_name,
        pincode: outlet_snap.pincode,
        phone: outlet_snap.phone,
        day_cutoff_hour: outlet_snap.day_cutoff_hour,
        synced_at: server_ts,
    };
    let lic = LocalLicense {
        license_lease_jwt: lease_jwt,
        plan_code: claims.plan_code,
        plan_name: claims.plan_name,
        status: format!("{:?}", claims.status).to_uppercase(),
        valid_until_utc: claims.valid_until_utc,
        grace_until_utc: claims.grace_until_utc,
        license_version: claims.license_version,
        last_cloud_sync_utc: server_ts,
        last_seen_wall_utc: server_ts.max(now),
    };

    state
        .db
        .save_pair_state(&ident, &outlet, &lic)
        .map_err(|e| error::db_err("save_pair_state", e))?;
    if let Ok(mut w) = state.pending_pairing.write() {
        *w = None;
    }
    let _ = state.db.add_sync_log(
        "PAIR",
        "SUCCESS",
        &format!("Linked {device_name} ({station_code}) to {}", outlet.trade_name),
        server_ts,
    );
    lan_hub::start_lan_hub(state.clone()).await;
    state.cloud_reachable.store(true, Ordering::Relaxed);
    state.set_last_error(None);
    let _ = perform_delta_pull(&state, true).await;
    state.emit_local("PAIRED");
    let mut out = build_status_payload(&state);
    out["status"] = serde_json::json!("APPROVED");
    Ok(Json(out))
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
    let mut sync_msg = msg;
    if online && req.force_full {
        match perform_delta_pull(&state, true).await {
            Ok(_) => sync_msg = "Full sync completed".to_string(),
            Err((_st, Json(err))) => {
                return Err((StatusCode::BAD_GATEWAY, Json(err)));
            }
        }
    }
    let mut payload = build_status_payload(&state);
    payload["online"] = serde_json::json!(online);
    payload["sync_message"] = serde_json::json!(sync_msg);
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
        .map_err(error::backup_err)?;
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
        .map_err(|e| error::db_err("list_sync_logs", e))?;
    Ok(Json(serde_json::json!({ "logs": logs })))
}

async fn local_shutdown(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    lan_hub::stop_lan_hub(&state).await;
    state.mdns.shutdown();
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
            let cloud_ok = match build_signed_station_request(
                &state.http,
                reqwest::Method::POST,
                "/api/v1/master-station/unlink",
                &ident,
                now,
            ) {
                Some(req_builder) => match req_builder.send().await {
                    Ok(r) => {
                        r.status().is_success()
                            || r.status() == reqwest::StatusCode::FORBIDDEN
                            || r.status() == reqwest::StatusCode::UNAUTHORIZED
                            || r.status() == reqwest::StatusCode::NOT_FOUND
                    }
                    Err(_) => false,
                },
                None => false,
            };
            if !cloud_ok && !req.force_offline {
                return Err(json_err(
                    StatusCode::CONFLICT,
                    "UNLINK_REQUIRES_ONLINE",
                    "Could not notify Rasava Meridian. Reconnect to unlink cleanly, or confirm force offline unlink (you will need to Revoke/Transfer in Terminal Fleet).",
                ));
            }
        }
    }
    state.db.wipe_pairing()
        .map_err(|e| error::db_err("wipe_pairing", e))?;
    lan_hub::stop_lan_hub(&state).await;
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
    let last_event_id = headers
        .get("last-event-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());

    let mut replay: VecDeque<(u64, serde_json::Value)> = VecDeque::new();
    if let Some(last_id) = last_event_id
        && let Ok(hist) = state.event_history.read()
    {
        if let Some((oldest_seq, _)) = hist.front()
            && last_id + 1 < *oldest_seq
        {
            replay.push_back((
                state.event_seq.load(Ordering::Relaxed),
                serde_json::json!({
                    "seq": state.event_seq.load(Ordering::Relaxed),
                    "type": "RESYNC_REQUIRED",
                    "ts": Utc::now().timestamp(),
                }),
            ));
        } else {
            for (seq, val) in hist.iter() {
                if *seq > last_id {
                    replay.push_back((*seq, val.clone()));
                }
            }
        }
    }

    let rx = state.local_events.subscribe();
    let stream = futures_util::stream::unfold(
        (replay, rx, last_event_id.unwrap_or(0)),
        |(mut replay, mut rx, mut seen_seq)| async move {
            if let Some((seq, val)) = replay.pop_front() {
                seen_seq = seen_seq.max(seq);
                let ev = Event::default().id(seq.to_string()).data(val.to_string());
                return Some((Ok::<Event, Infallible>(ev), (replay, rx, seen_seq)));
            }
            loop {
                match rx.recv().await {
                    Ok(v) => {
                        let seq = v.get("seq").and_then(|s| s.as_u64()).unwrap_or(0);
                        if seq > 0 && seq <= seen_seq {
                            continue;
                        }
                        if seq > 0 {
                            seen_seq = seq;
                        }
                        let mut ev = Event::default().data(v.to_string());
                        if seq > 0 {
                            ev = ev.id(seq.to_string());
                        }
                        return Some((Ok::<Event, Infallible>(ev), (replay, rx, seen_seq)));
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let ev = Event::default().data(
                            serde_json::json!({
                                "type": "RESYNC_REQUIRED",
                                "ts": Utc::now().timestamp(),
                            })
                            .to_string(),
                        );
                        return Some((Ok::<Event, Infallible>(ev), (replay, rx, seen_seq)));
                    }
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
    let mode = parse_arg(&args, "--mode").unwrap_or_else(|| "master".into());
    let port: u16 = parse_arg(&args, "--port").and_then(|s| s.parse().ok()).unwrap_or(17890);
    let lan_preferred_port: u16 = parse_arg(&args, "--lan-port").and_then(|s| s.parse().ok()).unwrap_or(DEFAULT_LAN_PORT);
    let bridge_token = parse_arg(&args, "--token").unwrap_or_else(|| "dev-local-token".into());

    // Lightweight discovery mode for Secondary terminals: mDNS only, no SQLite DB, no port 47890 bind.
    if mode == "discovery" {
        let mdns = Arc::new(MdnsManager::new());
        let instance_id = db::sha256_hex(&bridge_token)[..12].to_string();
        let d_token = bridge_token.clone();
        let d_mdns = mdns.clone();
        let app = Router::new()
            .route(
                "/local/health",
                get(move || {
                    let id = instance_id.clone();
                    async move {
                        Json(serde_json::json!({
                            "status": "ok",
                            "service": "rasava-pos-bridge",
                            "mode": "discovery",
                            "app_version": env!("CARGO_PKG_VERSION"),
                            "protocol_version": crate::protocol::PROTOCOL_VERSION,
                            "min_protocol_version": crate::protocol::MIN_LAN_PROTOCOL_VERSION,
                            "schema_version": crate::protocol::LATEST_SCHEMA_VERSION,
                            "instance_id": id,
                        }))
                    }
                }),
            )
            .route(
                "/local/lan/discover",
                get(move |headers: HeaderMap| {
                    let tok = d_token.clone();
                    let mgr = d_mdns.clone();
                    async move {
                        require_bridge_token(&headers, &tok)?;
                        let masters = tokio::task::spawn_blocking(move || mgr.discover(1800))
                            .await
                            .unwrap_or_default();
                        Ok::<_, (StatusCode, Json<BridgeError>)>(Json(serde_json::json!({ "masters": masters })))
                    }
                }),
            )
            .route(
                "/local/shutdown",
                post(move |headers: HeaderMap| {
                    let tok = bridge_token.clone();
                    let mgr = mdns.clone();
                    async move {
                        require_bridge_token(&headers, &tok)?;
                        mgr.shutdown();
                        tokio::spawn(async {
                            tokio::time::sleep(Duration::from_millis(120)).await;
                            std::process::exit(0);
                        });
                        Ok::<_, (StatusCode, Json<BridgeError>)>(Json(serde_json::json!({ "ok": true })))
                    }
                }),
            );
        let addr: SocketAddr = ([127, 0, 0, 1], port).into();
        let listener = tokio::net::TcpListener::bind(addr).await?;
        tracing::info!("rasava-pos-bridge (discovery mode) listening on http://{addr}");
        axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = tokio::signal::ctrl_c().await;
            })
            .await?;
        return Ok(());
    }

    let data_dir = parse_arg(&args, "--data-dir").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("./rasava-local-data"));

    let db_path = data_dir.join("rasava-local.sqlite");
    let backup_dir = data_dir.join("backups");
    let db = Arc::new(LocalDb::open(&db_path)?);
    let db_integrity = db.quick_check();
    let http = reqwest::Client::builder().timeout(Duration::from_secs(12)).build()?;
    let sse_http = reqwest::Client::builder().connect_timeout(Duration::from_secs(12)).build()?;
    let (local_events_tx, _) = broadcast::channel(64);
    let mdns = Arc::new(MdnsManager::new());

    let state = AppState {
        db: db.clone(),
        http,
        sse_http,
        bridge_token,
        lan_preferred_port,
        lan_port: Arc::new(AtomicU16::new(0)),
        lan_hub_handle: Arc::new(tokio::sync::Mutex::new(None)),
        lan_pair_requests: Arc::new(PendingLanRequests::default()),
        event_seq: Arc::new(AtomicU64::new(0)),
        event_history: Arc::new(RwLock::new(VecDeque::with_capacity(EVENT_HISTORY_CAP))),
        mdns: mdns.clone(),
        backup_dir,
        db_integrity,
        clock_skew_secs: Arc::new(AtomicI64::new(0)),
        realtime_connected: Arc::new(AtomicBool::new(false)),
        cloud_reachable: Arc::new(AtomicBool::new(false)),
        last_sync_error: Arc::new(RwLock::new(None)),
        app_update: Arc::new(RwLock::new(serde_json::json!({ "status": "OK" }))),
        pending_pairing: Arc::new(RwLock::new(None)),
        local_events: local_events_tx,
        heartbeat_lock: Arc::new(tokio::sync::Mutex::new(())),
        delta_pull_lock: Arc::new(tokio::sync::Mutex::new(())),
    };
    spawn_background_daemon(state.clone());
    spawn_realtime_sse_daemon(state.clone());
    sync::spawn_outbox_flusher(state.clone());
    printer::spawn_print_worker(state.clone());
    if db.load_identity().ok().flatten().is_some_and(|i| i.device_status == "ACTIVE") {
        lan_hub::start_lan_hub(state.clone()).await;
    }

    let shutdown_state = state.clone();
    let app = Router::new()
        .route("/local/health", get(local_health))
        .route("/local/printers/windows", get(ops::local_list_windows_printers))
        .route("/local/lan/status", get(ops::local_lan_status))
        .route("/local/lan/discover", get(ops::local_lan_discover))
        .route("/local/lan/requests/{id}/approve", post(ops::local_lan_approve_request))
        .route("/local/lan/requests/{id}/reject", post(ops::local_lan_reject_request))
        .route("/local/lan/clients/{id}/revoke", post(ops::local_lan_revoke_client))
        .route("/local/pairing/start", post(local_pairing_start))
        .route("/local/pairing/poll", post(local_pairing_poll))
        .route("/local/pairing/cancel", post(local_pairing_cancel))
        .route("/local/backup", post(local_backup))
        .route("/local/diagnostics", get(local_diagnostics))
        .route("/local/unlink", post(local_unlink))
        .route("/local/shutdown", post(local_shutdown))
        .merge(shared_pos_routes())
        .with_state(state);

    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!("rasava-pos-bridge listening on http://{addr}");
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    lan_hub::stop_lan_hub(&shutdown_state).await;
    mdns.shutdown();
    db.checkpoint_wal();
    Ok(())
}

/// Restaurant POS API routes shared verbatim between the Primary loopback listener
/// (`X-Bridge-Token`) and the LAN listener (`X-Lan-Token` via `lan_device_auth_middleware`).
pub(crate) fn shared_pos_routes() -> Router<AppState> {
    Router::new()
        .route("/local/status", get(local_status))
        .route("/local/config", get(local_config))
        .route("/local/menu", get(catalog::local_menu))
        .route("/local/menu/{id}/availability", post(catalog::local_set_item_availability))
        .route("/local/catalog/availability", post(catalog::local_set_catalog_availability))
        .route("/local/floorplan", get(catalog::local_floorplan))
        .route("/local/tables/{id}/seat", post(pos::local_seat_table))
        .route("/local/tables/{id}/release", post(pos::local_release_table))
        .route("/local/tables/{id}/move-session", post(pos::local_move_table_session))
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
        .route("/local/orders/{id}/merge", post(pos::local_merge_order))
        .route("/local/orders/{id}/transfer-items", post(pos::local_transfer_order_items))
        .route("/local/orders/{id}/split", post(pos::local_split_order_items))
        .route("/local/orders/{id}/reopen", post(pos::local_reopen_order))
        .route("/local/orders/{id}/estimate", post(pos::local_preview_estimate))
        .route("/local/orders/{id}/estimate/print", post(pos::local_print_estimate))
        .route("/local/orders/{id}/charges", post(pos::local_update_check_charges))
        .route("/local/orders/{id}/bill", post(pos::local_generate_bill))
        .route("/local/kitchen_order_tickets", get(pos::local_list_kots))
        .route("/local/kitchen_order_tickets/{id}/status", post(pos::local_update_kot_status))
        .route("/local/kitchen_order_tickets/{id}/reprint", post(pos::local_reprint_kot))
        .route("/local/invoices", get(pos::local_list_invoices))
        .route("/local/invoices/{id}/settle", post(pos::local_settle_invoice))
        .route("/local/invoices/{id}/change-tender", post(pos::local_change_invoice_tender))
        .route("/local/invoices/{id}/reprint", post(pos::local_reprint_invoice))
        .route("/local/invoices/{id}/print", post(pos::local_print_invoice_thermal))
        .route("/local/invoices/{id}/refund", post(pos::local_refund_invoice))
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
        .route("/local/printers/{id}/test", post(ops::local_test_printer))
        .route("/local/printers/{id}", axum::routing::delete(ops::local_delete_printer))
        .route("/local/print-jobs", get(ops::local_list_print_jobs).post(ops::local_enqueue_print_job))
        .route("/local/print-jobs/retry", post(ops::local_retry_print_jobs))
        .route("/local/print-jobs/dismiss", post(ops::local_dismiss_print_jobs))
        .route("/local/inventory/materials", get(ops::local_inventory_materials))
        .route("/local/inventory/low-stock", get(ops::local_inventory_low_stock))
        .route("/local/inventory/wastage", post(ops::local_log_wastage))
        .route("/local/staff/login", post(local_staff_login))
        .route("/local/staff/switch", post(local_staff_switch))
        .route("/local/staff/restore", post(local_staff_restore))
        .route("/local/staff/verify-approval", post(local_staff_verify_approval))
        .route("/local/staff/logout", post(local_staff_logout))
        .route("/local/sync", post(local_sync))
        .route("/local/sync-logs", get(local_sync_logs))
        .route("/local/events", get(local_events))
}
