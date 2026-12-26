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
use crate::{
    json_err, AppState, BridgeError, BACKUP_KEEP_COUNT, DAILY_BACKUP_INTERVAL_SECS,
    HEARTBEAT_INTERVAL_FALLBACK_SECS, HEARTBEAT_INTERVAL_LIVE_SECS,
};

#[derive(Debug, Deserialize, Default)]
pub(crate) struct CloudSyncCursors {
    #[serde(default)]
    pub settings_version: i64,
    #[serde(default)]
    pub staff_version: i64,
    #[serde(default)]
    pub catalog_version: i64,
    #[serde(default)]
    pub tables_version: i64,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CloudHeartbeatResponse {
    pub device_status: String,
    pub outlet: CloudOutletSnapshot,
    pub license_lease_jwt: String,
    pub server_time_utc: DateTime<Utc>,
    #[serde(default)]
    pub app_update: Option<serde_json::Value>,
    #[serde(default)]
    pub sync_cursors: Option<CloudSyncCursors>,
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

fn jitter_secs(base: u64) -> u64 {
    let seed = Utc::now().timestamp_subsec_nanos() as u64;
    let spread = (base / 5).max(1);
    base.saturating_add(seed % spread)
}

pub(crate) async fn refresh_clock_skew(state: &AppState) {
    let url = format!("{}/api/v1/time", DEFAULT_API_BASE_URL.trim_end_matches('/'));
    if let Ok(resp) = state.http.get(&url).send().await
        && let Ok(t) = resp.json::<CloudTimeResponse>().await
    {
        let local_now = Utc::now().timestamp();
        state
            .clock_skew_secs
            .store((t.server_unix - local_now).abs(), Ordering::Relaxed);
        state.emit_local("CLOCK_SKEW");
    }
}

/// Drains queued offline 86 (Out-of-Stock) toggles upstream before delta pulls overwrite local rows.
pub(crate) async fn flush_pending_availability(state: &AppState) {
    let pending = state.db.list_pending_availability();
    if pending.is_empty() {
        return;
    }
    let Some(ident) = state
        .db
        .load_identity()
        .ok()
        .flatten()
        .filter(|i| i.device_status == "ACTIVE")
    else {
        return;
    };
    let url = format!("{}/api/v1/devices/menu/availability", DEFAULT_API_BASE_URL.trim_end_matches('/'));
    for (item_id, is_available) in pending {
        let now = Utc::now().timestamp();
        let Some(pop_sig) = sign_device_pop(&ident.device_privkey_b64, &ident.device_id, now) else {
            return;
        };
        match state
            .http
            .post(&url)
            .bearer_auth(&ident.device_token)
            .header("x-device-timestamp", now.to_string())
            .header("x-device-signature", pop_sig)
            .json(&serde_json::json!({
                "item_id": item_id,
                "is_available": is_available,
            }))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() || r.status() == reqwest::StatusCode::NOT_FOUND => {
                let _ = state.db.clear_pending_availability(&item_id);
            }
            Ok(r) => {
                tracing::warn!("pending 86 flush returned HTTP {} for {item_id}", r.status());
                break;
            }
            Err(e) => {
                tracing::warn!("pending 86 flush paused: {e}");
                break;
            }
        }
    }
}

/// Drains queued FIFO `sync_outbox` events upstream to `POST /api/v1/devices/sync/push`.
/// Quarantined events stay marked for inspection without blocking later orders.
pub(crate) async fn flush_sync_outbox(state: &AppState) {
    let Some(ident) = state
        .db
        .load_identity()
        .ok()
        .flatten()
        .filter(|i| i.device_status == "ACTIVE")
    else {
        return;
    };
    let url = format!("{}/api/v1/devices/sync/push", DEFAULT_API_BASE_URL.trim_end_matches('/'));
    for _ in 0..5 {
        let batch = state.db.pending_outbox_batch(50);
        if batch.is_empty() {
            return;
        }
        let now = Utc::now().timestamp();
        let Some(pop_sig) = sign_device_pop(&ident.device_privkey_b64, &ident.device_id, now) else {
            return;
        };
        let resp = match state
            .http
            .post(&url)
            .bearer_auth(&ident.device_token)
            .header("x-device-timestamp", now.to_string())
            .header("x-device-signature", pop_sig)
            .json(&serde_json::json!({ "events": batch }))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => {
                tracing::warn!("sync outbox push returned HTTP {}", r.status());
                return;
            }
            Err(e) => {
                tracing::warn!("sync outbox push paused (offline): {e}");
                return;
            }
        };
        let Ok(body) = resp.json::<serde_json::Value>().await else {
            return;
        };
        if let Some(results) = body.get("results").and_then(|v| v.as_array()) {
            let mut progressed = false;
            for r in results {
                let Some(eid) = r.get("event_id").and_then(|v| v.as_str()) else {
                    continue;
                };
                match r.get("status").and_then(|v| v.as_str()).unwrap_or("") {
                    "ACK" | "DUPLICATE" => {
                        state.db.mark_outbox_synced(eid, now);
                        progressed = true;
                    }
                    "QUARANTINED" => {
                        let msg = r.get("error").and_then(|v| v.as_str()).unwrap_or("Rejected by server");
                        state.db.mark_outbox_quarantined(eid, msg);
                        progressed = true;
                    }
                    _ => {}
                }
            }
            if progressed {
                state.emit_local("OUTBOX_UPDATED");
            } else {
                return;
            }
        } else {
            return;
        }
    }
}

/// Executes one cloud heartbeat with Ed25519 Proof-of-Possession signature.
/// Piggybacks `sync_cursors` comparison (Petpooja-style version vector) so dropped push events
/// are healed automatically on the very next heartbeat.
pub(crate) async fn perform_heartbeat(state: &AppState) -> Result<(bool, String), (StatusCode, Json<BridgeError>)> {
    let cursors_to_pull = {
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
                state.cloud_reachable.store(false, Ordering::Relaxed);
                state.set_last_error(Some("Cloud unreachable".into()));
                let _ = state.db.add_sync_log("HEARTBEAT", "OFFLINE", "Cloud unreachable — using verified local lease", now);
                state.emit_local("SYNC_STATE_CHANGED");
                return Ok((false, "Offline — using verified local license lease".into()));
            }
        };

        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            let (code, msg) = serde_json::from_str::<CloudErrorEnvelope>(&text)
                .map(|e| (e.error.code, e.error.message))
                .unwrap_or_else(|_| ("SYNC_FAILED".into(), format!("Cloud heartbeat returned {status}")));
            // The server WAS reachable — never falsely report "Offline Mode" for auth, clock, or 4xx/5xx responses.
            state.cloud_reachable.store(true, Ordering::Relaxed);
            state.set_last_error(Some(msg.clone()));
            if code == "DEVICE_POP_EXPIRED" {
                refresh_clock_skew(state).await;
                let _ = state.db.add_sync_log("HEARTBEAT", "ERROR", &msg, now);
                state.emit_local("SYNC_STATE_CHANGED");
                return Err(json_err(StatusCode::BAD_GATEWAY, &code, msg));
            }
            if matches!(
                code.as_str(),
                "DEVICE_REVOKED" | "DEVICE_UNLINKED" | "DEVICE_NOT_FOUND" | "INVALID_DEVICE_TOKEN" | "MISSING_DEVICE_TOKEN"
            ) {
                let next_status = if code == "DEVICE_UNLINKED" { "UNLINKED" } else { "REVOKED" };
                let _ = state.db.set_device_status(next_status);
                let _ = state.db.add_sync_log("HEARTBEAT", "REVOKED", &msg, now);
                state.realtime_connected.store(false, Ordering::Relaxed);
                state.emit_local("DEVICE_REVOKED");
                return Ok((true, msg));
            }
            let _ = state.db.add_sync_log("HEARTBEAT", "ERROR", &msg, now);
            state.emit_local("SYNC_STATE_CHANGED");
            return Err(json_err(StatusCode::BAD_GATEWAY, &code, msg));
        }

        let hb = resp.json::<CloudHeartbeatResponse>().await
            .map_err(|e| json_err(StatusCode::BAD_GATEWAY, "BAD_CLOUD_RESPONSE", e.to_string()))?;
        if let Some(ref rotated_token) = hb.new_device_token
            && let Err(e) = state.db.update_device_token(rotated_token)
        {
            tracing::error!("failed to persist rotated device token: {e}");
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
        if let Some(prev) = state.db.load_license().ok().flatten()
            && claims.license_version < prev.license_version
        {
            let _ = state.db.add_sync_log("HEARTBEAT", "ERROR", "Rejected older replayed license lease version", now);
            return Err(json_err(
                StatusCode::BAD_GATEWAY,
                "LEASE_DOWNGRADE_REJECTED",
                "Rejected outdated license lease (possible replay).",
            ));
        }

        let server_ts = hb.server_time_utc.timestamp();
        state.clock_skew_secs.store((server_ts - now).abs(), Ordering::Relaxed);
        state.cloud_reachable.store(true, Ordering::Relaxed);
        state.set_last_error(None);
        if let Some(upd) = hb.app_update
            && let Ok(mut w) = state.app_update.write()
        {
            *w = upd;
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

        let (local_s, local_st, local_c, local_t) = state.db.load_cursors();
        match hb.sync_cursors {
            Some(sc) => {
                sc.settings_version > local_s
                    || sc.staff_version > local_st
                    || sc.catalog_version > local_c
                    || sc.tables_version > local_t
            }
            None => false,
        }
    };

    // Release heartbeat_lock before flushing offline 86 queue, outbox, and pulling deltas.
    flush_pending_availability(state).await;
    flush_sync_outbox(state).await;
    if cursors_to_pull {
        let _ = perform_delta_pull(state, false).await;
    }
    state.emit_local("SYNCED");
    Ok((true, "Synced with Rasava Cloud".into()))
}

/// Pulls changed Settings, Reference Tables, Roles & Staff PIN hashes from Rasava Cloud.
/// Advances each cursor ONLY if its local SQLite write succeeded.
pub(crate) async fn perform_delta_pull(state: &AppState, force_full: bool) -> Result<bool, (StatusCode, Json<BridgeError>)> {
    let _guard = state.delta_pull_lock.lock().await;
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

    let (local_s, local_st, local_c, local_t) = state.db.load_cursors();
    let (settings_since, staff_since, catalog_since, tables_since) = if force_full {
        (0, 0, 0, 0)
    } else {
        (local_s, local_st, local_c, local_t)
    };
    let url = format!(
        "{}/api/v1/devices/sync/pull?settings_since={settings_since}&staff_since={staff_since}&catalog_since={catalog_since}&tables_since={tables_since}",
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
        Ok(r) => {
            tracing::warn!("delta pull returned HTTP {}", r.status());
            return Ok(false);
        }
        Err(e) => {
            tracing::warn!("delta pull failed: {e}");
            return Ok(false);
        }
    };
    let Ok(payload) = resp.json::<serde_json::Value>().await else {
        return Ok(false);
    };

    let mut next_s = local_s;
    let mut next_st = local_st;
    let mut next_c = local_c;
    let mut next_t = local_t;
    let mut updated = false;
    let cursors = payload.get("cursors");

    if let Some(sb) = payload.get("settings_bundle") {
        match state.db.save_settings_bundle(sb, now) {
            Ok(()) => {
                if let Some(v) = cursors.and_then(|c| c.get("settings_version")).and_then(|v| v.as_i64()) {
                    next_s = v;
                }
                updated = true;
            }
            Err(e) => {
                tracing::error!("failed to save settings_bundle locally: {e}");
                let _ = state.db.add_sync_log("CONFIG_SYNC", "ERROR", &format!("Settings save failed: {e}"), now);
            }
        }
    }
    if let Some(stb) = payload.get("staff_bundle") {
        match state.db.save_staff_bundle(stb) {
            Ok(()) => {
                if let Some(v) = cursors.and_then(|c| c.get("staff_version")).and_then(|v| v.as_i64()) {
                    next_st = v;
                }
                updated = true;
            }
            Err(e) => {
                tracing::error!("failed to save staff_bundle locally: {e}");
                let _ = state.db.add_sync_log("CONFIG_SYNC", "ERROR", &format!("Staff save failed: {e}"), now);
            }
        }
    }
    if let Some(cb) = payload.get("catalog_bundle") {
        match state.db.save_catalog_bundle(cb) {
            Ok(()) => {
                if let Some(v) = cursors.and_then(|c| c.get("catalog_version")).and_then(|v| v.as_i64()) {
                    next_c = v;
                }
                updated = true;
            }
            Err(e) => {
                tracing::error!("failed to save catalog_bundle locally: {e}");
                let _ = state.db.add_sync_log("CATALOG_SYNC", "ERROR", &format!("Catalog save failed: {e}"), now);
            }
        }
    }
    if let Some(tb) = payload.get("tables_bundle") {
        match state.db.save_tables_bundle(tb) {
            Ok(()) => {
                if let Some(v) = cursors.and_then(|c| c.get("tables_version")).and_then(|v| v.as_i64()) {
                    next_t = v;
                }
                updated = true;
            }
            Err(e) => {
                tracing::error!("failed to save tables_bundle locally: {e}");
                let _ = state.db.add_sync_log("TABLES_SYNC", "ERROR", &format!("Floorplan save failed: {e}"), now);
            }
        }
    }

    if (next_s != local_s || next_st != local_st || next_c != local_c || next_t != local_t)
        && let Err(e) = state.db.save_cursors(next_s, next_st, next_c, next_t)
    {
        tracing::error!("failed to persist sync cursors: {e}");
    }
    if updated {
        let label = if force_full { "Full config & staff resync completed" } else { "Synced outlet settings & staff profiles" };
        let _ = state.db.add_sync_log("CONFIG_SYNC", "SUCCESS", label, now);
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
                .header("accept-encoding", "identity")
                .header("cache-control", "no-cache")
                .send()
                .await
            {
                Ok(r) => r,
                Err(e) => {
                    tracing::warn!("SSE connect failed: {e}");
                    state.realtime_connected.store(false, Ordering::Relaxed);
                    state.emit_local("REALTIME_DISCONNECTED");
                    tokio::time::sleep(Duration::from_secs(jitter_secs(backoff_secs))).await;
                    backoff_secs = (backoff_secs * 2).min(30);
                    continue;
                }
            };

            if resp.status() == reqwest::StatusCode::FORBIDDEN || resp.status() == reqwest::StatusCode::UNAUTHORIZED {
                tracing::warn!("SSE rejected with status {}", resp.status());
                state.realtime_connected.store(false, Ordering::Relaxed);
                let _ = perform_heartbeat(&state).await;
                tokio::time::sleep(Duration::from_secs(jitter_secs(5))).await;
                continue;
            }
            if !resp.status().is_success() {
                tracing::warn!("SSE stream returned HTTP {}", resp.status());
                state.realtime_connected.store(false, Ordering::Relaxed);
                tokio::time::sleep(Duration::from_secs(jitter_secs(backoff_secs))).await;
                backoff_secs = (backoff_secs * 2).min(30);
                continue;
            }

            backoff_secs = 2;
            state.realtime_connected.store(true, Ordering::Relaxed);
            state.cloud_reachable.store(true, Ordering::Relaxed);
            state.set_last_error(None);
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
                        if data.is_empty() || data.contains("\"CONNECTED\"") {
                            continue;
                        }
                        // Smart dispatch: avoid wasteful license signing on pure config/staff/menu/floorplan pushes.
                        if data.contains("\"SETTINGS_UPDATED\"")
                            || data.contains("\"STAFF_UPDATED\"")
                            || data.contains("\"CATALOG_UPDATED\"")
                            || data.contains("\"TABLES_UPDATED\"")
                        {
                            let _ = perform_delta_pull(&state, false).await;
                        } else if data.contains("\"RESYNC\"") {
                            let _ = perform_heartbeat(&state).await;
                            let _ = perform_delta_pull(&state, false).await;
                        } else {
                            let _ = perform_heartbeat(&state).await;
                        }
                    }
                }
            }

            state.realtime_connected.store(false, Ordering::Relaxed);
            state.emit_local("REALTIME_DISCONNECTED");
            tokio::time::sleep(Duration::from_secs(jitter_secs(backoff_secs))).await;
            backoff_secs = (backoff_secs * 2).min(30);
        }
    });
}

pub(crate) fn spawn_background_daemon(state: AppState) {
    tokio::spawn(async move {
        // Initial boot sync 3 seconds after startup
        tokio::time::sleep(Duration::from_secs(3)).await;
        let mut backoff_secs = 10u64;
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
                if now - last_backup_ts >= DAILY_BACKUP_INTERVAL_SECS
                    && let Ok(info) = state.db.create_backup(&state.backup_dir, BACKUP_KEEP_COUNT)
                {
                    let _ = state.db.add_sync_log("BACKUP", "SUCCESS", &format!("Auto-backup {}", info.file_name), info.created_at);
                }

                match perform_heartbeat(&state).await {
                    Ok((true, _)) => {
                        backoff_secs = 10;
                    }
                    Ok((false, _)) | Err(_) => {
                        tokio::time::sleep(Duration::from_secs(jitter_secs(backoff_secs))).await;
                        backoff_secs = (backoff_secs * 2).min(120);
                        continue;
                    }
                }
            }
            // Adaptive polling: 5 min when SSE is down, 15 min while live SSE push is active.
            let next_interval = if state.realtime_connected.load(Ordering::Relaxed) {
                HEARTBEAT_INTERVAL_LIVE_SECS
            } else {
                HEARTBEAT_INTERVAL_FALLBACK_SECS
            };
            tokio::time::sleep(Duration::from_secs(next_interval)).await;
        }
    });
}

/// Flushes queued FIFO outbox events every 30 s while online so closed bills appear on Cloud promptly
/// instead of waiting up to 15 min for the next SSE heartbeat.
pub(crate) fn spawn_outbox_flusher(state: AppState) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            if state.cloud_reachable.load(Ordering::Relaxed) && state.db.outbox_pending_count() > 0 {
                flush_pending_availability(&state).await;
                flush_sync_outbox(&state).await;
            }
        }
    });
}
