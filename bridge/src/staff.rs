use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::Utc;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use crate::{json_err, require_bridge_token, AppState, BridgeError};

const MAX_FAILED_ATTEMPTS: u32 = 5;
const LOCKOUT_SECS: i64 = 30;

fn auth_throttle() -> &'static Mutex<HashMap<String, (u32, i64)>> {
    static MAP: OnceLock<Mutex<HashMap<String, (u32, i64)>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn check_lockout(username: &str, now: i64) -> Option<i64> {
    let key = username.trim().to_ascii_lowercase();
    let map = auth_throttle().lock().unwrap_or_else(|e| e.into_inner());
    let (fails, last_ts) = *map.get(&key)?;
    if fails >= MAX_FAILED_ATTEMPTS && now - last_ts < LOCKOUT_SECS {
        Some(LOCKOUT_SECS - (now - last_ts))
    } else {
        None
    }
}

fn record_attempt(username: &str, ok: bool, now: i64) {
    let key = username.trim().to_ascii_lowercase();
    let mut map = auth_throttle().lock().unwrap_or_else(|e| e.into_inner());
    if ok {
        map.remove(&key);
    } else {
        let entry = map.entry(key).or_insert((0, now));
        if now - entry.1 >= LOCKOUT_SECS {
            *entry = (1, now);
        } else {
            entry.0 = entry.0.saturating_add(1);
            entry.1 = now;
        }
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct StaffLoginRequest {
    username: String,
    password: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct StaffApprovalRequest {
    username: String,
    password: String,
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
    let username = req.username.trim();
    if username.is_empty() || req.password.is_empty() {
        return Err(json_err(
            StatusCode::BAD_REQUEST,
            "MISSING_CREDENTIALS",
            "Enter both username and password.",
        ));
    }
    let now = Utc::now().timestamp();
    if let Some(wait) = check_lockout(username, now) {
        return Err(json_err(
            StatusCode::TOO_MANY_REQUESTS,
            "STAFF_AUTH_LOCKED",
            format!("Too many failed attempts. Try again in {wait}s."),
        ));
    }
    match state.db.login_staff_password(username, &req.password, now) {
        Some(data) => {
            record_attempt(username, true, now);
            Ok(Json(data))
        }
        None => {
            record_attempt(username, false, now);
            Err(json_err(
                StatusCode::UNAUTHORIZED,
                "INVALID_STAFF_CREDENTIALS",
                "Invalid staff username or password.",
            ))
        }
    }
}

pub(crate) async fn local_staff_verify_approval(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<StaffApprovalRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let username = req.username.trim();
    if username.is_empty() || req.password.is_empty() {
        return Err(json_err(
            StatusCode::BAD_REQUEST,
            "MISSING_CREDENTIALS",
            "Enter manager username and password.",
        ));
    }
    let now = Utc::now().timestamp();
    if let Some(wait) = check_lockout(username, now) {
        return Err(json_err(
            StatusCode::TOO_MANY_REQUESTS,
            "STAFF_AUTH_LOCKED",
            format!("Too many failed attempts. Try again in {wait}s."),
        ));
    }
    match state
        .db
        .verify_staff_approval(username, &req.password, req.required_permission.as_deref())
    {
        Some(approver) => {
            record_attempt(username, true, now);
            Ok(Json(approver))
        }
        None => {
            record_attempt(username, false, now);
            Err(json_err(
                StatusCode::FORBIDDEN,
                "INVALID_OVERRIDE_CREDENTIALS",
                "Credentials are invalid or lack required approval permission.",
            ))
        }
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

pub(crate) async fn local_staff_restore(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<StaffLogoutRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(&headers, &state.bridge_token)?;
    let Some(tok) = req.token.as_deref().filter(|s| !s.trim().is_empty()) else {
        return Err(json_err(
            StatusCode::UNAUTHORIZED,
            "SESSION_EXPIRED",
            "No active staff session.",
        ));
    };
    let now = Utc::now().timestamp();
    match state.db.restore_staff_session(tok, now) {
        Some(data) => Ok(Json(data)),
        None => Err(json_err(
            StatusCode::UNAUTHORIZED,
            "SESSION_EXPIRED",
            "Staff session expired or account is inactive.",
        )),
    }
}
