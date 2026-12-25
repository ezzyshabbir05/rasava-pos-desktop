use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::Utc;
use serde::Deserialize;

use crate::{json_err, require_bridge_token, AppState, BridgeError};

#[derive(Debug, Deserialize)]
pub(crate) struct StaffLoginRequest {
    username: Option<String>,
    password: Option<String>,
    pin: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct StaffPinVerifyRequest {
    pin: String,
    required_permission: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct StaffLogoutRequest {
    token: Option<String>,
}

pub(crate) async fn local_staff_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<StaffLoginRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let now = Utc::now().timestamp();
    let sess = if let Some(pin) = req.pin.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        state.db.login_staff_pin(pin, now)
    } else if let (Some(u), Some(p)) = (req.username.as_deref(), req.password.as_deref()) {
        state.db.login_staff_password(u, p, now)
    } else {
        return Err(json_err(StatusCode::BAD_REQUEST, "MISSING_CREDENTIALS", "Enter username + password or a Quick PIN."));
    };
    match sess {
        Some(data) => Ok(Json(data)),
        None => Err(json_err(StatusCode::UNAUTHORIZED, "INVALID_STAFF_CREDENTIALS", "Invalid staff credentials or PIN.")),
    }
}

pub(crate) async fn local_staff_pin_verify(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<StaffPinVerifyRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    match state.db.verify_staff_pin_permission(&req.pin, req.required_permission.as_deref()) {
        Some(approver) => Ok(Json(approver)),
        None => Err(json_err(StatusCode::FORBIDDEN, "INVALID_OVERRIDE_PIN", "PIN is invalid or lacks required permission.")),
    }
}

pub(crate) async fn local_staff_logout(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<StaffLogoutRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    if let Some(tok) = req.token.as_deref().filter(|s| !s.is_empty()) {
        state.db.logout_staff_session(tok);
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}
