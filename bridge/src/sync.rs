use axum::http::StatusCode;
use axum::Json;
use chrono::{DateTime, Utc};
use serde::Deserialize;
use std::sync::atomic::Ordering;
use std::time::Duration;

use crate::db::{LocalLicense, LocalOutlet};
use crate::lease::{
    default_trusted_keys, sign_device_pop, verify_license_lease, DeviceRole, DEFAULT_API_BASE_URL,
};
use crate::{json_err, AppState, BridgeError, BACKUP_KEEP_COUNT, DAILY_BACKUP_INTERVAL_SECS, HEARTBEAT_INTERVAL_SECS};

#[derive(Debug, Deserialize)]
pub(crate) struct CloudHeartbeatResponse {
    pub device_status: String,
    pub outlet: CloudOutletSnapshot,
    pub license_lease_jwt: String,
    pub server_time_utc: DateTime<Utc>,
    #[serde(default)]
    pub app_update: Option<serde_json::Value>,
    #[serde(default)]
    pub new_device_token: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CloudTimeResponse {
    pub server_unix: i64,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CloudOutletSnapshot {
    pub outlet_id: String,
    pub tenant_id: String,
    pub outlet_code: String,
    pub trade_name: String,
    pub legal_name: String,
    pub gstin: Option<String>,
    pub gst_state_code: Option<String>,
    pub fssai_number: Option<String>,
    pub address_line1: String,
    pub city: String,
    pub state_name: String,
    pub pincode: String,
    pub phone: String,
    pub timezone: String,
    pub financial_year_start: i64,
    pub day_cutoff_hour: i64,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CloudErrorEnvelope {
    pub error: CloudErrorDetail,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CloudErrorDetail {
    pub code: String,
    pub message: String,
}

pub(crate) async fn refresh_clock_skew(state: &AppState) {
    let url = format!("{}/api/v1/time", DEFAULT_API_BASE_URL.trim_end_matches('/'));
    if let Ok(resp) = state.http.get(&url).send().await {
        if let Ok(t) = resp.json::<CloudTimeResponse>().await {
            let local_now = Utc::now().timestamp();
            state
                .clock_skew_secs
                .store((t.server_unix - local_now).abs(), Ordering::Relaxed);
            state.emit_local("CLOCK_SKEW");
        }
    }
}

/// Executes one cloud heartbeat with Ed25519 Proof-of-Possession signature.
/// Guarded by a singleflight mutex so UI sync, background daemon, and SSE push never race.
pub(crate) async fn perform_heartbeat(state: &AppState) -> Result<(bool, String), (StatusCode, Json<BridgeError>)> {
    let _guard = state.heartbeat_lock.lock().await;
    let now = Utc::now().timestamp();
    let ident = state.db.load_identity().ok().flatten()
        .ok_or_else(|| json_err(StatusCode::BAD_REQUEST, "NOT_PAIRED", "Device is not paired"))?;

    let pop_sig = sign_device_pop(&ident.device_privkey_b64, &ident.device_id, now)
        .ok_or_else(|| json_err(StatusCode::INTERNAL_SERVER_ERROR, "KEY_ERROR", "Local device signing key is invalid"))?;

    let url = format!("{}/api/v1/devices/heartbeat", DEFAULT_API_BASE_URL.trim_end_matches('/'));
    let resp = match state
        .http
        .post(&url)
        .bearer_auth(&ident.device_token)
        .header("x-device-timestamp", now.to_string())
        .header("x-device-signature", pop_sig)
        .json(&serde_json::json!({ "app_version": env!("CARGO_PKG_VERSION") }))
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!("cloud heartbeat failed: {e}");
            let _ = state.db.add_sync_log("HEARTBEAT", "OFFLINE", "Cloud unreachable — using verified local lease", now);
            return Ok((false, "Offline — using verified local license lease".into()));
        }
    };

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        let (code, msg) = serde_json::from_str::<CloudErrorEnvelope>(&text)
            .map(|e| (e.error.code, e.error.message))
            .unwrap_or_else(|_| ("SYNC_FAILED".into(), format!("Cloud heartbeat returned {status}")));
        if code == "DEVICE_POP_EXPIRED" {
            refresh_clock_skew(state).await;
            let _ = state.db.add_sync_log("HEARTBEAT", "ERROR", &msg, now);
            return Err(json_err(StatusCode::BAD_GATEWAY, &code, msg));
        }
        if code == "DEVICE_REVOKED" || code == "DEVICE_UNLINKED" || code == "DEVICE_NOT_FOUND" {
            let next_status = if code == "DEVICE_REVOKED" { "REVOKED" } else { "UNLINKED" };
            let _ = state.db.set_device_status(next_status);
            let _ = state.db.add_sync_log("HEARTBEAT", "REVOKED", &msg, now);
            state.realtime_connected.store(false, Ordering::Relaxed);
            state.emit_local("DEVICE_REVOKED");
            return Ok((true, msg));
        }
        let _ = state.db.add_sync_log("HEARTBEAT", "ERROR", &msg, now);
        return Err(json_err(StatusCode::BAD_GATEWAY, &code, msg));
    }

    let hb = resp.json::<CloudHeartbeatResponse>().await
        .map_err(|e| json_err(StatusCode::BAD_GATEWAY, "BAD_CLOUD_RESPONSE", e.to_string()))?;
    if let Some(ref rotated_token) = hb.new_device_token {
        let _ = state.db.update_device_token(rotated_token);
    }
    let keys = default_trusted_keys(Some(&ident.server_kid), Some(&ident.server_pubkey_b64));
    let (_, claims) = verify_license_lease(&hb.license_lease_jwt, &keys)
        .map_err(|e| json_err(StatusCode::BAD_GATEWAY, "LEASE_VERIFY_FAILED", e.to_string()))?;
    if claims.device_id.to_string() != ident.device_id
        || claims.outlet_id.to_string() != ident.outlet_id
        || claims.tenant_id.to_string() != ident.tenant_id
        || claims.device_role != DeviceRole::MasterPc
    {
        let _ = state.db.add_sync_log("HEARTBEAT", "ERROR", "Received lease with mismatched identity claims", now);
        return Err(json_err(
            StatusCode::BAD_GATEWAY,
            "LEASE_IDENTITY_MISMATCH",
            "Signed lease claims did not match this Master Station.",
        ));
    }
    if let Some(prev) = state.db.load_license().ok().flatten() {
        if claims.license_version < prev.license_version {
            let _ = state.db.add_sync_log("HEARTBEAT", "ERROR", "Rejected older replayed license lease version", now);
            return Err(json_err(
                StatusCode::BAD_GATEWAY,
                "LEASE_DOWNGRADE_REJECTED",
                "Rejected outdated license lease (possible replay).",
            ));
        }
    }

    let server_ts = hb.server_time_utc.timestamp();
    state.clock_skew_secs.store((server_ts - now).abs(), Ordering::Relaxed);
    if let Some(upd) = hb.app_update {
        if let Ok(mut w) = state.app_update.write() {
            *w = upd;
        }
    }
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
    state.emit_local("SYNCED");

    Ok((true, "Synced with Rasava Cloud".into()))
}

/// Pulls changed Settings, Reference Tables, Roles & Staff PIN hashes from Rasava Cloud.
pub(crate) async fn perform_delta_pull(state: &AppState) -> Result<bool, (StatusCode, Json<BridgeError>)> {
    let now = Utc::now().timestamp();
    let Some(ident) = state.db.load_identity().ok().flatten() else {
        return Ok(false);
    };
    if ident.device_status != "ACTIVE" {
        return Ok(false);
    }
    let Some(pop_sig) = sign_device_pop(&ident.device_privkey_b64, &ident.device_id, now) else {
        return Ok(false);
    };
    let (settings_since, staff_since, catalog_since, tables_since) = state.db.load_cursors();
    let url = format!(
        "{}/api/v1/devices/sync/pull?settings_since={settings_since}&staff_since={staff_since}",
        DEFAULT_API_BASE_URL.trim_end_matches('/')
    );
    let resp = match state
        .http
        .get(&url)
        .bearer_auth(&ident.device_token)
        .header("x-device-timestamp", now.to_string())
        .header("x-device-signature", pop_sig)
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r,
        _ => return Ok(false),
    };
    let Ok(payload) = resp.json::<serde_json::Value>().await else {
        return Ok(false);
    };
    let mut updated = false;
    if let Some(sb) = payload.get("settings_bundle") {
        let _ = state.db.save_settings_bundle(sb, now);
        updated = true;
    }
    if let Some(stb) = payload.get("staff_bundle") {
        let _ = state.db.save_staff_bundle(stb);
        updated = true;
    }
    if let Some(c) = payload.get("cursors") {
        let sv = c.get("settings_version").and_then(|v| v.as_i64()).unwrap_or(settings_since);
        let stv = c.get("staff_version").and_then(|v| v.as_i64()).unwrap_or(staff_since);
        let cv = c.get("catalog_version").and_then(|v| v.as_i64()).unwrap_or(catalog_since);
        let tv = c.get("tables_version").and_then(|v| v.as_i64()).unwrap_or(tables_since);
        let _ = state.db.save_cursors(sv, stv, cv, tv);
    }
    if updated {
        let _ = state.db.add_sync_log("CONFIG_SYNC", "SUCCESS", "Synced outlet settings & staff profiles", now);
        state.emit_local("CONFIG_UPDATED");
    }
    Ok(updated)
}

pub(crate) fn spawn_realtime_sse_daemon(state: AppState) {
    tokio::spawn(async move {
        let mut backoff_secs = 2u64;
        loop {
            let Some(ident) = state.db.load_identity().ok().flatten() else {
                state.realtime_connected.store(false, Ordering::Relaxed);
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            };
            if ident.device_status != "ACTIVE" {
                state.realtime_connected.store(false, Ordering::Relaxed);
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }

            let now = Utc::now().timestamp();
            let Some(pop_sig) = sign_device_pop(&ident.device_privkey_b64, &ident.device_id, now) else {
                tokio::time::sleep(Duration::from_secs(10)).await;
                continue;
            };

            let url = format!("{}/api/v1/devices/events", DEFAULT_API_BASE_URL.trim_end_matches('/'));
            let resp = match state
                .sse_http
                .get(&url)
                .bearer_auth(&ident.device_token)
                .header("x-device-timestamp", now.to_string())
                .header("x-device-signature", pop_sig)
                .header("accept", "text/event-stream")
                .send()
                .await
            {
                Ok(r) => r,
                Err(_) => {
                    state.realtime_connected.store(false, Ordering::Relaxed);
                    state.emit_local("REALTIME_DISCONNECTED");
                    tokio::time::sleep(Duration::from_secs(backoff_secs)).await;
                    backoff_secs = (backoff_secs * 2).min(30);
                    continue;
                }
            };

            if resp.status() == reqwest::StatusCode::FORBIDDEN || resp.status() == reqwest::StatusCode::UNAUTHORIZED {
                state.realtime_connected.store(false, Ordering::Relaxed);
                let _ = perform_heartbeat(&state).await;
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }
            if !resp.status().is_success() {
                state.realtime_connected.store(false, Ordering::Relaxed);
                tokio::time::sleep(Duration::from_secs(backoff_secs)).await;
                backoff_secs = (backoff_secs * 2).min(30);
                continue;
            }

            backoff_secs = 2;
            state.realtime_connected.store(true, Ordering::Relaxed);
            state.emit_local("REALTIME_CONNECTED");

            let mut resp = resp;
            let mut buf = String::new();
            loop {
                let chunk = match tokio::time::timeout(Duration::from_secs(90), resp.chunk()).await {
                    Ok(Ok(Some(c))) => c,
                    _ => break, // timeout or EOF -> reconnect cleanly
                };
                buf.push_str(&String::from_utf8_lossy(&chunk));
                while let Some(pos) = buf.find('\n') {
                    let line = buf[..pos].trim_end_matches('\r').to_string();
                    buf.drain(..=pos);
                    if let Some(data) = line.strip_prefix("data:") {
                        let data = data.trim();
                        if !data.is_empty() && !data.contains("\"CONNECTED\"") {
                            let _ = perform_heartbeat(&state).await;
                            let _ = perform_delta_pull(&state).await;
                        }
                    }
                }
            }

            state.realtime_connected.store(false, Ordering::Relaxed);
            state.emit_local("REALTIME_DISCONNECTED");
            tokio::time::sleep(Duration::from_secs(backoff_secs)).await;
            backoff_secs = (backoff_secs * 2).min(30);
        }
    });
}

pub(crate) fn spawn_background_daemon(state: AppState) {
    tokio::spawn(async move {
        // Initial boot sync 5 seconds after startup
        tokio::time::sleep(Duration::from_secs(5)).await;
        let mut backoff_secs = 30u64;
        loop {
            let should_sync = state
                .db
                .load_identity()
                .ok()
                .flatten()
                .is_some_and(|i| i.device_status == "ACTIVE");

            if should_sync {
                // Daily local SQLite backup check
                let last_backup_ts = state
                    .db
                    .latest_backup_info(&state.backup_dir)
                    .map(|b| b.created_at)
                    .unwrap_or(0);
                let now = Utc::now().timestamp();
                if now - last_backup_ts >= DAILY_BACKUP_INTERVAL_SECS {
                    if let Ok(info) = state.db.create_backup(&state.backup_dir, BACKUP_KEEP_COUNT) {
                        let _ = state.db.add_sync_log("BACKUP", "SUCCESS", &format!("Auto-backup {}", info.file_name), info.created_at);
                    }
                }

                match perform_heartbeat(&state).await {
                    Ok((true, _)) => {
                        let _ = perform_delta_pull(&state).await;
                        backoff_secs = 30;
                    }
                    Ok((false, _)) | Err(_) => {
                        tokio::time::sleep(Duration::from_secs(backoff_secs)).await;
                        backoff_secs = (backoff_secs * 2).min(HEARTBEAT_INTERVAL_SECS);
                        continue;
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(HEARTBEAT_INTERVAL_SECS)).await;
        }
    });
}
