use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::time::Duration;
use tokio::sync::broadcast;

use crate::{json_err, AppState, BridgeError};

#[derive(Debug, Deserialize)]
struct LanPairReq {
    pin_code: String,
    device_name: String,
    #[serde(default = "default_role")]
    role: String,
}

fn default_role() -> String {
    "CAPTAIN".into()
}

async fn lan_cors_middleware(req: Request, next: Next) -> Response {
    if req.method() == Method::OPTIONS {
        return (
            StatusCode::NO_CONTENT,
            [
                (header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*")),
                (header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, POST, OPTIONS")),
                (header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("Authorization, Content-Type")),
            ],
        )
            .into_response();
    }
    let mut resp = next.run(req).await;
    let h = resp.headers_mut();
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("Authorization, Content-Type"));
    resp
}

fn require_lan_token(headers: &HeaderMap, state: &AppState) -> Result<(), (StatusCode, Json<BridgeError>)> {
    let raw = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
        .unwrap_or("");
    if raw.is_empty() || !state.db.validate_lan_token(raw, Utc::now().timestamp()) {
        return Err(json_err(StatusCode::UNAUTHORIZED, "INVALID_LAN_TOKEN", "Valid LAN client token required"));
    }
    Ok(())
}

async fn lan_health() -> Json<Value> {
    Json(json!({ "status": "ok", "service": "rasava-lan-hub" }))
}

async fn lan_pair(
    State(state): State<AppState>,
    Json(req): Json<LanPairReq>,
) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    let out = state
        .db
        .pair_lan_client(&req.pin_code, &req.device_name, &req.role, Utc::now().timestamp())
        .map_err(|e| json_err(StatusCode::BAD_REQUEST, "LAN_PAIR_FAILED", e.to_string()))?;
    state.emit_local("LAN_CLIENT_PAIRED");
    Ok(Json(out))
}

async fn lan_state(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    require_lan_token(&headers, &state)?;
    Ok(Json(state.db.pos_overview_state()))
}

async fn lan_menu(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    require_lan_token(&headers, &state)?;
    Ok(Json(state.db.load_menu_payload()))
}

async fn lan_floorplan(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    require_lan_token(&headers, &state)?;
    Ok(Json(state.db.load_floorplan_payload()))
}

async fn lan_kots(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    require_lan_token(&headers, &state)?;
    Ok(Json(json!({ "kots": state.db.list_kots() })))
}

async fn lan_events(State(state): State<AppState>, headers: HeaderMap) -> Result<impl IntoResponse, (StatusCode, Json<BridgeError>)> {
    require_lan_token(&headers, &state)?;
    let rx = state.local_events.subscribe();
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        loop {
            match rx.recv().await {
                Ok(v) => return Some((Ok::<Event, Infallible>(Event::default().data(v.to_string())), rx)),
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    });
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(20)).text("ping")))
}

/// Detects the Master PC's best private LAN IPv4 address via UDP route lookup (no packets sent).
pub(crate) fn detect_lan_ip() -> String {
    std::net::UdpSocket::bind("0.0.0.0:0")
        .and_then(|sock| {
            sock.connect("8.8.8.8:80")?;
            sock.local_addr()
        })
        .map(|addr| addr.ip().to_string())
        .unwrap_or_else(|_| "127.0.0.1".into())
}

pub(crate) fn spawn_lan_hub(state: AppState, port: u16) {
    tokio::spawn(async move {
        let app = Router::new()
            .route("/lan/health", get(lan_health))
            .route("/lan/pair", post(lan_pair))
            .route("/lan/state", get(lan_state))
            .route("/lan/menu", get(lan_menu))
            .route("/lan/floorplan", get(lan_floorplan))
            .route("/lan/kots", get(lan_kots))
            .route("/lan/events", get(lan_events))
            .layer(middleware::from_fn(lan_cors_middleware))
            .with_state(state);

        let addr: SocketAddr = ([0, 0, 0, 0], port).into();
        match tokio::net::TcpListener::bind(addr).await {
            Ok(listener) => {
                tracing::info!("rasava LAN hub listening on http://{addr}");
                if let Err(e) = axum::serve(listener, app).await {
                    tracing::warn!("rasava LAN hub stopped: {e}");
                }
            }
            Err(e) => {
                tracing::warn!("could not bind LAN hub port {port}: {e}");
            }
        }
    });
}
