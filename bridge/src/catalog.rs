use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::Utc;
use serde::Deserialize;

use crate::lease::{sign_device_pop, DEFAULT_API_BASE_URL};
use crate::{json_err, require_bridge_token, AppState, BridgeError};

#[derive(Debug, Deserialize)]
pub(crate) struct AvailabilityRequest {
    pub is_available: bool,
}

pub(crate) async fn local_menu(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(state.db.load_menu_payload()))
}

pub(crate) async fn local_floorplan(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(state.db.load_floorplan_payload()))
}

/// Offline-safe 86 (Out-of-Stock) toggle: updates local SQLite immediately,
/// then best-effort pushes upstream to Rasava Cloud with Ed25519 PoP.
pub(crate) async fn local_set_item_availability(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(item_id): Path<String>,
    Json(req): Json<AvailabilityRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let found = state
        .db
        .set_item_availability(&item_id, req.is_available)
        .map_err(|e| json_err(StatusCode::INTERNAL_SERVER_ERROR, "DB_ERROR", e.to_string()))?;
    if !found {
        return Err(json_err(StatusCode::NOT_FOUND, "ITEM_NOT_FOUND", "Menu item not found locally"));
    }

    let now = Utc::now().timestamp();
    let mut synced_cloud = false;
    if let Some(ident) = state
        .db
        .load_identity()
        .ok()
        .flatten()
        .filter(|i| i.device_status == "ACTIVE")
        && let Some(pop_sig) = sign_device_pop(&ident.device_privkey_b64, &ident.device_id, now)
    {
        let url = format!("{}/api/v1/devices/menu/availability", DEFAULT_API_BASE_URL.trim_end_matches('/'));
        match state
            .http
            .post(&url)
            .bearer_auth(&ident.device_token)
            .header("x-device-timestamp", now.to_string())
            .header("x-device-signature", pop_sig)
            .json(&serde_json::json!({
                "item_id": item_id,
                "is_available": req.is_available,
            }))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => {
                synced_cloud = true;
                let _ = state.db.clear_pending_availability(&item_id);
            }
            Ok(r) => {
                tracing::warn!("cloud 86 push returned HTTP {} (queued locally)", r.status());
                let _ = state.db.queue_pending_availability(&item_id, req.is_available, now);
            }
            Err(e) => {
                tracing::warn!("cloud 86 push failed (queued locally): {e}");
                let _ = state.db.queue_pending_availability(&item_id, req.is_available, now);
            }
        }
    } else {
        let _ = state.db.queue_pending_availability(&item_id, req.is_available, now);
    }

    state.emit_local("CONFIG_UPDATED");
    Ok(Json(serde_json::json!({
        "ok": true,
        "item_id": item_id,
        "is_available": req.is_available,
        "synced_cloud": synced_cloud,
    })))
}
