use axum::http::StatusCode;
use axum::Json;
use chrono::{DateTime, Utc};
use serde::Deserialize;
use std::sync::atomic::Ordering;
use std::time::Duration;

use crate::db::{LocalIdentity, LocalLicense, LocalOutlet};
use crate::lease::{
    api_base_url, default_trusted_keys, sign_device_pop, verify_license_lease,
};
use crate::{
    json_err, AppState, BridgeError, BACKUP_KEEP_COUNT, DAILY_BACKUP_INTERVAL_SECS,
    HEARTBEAT_INTERVAL_FALLBACK_SECS, HEARTBEAT_INTERVAL_LIVE_SECS,
};

/// Merges `REQUIRED` status into `app_update` without clobbering `download_url` / `latest_version`.
fn mark_upgrade_required(state: &AppState, err_body: Option<&str>) {
    if let Ok(mut w) = state.app_update.write() {
        let mut obj = w.as_object().cloned().unwrap_or_default();
        obj.insert("status".into(), serde_json::json!("REQUIRED"));
        if let Some(raw) = err_body
            && let Ok(v) = serde_json::from_str::<serde_json::Value>(raw)
            && let Some(details) = v.get("error").and_then(|e| e.get("details")).and_then(|d| d.as_object())
        {
            for (k, val) in details {
                obj.insert(k.clone(), val.clone());
            }
        }
        *w = serde_json::Value::Object(obj);
    }
    state.emit_local("UPDATE_REQUIRED");
}

/// Builds a Master Station cloud request with bearer token, Ed25519 Proof-of-Possession,
/// protocol version, app version, client kind, and correlation request ID headers.
pub(crate) fn build_signed_station_request(
    client: &reqwest::Client,
    method: reqwest::Method,
    path: &str,
    ident: &LocalIdentity,
    now: i64,
) -> Option<reqwest::RequestBuilder> {
    let pop_sig = sign_device_pop(&ident.device_privkey_b64, &ident.device_id, now)?;
    let url = format!("{}{}", api_base_url(), path);
    Some(
        client
            .request(method, url)
            .bearer_auth(&ident.device_token)
            .header("x-station-timestamp", now.to_string())
            .header("x-station-signature", pop_sig)
            .header(crate::protocol::PROTOCOL_HEADER, crate::protocol::PROTOCOL_VERSION.to_string())
            .header(crate::protocol::APP_VERSION_HEADER, env!("CARGO_PKG_VERSION"))
            .header(crate::protocol::CLIENT_KIND_HEADER, "master")
            .header(crate::protocol::REQUEST_ID_HEADER, uuid::Uuid::now_v7().to_string()),
    )
}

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
    #[serde(default)]
    pub inventory_version: i64,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CloudHeartbeatResponse {
    pub station_status: String,
    pub outlet: CloudOutletSnapshot,
    pub license_lease_jwt: String,
    pub server_time_utc: DateTime<Utc>,
    #[serde(default)]
    pub app_update: Option<serde_json::Value>,
    #[serde(default)]
    pub sync_cursors: Option<CloudSyncCursors>,
    #[serde(default)]
    pub new_station_token: Option<String>,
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
    let url = format!("{}/api/v1/time", api_base_url());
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

/// Drains queued offline availability toggles upstream before delta pulls overwrite local rows.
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
    for (target_type, target_id, is_available, auto_turn_on_at) in pending {
        let now = Utc::now().timestamp();
        let Some(req) = build_signed_station_request(
            &state.http,
            reqwest::Method::POST,
            "/api/v1/master-station/menu/availability",
            &ident,
            now,
        ) else {
            return;
        };
        match req
            .json(&serde_json::json!({
                "target_type": target_type,
                "target_id": target_id,
                "item_id": if target_type == "ITEM" { Some(target_id.as_str()) } else { None },
                "is_available": is_available,
                "auto_turn_on_at": auto_turn_on_at,
            }))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => {
                let _ = state.db.clear_pending_availability(&target_type, &target_id);
            }
            Ok(r) if r.status() == reqwest::StatusCode::NOT_FOUND => {
                let text = r.text().await.unwrap_or_default();
                // Only clear if the item itself was deleted — never silently drop on route 404 skew.
                if text.contains("NOT_FOUND") {
                    let _ = state.db.clear_pending_availability(&target_type, &target_id);
                } else {
                    state.db.record_pending_availability_error(&target_type, &target_id, "HTTP 404");
                    continue;
                }
            }
            Ok(r) if r.status() == reqwest::StatusCode::UPGRADE_REQUIRED => {
                let text = r.text().await.unwrap_or_default();
                mark_upgrade_required(state, Some(&text));
                break;
            }
            Ok(r) => {
                let st = r.status();
                tracing::warn!("pending availability flush returned HTTP {st} for {target_type}:{target_id}");
                state.db.record_pending_availability_error(&target_type, &target_id, &format!("HTTP {st}"));
                // Continue past a single bad toggle so later menu updates still propagate.
                continue;
            }
            Err(e) => {
                tracing::warn!("pending availability flush paused: {e}");
                break;
            }
        }
    }
}

pub(crate) enum FlushOutcome {
    Idle,
    Synced,
    UpgradeRequired,
    RetryableError,
}

/// Drains queued FIFO `sync_outbox` events upstream to `POST /api/v1/master-station/sync/push`.
/// Quarantined events stay marked for inspection without blocking later orders.
pub(crate) async fn flush_sync_outbox(state: &AppState) -> FlushOutcome {
    let Some(ident) = state
        .db
        .load_identity()
        .ok()
        .flatten()
        .filter(|i| i.device_status == "ACTIVE")
    else {
        return FlushOutcome::Idle;
    };
    let mut any_progressed = false;
    for _ in 0..5 {
        let batch = state.db.pending_outbox_batch(50);
        if batch.is_empty() {
            return if any_progressed { FlushOutcome::Synced } else { FlushOutcome::Idle };
        }
        let now = Utc::now().timestamp();
        let Some(req) = build_signed_station_request(
            &state.http,
            reqwest::Method::POST,
            "/api/v1/master-station/sync/push",
            &ident,
            now,
        ) else {
            return FlushOutcome::RetryableError;
        };
        let resp = match req
            .json(&serde_json::json!({
                "protocol_version": crate::protocol::PROTOCOL_VERSION,
                "app_version": env!("CARGO_PKG_VERSION"),
                "events": batch,
            }))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => r,
            Ok(r) if r.status() == reqwest::StatusCode::UPGRADE_REQUIRED => {
                let text = r.text().await.unwrap_or_default();
                mark_upgrade_required(state, Some(&text));
                return FlushOutcome::UpgradeRequired;
            }
            Ok(r) if matches!(r.status(), reqwest::StatusCode::BAD_REQUEST | reqwest::StatusCode::UNPROCESSABLE_ENTITY) => {
                // Batch-level 400/422: bisect to isolate a single poisoned event without stalling healthy orders.
                let status = r.status();
                let err_text = r.text().await.unwrap_or_default();
                if batch.len() == 1 {
                    if let Some(eid) = batch[0].get("event_id").and_then(|v| v.as_str()) {
                        state.db.mark_outbox_quarantined(eid, &format!("HTTP {status}: {err_text}"));
                        any_progressed = true;
                        state.emit_local("OUTBOX_UPDATED");
                        continue;
                    }
                } else {
                    for single in &batch {
                        let Some(sreq) = build_signed_station_request(
                            &state.http,
                            reqwest::Method::POST,
                            "/api/v1/master-station/sync/push",
                            &ident,
                            Utc::now().timestamp(),
                        ) else {
                            return FlushOutcome::RetryableError;
                        };
                        let Ok(sr) = sreq
                            .json(&serde_json::json!({
                                "protocol_version": crate::protocol::PROTOCOL_VERSION,
                                "app_version": env!("CARGO_PKG_VERSION"),
                                "events": [single],
                            }))
                            .send()
                            .await
                        else {
                            return FlushOutcome::RetryableError;
                        };
                        if sr.status() == reqwest::StatusCode::UPGRADE_REQUIRED {
                            let t = sr.text().await.unwrap_or_default();
                            mark_upgrade_required(state, Some(&t));
                            return FlushOutcome::UpgradeRequired;
                        }
                        if matches!(sr.status(), reqwest::StatusCode::BAD_REQUEST | reqwest::StatusCode::UNPROCESSABLE_ENTITY) {
                            let st = sr.status();
                            let t = sr.text().await.unwrap_or_default();
                            if let Some(eid) = single.get("event_id").and_then(|v| v.as_str()) {
                                state.db.mark_outbox_quarantined(eid, &format!("HTTP {st}: {t}"));
                                any_progressed = true;
                            }
                        } else if sr.status().is_success()
                            && let Ok(sb) = sr.json::<serde_json::Value>().await
                            && let Some(arr) = sb.get("results").and_then(|v| v.as_array())
                        {
                            for res_item in arr {
                                let Some(eid) = res_item.get("event_id").and_then(|v| v.as_str()) else { continue };
                                match res_item.get("status").and_then(|v| v.as_str()).unwrap_or("") {
                                    "ACK" | "DUPLICATE" => {
                                        state.db.mark_outbox_synced(eid, now);
                                        any_progressed = true;
                                    }
                                    "QUARANTINED" => {
                                        let msg = res_item.get("error").and_then(|v| v.as_str()).unwrap_or("Rejected by server");
                                        state.db.mark_outbox_quarantined(eid, msg);
                                        any_progressed = true;
                                    }
                                    other => {
                                        let msg = res_item.get("error").and_then(|v| v.as_str()).unwrap_or(other);
                                        state.db.mark_outbox_deferred(eid, msg);
                                    }
                                }
                            }
                        }
                    }
                    state.emit_local("OUTBOX_UPDATED");
                    return FlushOutcome::RetryableError;
                }
                return FlushOutcome::RetryableError;
            }
            Ok(r) => {
                tracing::warn!("sync outbox push returned HTTP {}", r.status());
                return FlushOutcome::RetryableError;
            }
            Err(e) => {
                tracing::warn!("sync outbox push paused (offline): {e}");
                return FlushOutcome::RetryableError;
            }
        };
        let Ok(body) = resp.json::<serde_json::Value>().await else {
            return FlushOutcome::RetryableError;
        };
        if let Some(results) = body.get("results").and_then(|v| v.as_array()) {
            let mut progressed = false;
            let mut saw_deferred = false;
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
                    "DEFERRED" => {
                        let msg = r.get("error").and_then(|v| v.as_str()).unwrap_or("Deferred by server");
                        state.db.mark_outbox_deferred(eid, msg);
                        saw_deferred = true;
                    }
                    other => {
                        // Future unknown status: retain PENDING for safe retry after upgrade.
                        tracing::warn!(status = other, event_id = eid, "Unknown sync push result status; keeping PENDING");
                        let msg = r.get("error").and_then(|v| v.as_str()).unwrap_or("Unrecognized sync status");
                        state.db.mark_outbox_deferred(eid, msg);
                        saw_deferred = true;
                    }
                }
            }
            if progressed {
                any_progressed = true;
                state.emit_local("OUTBOX_UPDATED");
            }
            if saw_deferred && !progressed {
                return FlushOutcome::RetryableError;
            }
            if !progressed && !saw_deferred {
                return FlushOutcome::RetryableError;
            }
        } else {
            return FlushOutcome::RetryableError;
        }
    }
    if any_progressed { FlushOutcome::Synced } else { FlushOutcome::Idle }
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

        let req = build_signed_station_request(
            &state.http,
            reqwest::Method::POST,
            "/api/v1/master-station/heartbeat",
            &ident,
            now,
        )
        .ok_or_else(|| json_err(StatusCode::INTERNAL_SERVER_ERROR, "KEY_ERROR", "Local device signing key is invalid"))?;
        let resp = match req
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
            if code == "PROTOCOL_UPGRADE_REQUIRED" || status == reqwest::StatusCode::UPGRADE_REQUIRED {
                mark_upgrade_required(state, Some(&text));
                return Err(json_err(StatusCode::UPGRADE_REQUIRED, "PROTOCOL_UPGRADE_REQUIRED", msg));
            }
            if code == "STATION_POP_EXPIRED" {
                refresh_clock_skew(state).await;
                let _ = state.db.add_sync_log("HEARTBEAT", "ERROR", &msg, now);
                state.emit_local("SYNC_STATE_CHANGED");
                return Err(json_err(StatusCode::BAD_GATEWAY, &code, msg));
            }
            if code == "STATION_REVOKED" {
                let _ = state.db.set_device_status("REVOKED");
                let _ = state.db.add_sync_log("HEARTBEAT", "REVOKED", &msg, now);
                state.realtime_connected.store(false, Ordering::Relaxed);
                crate::lan_hub::stop_lan_hub(state).await;
                state.emit_local("STATION_REVOKED");
                return Ok((true, msg));
            }
            if matches!(code.as_str(), "INVALID_STATION_TOKEN" | "MISSING_STATION_TOKEN") {
                tracing::warn!(code = %code, "Station token rejected transiently; awaiting re-auth");
                let _ = state.db.add_sync_log("HEARTBEAT", "AUTH_ERROR", &msg, now);
                state.emit_local("SYNC_STATE_CHANGED");
                return Err(json_err(StatusCode::UNAUTHORIZED, &code, msg));
            }
            let _ = state.db.add_sync_log("HEARTBEAT", "ERROR", &msg, now);
            state.emit_local("SYNC_STATE_CHANGED");
            return Err(json_err(StatusCode::BAD_GATEWAY, &code, msg));
        }

        let hb = resp.json::<CloudHeartbeatResponse>().await
            .map_err(|e| crate::error::bad_cloud_response("heartbeat", e))?;
        if let Some(ref rotated_token) = hb.new_station_token
            && let Err(e) = state.db.update_device_token(rotated_token)
        {
            tracing::error!("failed to persist rotated station token: {e}");
        }
        let keys = default_trusted_keys(Some(&ident.server_kid), Some(&ident.server_pubkey_b64));
        let (_, claims) = verify_license_lease(&hb.license_lease_jwt, &keys)
            .map_err(crate::error::license_verify_err)?;
        if claims.station_id.to_string() != ident.device_id
            || claims.outlet_id.to_string() != ident.outlet_id
            || claims.tenant_id.to_string() != ident.tenant_id
        {
            let _ = state.db.add_sync_log("HEARTBEAT", "ERROR", "Received lease with mismatched station identity claims", now);
            return Err(json_err(
                StatusCode::BAD_GATEWAY,
                "LEASE_IDENTITY_MISMATCH",
                "Signed lease claims did not match this Host Terminal.",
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
            pincode: hb.outlet.pincode, phone: hb.outlet.phone, day_cutoff_hour: hb.outlet.day_cutoff_hour,
            synced_at: server_ts,
        };
        let lic = LocalLicense {
            license_lease_jwt: hb.license_lease_jwt, plan_code: claims.plan_code, plan_name: claims.plan_name,
            status: format!("{:?}", claims.status).to_uppercase(), valid_until_utc: claims.valid_until_utc,
            grace_until_utc: claims.grace_until_utc, license_version: claims.license_version,
            last_cloud_sync_utc: server_ts, last_seen_wall_utc: server_ts,
        };
        state.db.update_sync_snapshot(&hb.station_status, &outlet, &lic)
            .map_err(|e| crate::error::db_err("update_sync_snapshot", e))?;
        let _ = state.db.add_sync_log("HEARTBEAT", "SUCCESS", &format!("Synced license v{} ({})", lic.license_version, hb.station_status), server_ts);

        let (local_s, local_st, local_c, local_t) = state.db.load_cursors();
        let local_inv = state.db.get_inventory_cursor();
        match hb.sync_cursors {
            Some(sc) => {
                sc.settings_version > local_s
                    || sc.staff_version > local_st
                    || sc.catalog_version > local_c
                    || sc.tables_version > local_t
                    || sc.inventory_version > local_inv
            }
            None => false,
        }
    };

    // Release heartbeat_lock before flushing offline availability queue, outbox, and pulling deltas.
    flush_pending_availability(state).await;
    flush_sync_outbox(state).await;
    if cursors_to_pull {
        let _ = perform_delta_pull(state, false).await;
    }
    state.emit_local("SYNCED");
    Ok((true, "Synced with Rasava Meridian".into()))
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
    let (local_s, local_st, local_c, local_t) = state.db.load_cursors();
    let local_inv = state.db.get_inventory_cursor();
    let auto_resync = state.db.is_pending_full_resync();
    let effective_full = force_full || auto_resync;
    let (settings_since, staff_since, catalog_since, tables_since, inventory_since) = if effective_full {
        (0, 0, 0, 0, 0)
    } else {
        (local_s, local_st, local_c, local_t, local_inv)
    };
    let path = format!(
        "/api/v1/master-station/sync/pull?settings_since={settings_since}&staff_since={staff_since}&catalog_since={catalog_since}&tables_since={tables_since}&inventory_since={inventory_since}"
    );
    let Some(req) = build_signed_station_request(&state.http, reqwest::Method::GET, &path, &ident, now) else {
        return Ok(false);
    };
    let resp = match req.send().await
    {
        Ok(r) if r.status().is_success() => r,
        Ok(r) if r.status() == reqwest::StatusCode::UPGRADE_REQUIRED => {
            let text = r.text().await.unwrap_or_default();
            mark_upgrade_required(state, Some(&text));
            return Err(json_err(StatusCode::UPGRADE_REQUIRED, "PROTOCOL_UPGRADE_REQUIRED", "App update required before syncing"));
        }
        Ok(r) => {
            let st = r.status();
            let msg = format!("Cloud sync pull returned HTTP {st}");
            tracing::warn!("{msg}");
            let _ = state.db.add_sync_log("CONFIG_SYNC", "ERROR", &msg, now);
            return Err(json_err(StatusCode::BAD_GATEWAY, "DELTA_PULL_FAILED", msg));
        }
        Err(e) => {
            let msg = format!("Cloud sync pull failed: {e}");
            tracing::warn!("{msg}");
            let _ = state.db.add_sync_log("CONFIG_SYNC", "ERROR", &msg, now);
            return Err(json_err(StatusCode::BAD_GATEWAY, "DELTA_PULL_FAILED", msg));
        }
    };
    let payload = match resp.json::<serde_json::Value>().await {
        Ok(v) => v,
        Err(e) => {
            let msg = format!("Invalid sync pull JSON: {e}");
            tracing::warn!("{msg}");
            let _ = state.db.add_sync_log("CONFIG_SYNC", "ERROR", &msg, now);
            return Err(json_err(StatusCode::BAD_GATEWAY, "DELTA_PULL_FAILED", msg));
        }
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
    let mut staff_err: Option<String> = None;
    if let Some(stb) = payload.get("staff_bundle") {
        match state.db.save_staff_bundle(stb) {
            Ok(()) => {
                if let Some(v) = cursors.and_then(|c| c.get("staff_version")).and_then(|v| v.as_i64()) {
                    next_st = v;
                }
                updated = true;
            }
            Err(e) => {
                let msg = format!("Staff save failed: {e}");
                tracing::error!("{msg}");
                let _ = state.db.add_sync_log("CONFIG_SYNC", "ERROR", &msg, now);
                staff_err = Some(msg);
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
    if let Some(ib) = payload.get("inventory_bundle") {
        match state.db.save_inventory_bundle(ib) {
            Ok(()) => {
                if let Some(v) = cursors.and_then(|c| c.get("inventory_version")).and_then(|v| v.as_i64()) {
                    state.db.save_inventory_cursor(v);
                }
                updated = true;
            }
            Err(e) => {
                tracing::error!("failed to save inventory_bundle locally: {e}");
                let _ = state.db.add_sync_log("INVENTORY_SYNC", "ERROR", &format!("Inventory save failed: {e}"), now);
            }
        }
    }

    if (next_s != local_s || next_st != local_st || next_c != local_c || next_t != local_t)
        && let Err(e) = state.db.save_cursors(next_s, next_st, next_c, next_t)
    {
        tracing::error!("failed to persist sync cursors: {e}");
    }
    if updated {
        if auto_resync && staff_err.is_none() {
            state.db.clear_pending_full_resync();
        }
        let label = if effective_full { "Full config & staff resync completed" } else { "Synced outlet settings & staff profiles" };
        let _ = state.db.add_sync_log("CONFIG_SYNC", "SUCCESS", label, now);
        state.emit_local("CONFIG_UPDATED");
    }
    if let Some(msg) = staff_err {
        return Err(json_err(StatusCode::INTERNAL_SERVER_ERROR, "STAFF_SYNC_FAILED", msg));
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
            let Some(req) = build_signed_station_request(
                &state.sse_http,
                reqwest::Method::GET,
                "/api/v1/master-station/events",
                &ident,
                now,
            ) else {
                tokio::time::sleep(Duration::from_secs(10)).await;
                continue;
            };
            let resp = match req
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

            if resp.status() == reqwest::StatusCode::UPGRADE_REQUIRED {
                let text = resp.text().await.unwrap_or_default();
                mark_upgrade_required(&state, Some(&text));
                state.realtime_connected.store(false, Ordering::Relaxed);
                tokio::time::sleep(Duration::from_secs(jitter_secs(120))).await;
                continue;
            }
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
                        if data.is_empty() {
                            continue;
                        }
                        let ev_type = serde_json::from_str::<serde_json::Value>(data)
                            .ok()
                            .and_then(|v| v.get("type").and_then(|t| t.as_str()).map(str::to_string));
                        match ev_type.as_deref() {
                            Some("CONNECTED") => continue,
                            Some("SETTINGS_UPDATED")
                            | Some("STAFF_UPDATED")
                            | Some("CATALOG_UPDATED")
                            | Some("TABLES_UPDATED")
                            | Some("INVENTORY_UPDATED")
                            | Some("OUTLET_UPDATED") => {
                                let _ = perform_delta_pull(&state, false).await;
                            }
                            Some("RESYNC") | Some("LICENSE_UPDATED") => {
                                let _ = perform_heartbeat(&state).await;
                                let _ = perform_delta_pull(&state, false).await;
                            }
                            Some("STATION_REVOKED") => {
                                let _ = perform_heartbeat(&state).await;
                            }
                            Some(other) => {
                                // Never trigger a heartbeat storm on unknown future cloud SSE events.
                                tracing::debug!(event_type = other, "Ignoring unrecognized cloud SSE event");
                            }
                            None => {
                                tracing::debug!("Ignoring non-JSON cloud SSE payload");
                            }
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

            // Daily local SQLite hygiene & backup runs regardless of cloud activation status.
            let last_backup_ts = state
                .db
                .latest_backup_info(&state.backup_dir)
                .map(|b| b.created_at)
                .unwrap_or(0);
            let now = Utc::now().timestamp();
            if now - last_backup_ts >= DAILY_BACKUP_INTERVAL_SECS {
                let (pruned_outbox, pruned_prints, pruned_sessions) = state.db.prune_stale_records(now);
                if pruned_outbox + pruned_prints + pruned_sessions > 0 {
                    let _ = state.db.add_sync_log(
                        "HYGIENE",
                        "SUCCESS",
                        &format!("Pruned {pruned_outbox} outbox, {pruned_prints} print jobs, {pruned_sessions} expired sessions"),
                        now,
                    );
                    if state.db.maybe_vacuum() {
                        tracing::info!("local database vacuumed after pruning");
                    }
                }
                if let Ok(info) = state.db.create_backup(&state.backup_dir, BACKUP_KEEP_COUNT) {
                    let _ = state.db.add_sync_log("BACKUP", "SUCCESS", &format!("Auto-backup {}", info.file_name), info.created_at);
                }
            }

            if should_sync {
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

/// Flushes queued FIFO outbox events every 30 s while online, with exponential backoff + jitter
/// on transient errors and immediate pause on HTTP 426 (upgrade required).
pub(crate) fn spawn_outbox_flusher(state: AppState) {
    tokio::spawn(async move {
        let mut backoff_secs = 30u64;
        loop {
            tokio::time::sleep(Duration::from_secs(jitter_secs(backoff_secs))).await;
            if state.cloud_reachable.load(Ordering::Relaxed) && state.db.outbox_pending_count() > 0 {
                flush_pending_availability(&state).await;
                match flush_sync_outbox(&state).await {
                    FlushOutcome::Idle | FlushOutcome::Synced => {
                        backoff_secs = 30;
                    }
                    FlushOutcome::RetryableError => {
                        backoff_secs = (backoff_secs * 2).min(300);
                    }
                    FlushOutcome::UpgradeRequired => {
                        tracing::warn!("outbox flusher paused: application update required");
                        backoff_secs = 300;
                    }
                }
            } else {
                backoff_secs = 30;
            }
        }
    });
}
