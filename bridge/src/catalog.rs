use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::Utc;
use serde::Deserialize;

use crate::sync::build_signed_station_request;
use crate::{json_err, require_bridge_token, AppState, BridgeError};

#[derive(Debug, Deserialize)]
pub(crate) struct AvailabilityRequest {
    pub is_available: bool,
    pub auto_turn_on_at: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CatalogAvailabilityRequest {
    pub target_type: Option<String>,
    pub target_id: String,
    pub is_available: bool,
    pub auto_turn_on_at: Option<String>,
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

async fn apply_availability(
    state: &AppState,
    target_type: &str,
    target_id: &str,
    is_available: bool,
    auto_turn_on_at: Option<&str>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    let norm_type = match target_type.to_ascii_uppercase().as_str() {
        "VARIATION" => "VARIATION",
        "ADDON_OPTION" => "ADDON_OPTION",
        _ => "ITEM",
    };
    let found = state
        .db
        .set_target_availability(norm_type, target_id, is_available, auto_turn_on_at)
        .map_err(|e| crate::error::db_err("set_target_availability", e))?;
    if !found {
        return Err(json_err(
            StatusCode::NOT_FOUND,
            "ITEM_NOT_FOUND",
            "Menu target not found locally",
        ));
    }

    let now = Utc::now().timestamp();
    let mut synced_cloud = false;
    if let Some(ident) = state
        .db
        .load_identity()
        .ok()
        .flatten()
        .filter(|i| i.device_status == "ACTIVE")
        && let Some(cloud_req) = build_signed_station_request(
            &state.http,
            reqwest::Method::POST,
            "/api/v1/master-station/menu/availability",
            &ident,
            now,
        )
    {
        let body = serde_json::json!({
            "target_type": norm_type,
            "target_id": target_id,
            "item_id": if norm_type == "ITEM" { Some(target_id) } else { None },
            "is_available": is_available,
            "auto_turn_on_at": if is_available { None } else { auto_turn_on_at },
        });
        match cloud_req.json(&body).send().await {
            Ok(r) if r.status().is_success() => {
                synced_cloud = true;
                let _ = state.db.clear_pending_availability(norm_type, target_id);
            }
            Ok(r) => {
                tracing::warn!("cloud availability push returned HTTP {} (queued locally)", r.status());
                let _ = state.db.queue_pending_availability(
                    norm_type,
                    target_id,
                    is_available,
                    auto_turn_on_at,
                    now,
                );
            }
            Err(e) => {
                tracing::warn!("cloud availability push failed (queued locally): {e}");
                let _ = state.db.queue_pending_availability(
                    norm_type,
                    target_id,
                    is_available,
                    auto_turn_on_at,
                    now,
                );
            }
        }
    } else {
        let _ = state.db.queue_pending_availability(
            norm_type,
            target_id,
            is_available,
            auto_turn_on_at,
            now,
        );
    }

    state.emit_local("CONFIG_UPDATED");
    Ok(Json(serde_json::json!({
        "ok": true,
        "target_type": norm_type,
        "target_id": target_id,
        "item_id": target_id,
        "is_available": is_available,
        "auto_turn_on_at": if is_available { None } else { auto_turn_on_at },
        "synced_cloud": synced_cloud,
    })))
}

/// Offline-safe availability toggle for menu items (legacy route shape).
pub(crate) async fn local_set_item_availability(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(item_id): Path<String>,
    Json(req): Json<AvailabilityRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    let actor = crate::pos::require_staff_session(&headers, &state, Utc::now().timestamp())?;
    crate::pos::require_perm(&actor, "menu.manage")?;
    apply_availability(
        &state,
        "ITEM",
        &item_id,
        req.is_available,
        req.auto_turn_on_at.as_deref(),
    )
    .await
}

/// Offline-safe availability toggle for items, variations, or add-on options.
pub(crate) async fn local_set_catalog_availability(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CatalogAvailabilityRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    let actor = crate::pos::require_staff_session(&headers, &state, Utc::now().timestamp())?;
    crate::pos::require_perm(&actor, "menu.manage")?;
    apply_availability(
        &state,
        req.target_type.as_deref().unwrap_or("ITEM"),
        &req.target_id,
        req.is_available,
        req.auto_turn_on_at.as_deref(),
    )
    .await
}
