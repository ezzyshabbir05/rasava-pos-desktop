use axum::extract::{ConnectInfo, Path, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

use crate::db::pos::{AddOrderItemInput, CreateOrderInput};
use crate::{json_err, AppState, BridgeError};

const PAIR_MAX_FAILS_PER_IP: u32 = 5;
const PAIR_IP_WINDOW: Duration = Duration::from_secs(60);
const PAIR_MAX_GLOBAL_CONSECUTIVE_FAILS: u32 = 10;

#[derive(Default)]
struct PairLimitInner {
    per_ip: HashMap<IpAddr, (u32, Instant)>,
    global_consecutive_fails: u32,
}

#[derive(Default)]
pub(crate) struct LanPairRateLimiter {
    inner: Mutex<PairLimitInner>,
}

impl LanPairRateLimiter {
    pub fn check_allowed(&self, ip: IpAddr, now: Instant) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return true;
        };
        guard.per_ip.retain(|_, (_, started)| now.duration_since(*started) < PAIR_IP_WINDOW);
        match guard.per_ip.get(&ip) {
            Some((count, started)) if now.duration_since(*started) < PAIR_IP_WINDOW => {
                *count < PAIR_MAX_FAILS_PER_IP
            }
            _ => true,
        }
    }

    /// Records a failed pairing attempt. Returns `true` when global lockout threshold is hit.
    pub fn record_failure(&self, ip: IpAddr, now: Instant) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        let entry = guard.per_ip.entry(ip).or_insert((0, now));
        if now.duration_since(entry.1) >= PAIR_IP_WINDOW {
            *entry = (1, now);
        } else {
            entry.0 += 1;
        }
        guard.global_consecutive_fails += 1;
        if guard.global_consecutive_fails >= PAIR_MAX_GLOBAL_CONSECUTIVE_FAILS {
            guard.global_consecutive_fails = 0;
            true
        } else {
            false
        }
    }

    pub fn record_success(&self, ip: IpAddr) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.per_ip.remove(&ip);
            guard.global_consecutive_fails = 0;
        }
    }
}

#[derive(Debug, Deserialize)]
struct LanPairReq {
    pairing_code: String,
    device_name: String,
    #[serde(default = "default_role")]
    role: String,
}

#[derive(Debug, Deserialize)]
struct LanCreateOrderReq {
    #[serde(default = "default_channel")]
    channel_code: String,
    table_id: Option<String>,
    #[serde(default)]
    guest_name: String,
    #[serde(default)]
    actor_name: String,
}

#[derive(Debug, Deserialize)]
struct LanAddItemReq {
    item_id: String,
    variation_id: Option<String>,
    open_price_minor: Option<i64>,
    #[serde(default = "default_qty_th")]
    qty_thousandths: i64,
    #[serde(default = "default_arr")]
    modifiers: Value,
    #[serde(default)]
    note: String,
}

#[derive(Debug, Deserialize)]
struct LanActorReq {
    #[serde(default)]
    actor_name: String,
}

#[derive(Debug, Deserialize)]
struct LanKotStatusReq {
    status: String,
}

fn default_role() -> String {
    "CAPTAIN".into()
}
fn default_channel() -> String {
    "DINE_IN".into()
}
fn default_qty_th() -> i64 {
    1000
}
fn default_arr() -> Value {
    json!([])
}

fn is_role_allowed(role: &str, allowed: &[&str]) -> bool {
    allowed.contains(&role)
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

fn require_lan_role(
    headers: &HeaderMap,
    state: &AppState,
    allowed: Option<&[&str]>,
) -> Result<String, (StatusCode, Json<BridgeError>)> {
    let raw = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
        .unwrap_or("");
    let Some(role) = (!raw.is_empty())
        .then(|| state.db.lan_client_role(raw, Utc::now().timestamp()))
        .flatten()
    else {
        return Err(json_err(
            StatusCode::UNAUTHORIZED,
            "INVALID_LAN_TOKEN",
            "Valid LAN client token required",
        ));
    };
    if let Some(list) = allowed
        && !is_role_allowed(&role, list)
    {
        return Err(json_err(
            StatusCode::FORBIDDEN,
            "LAN_ROLE_FORBIDDEN",
            format!("Role {role} is not permitted to perform this action."),
        ));
    }
    Ok(role)
}

fn bad_req(e: anyhow::Error) -> (StatusCode, Json<BridgeError>) {
    json_err(StatusCode::BAD_REQUEST, "LAN_POS_ERROR", e.to_string())
}

async fn lan_health(State(state): State<AppState>) -> Json<Value> {
    let outlet_name = state.db.load_outlet().ok().flatten().map(|o| o.trade_name);
    let station_code = state.db.load_identity().ok().flatten().map(|i| i.device_code);
    let port = state.lan_port.load(Ordering::Relaxed);
    Json(json!({
        "status": "ok",
        "service": "rasava-lan-hub",
        "outlet_name": outlet_name,
        "station_code": station_code,
        "port": port,
    }))
}

async fn lan_pair(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Json(req): Json<LanPairReq>,
) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    let ip = addr.ip();
    let now = Instant::now();
    if !state.lan_pair_limiter.check_allowed(ip, now) {
        return Err(json_err(
            StatusCode::TOO_MANY_REQUESTS,
            "LAN_PAIR_RATE_LIMITED",
            "Too many failed pairing attempts. Wait a minute and try again.",
        ));
    }

    match state
        .db
        .pair_lan_client(&req.pairing_code, &req.device_name, &req.role, Utc::now().timestamp())
    {
        Ok(mut out) => {
            if let Some(outlet) = state.db.load_outlet().ok().flatten() {
                out["outlet_code"] = json!(outlet.outlet_code);
                out["outlet_name"] = json!(outlet.trade_name);
            }
            if let Some(ident) = state.db.load_identity().ok().flatten() {
                out["station_code"] = json!(ident.device_code);
            }
            state.lan_pair_limiter.record_success(ip);
            state.emit_local("LAN_CLIENT_PAIRED");
            Ok(Json(out))
        }
        Err(e) => {
            let locked = state.lan_pair_limiter.record_failure(ip, now);
            if locked {
                state.db.clear_lan_pairing_code();
                tracing::warn!("LAN pairing code invalidated after too many consecutive failed attempts");
                return Err(json_err(
                    StatusCode::TOO_MANY_REQUESTS,
                    "LAN_CODE_LOCKED",
                    "Too many failed attempts. Generate a new pairing code on the Master Station.",
                ));
            }
            Err(json_err(StatusCode::BAD_REQUEST, "LAN_PAIR_FAILED", e.to_string()))
        }
    }
}

async fn lan_state(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    require_lan_role(&headers, &state, None)?;
    Ok(Json(state.db.pos_overview_state()))
}

async fn lan_menu(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    require_lan_role(&headers, &state, None)?;
    Ok(Json(state.db.load_menu_payload()))
}

async fn lan_floorplan(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    require_lan_role(&headers, &state, None)?;
    Ok(Json(state.db.load_floorplan_payload()))
}

async fn lan_kots(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    require_lan_role(&headers, &state, None)?;
    Ok(Json(json!({ "kots": state.db.list_kots() })))
}

async fn lan_create_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<LanCreateOrderReq>,
) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    require_lan_role(&headers, &state, Some(&["CAPTAIN", "SECONDARY_PC"]))?;
    let actor = if req.actor_name.trim().is_empty() { "Captain" } else { req.actor_name.trim() };
    let out = state
        .db
        .create_or_get_order(&CreateOrderInput {
            channel_code: &req.channel_code,
            table_id: req.table_id.as_deref(),
            customer_id: None,
            guest_name: &req.guest_name,
            guest_phone: "",
            delivery_address: "",
            hold: false,
            actor_name: actor,
            now_ts: Utc::now().timestamp(),
        })
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

async fn lan_get_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    require_lan_role(&headers, &state, Some(&["CAPTAIN", "SECONDARY_PC"]))?;
    Ok(Json(state.db.get_order_detail(&id).map_err(bad_req)?))
}

async fn lan_add_order_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<LanAddItemReq>,
) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    require_lan_role(&headers, &state, Some(&["CAPTAIN", "SECONDARY_PC"]))?;
    let out = state
        .db
        .add_order_item(&AddOrderItemInput {
            order_id: &id,
            item_id: &req.item_id,
            variation_id: req.variation_id.as_deref(),
            open_price_minor: req.open_price_minor,
            qty_thousandths: req.qty_thousandths,
            modifiers: &req.modifiers,
            note: &req.note,
            now_ts: Utc::now().timestamp(),
        })
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

async fn lan_fire_kot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<LanActorReq>,
) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    require_lan_role(&headers, &state, Some(&["CAPTAIN", "SECONDARY_PC"]))?;
    let actor = if req.actor_name.trim().is_empty() { "Captain" } else { req.actor_name.trim() };
    let out = state
        .db
        .fire_kot(&id, actor, Utc::now().timestamp())
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

async fn lan_update_kot_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<LanKotStatusReq>,
) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    require_lan_role(&headers, &state, Some(&["KDS", "SECONDARY_PC"]))?;
    let out = state
        .db
        .update_kot_status(&id, &req.status, Utc::now().timestamp())
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

async fn lan_events(State(state): State<AppState>, headers: HeaderMap) -> Result<impl IntoResponse, (StatusCode, Json<BridgeError>)> {
    require_lan_role(&headers, &state, None)?;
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

/// Binds the LAN Hub (falling back to an OS-assigned port if preferred port is occupied),
/// spawns the server task, updates `state.lan_port`, and starts mDNS advertising.
pub(crate) async fn start_lan_hub(state: AppState) {
    let mut guard = state.lan_hub_handle.lock().await;
    if guard.is_some() {
        return;
    }

    let preferred = state.lan_preferred_port;
    let preferred_addr: SocketAddr = ([0, 0, 0, 0], preferred).into();
    let listener = match tokio::net::TcpListener::bind(preferred_addr).await {
        Ok(l) => l,
        Err(e) => {
            tracing::warn!("preferred LAN hub port {preferred} unavailable ({e}); falling back to OS-assigned port");
            let fallback_addr: SocketAddr = ([0, 0, 0, 0], 0).into();
            match tokio::net::TcpListener::bind(fallback_addr).await {
                Ok(l) => l,
                Err(e2) => {
                    tracing::error!("could not bind LAN hub on fallback port: {e2}");
                    return;
                }
            }
        }
    };

    let bound_port = listener.local_addr().map(|a| a.port()).unwrap_or(preferred);
    state.lan_port.store(bound_port, Ordering::Relaxed);

    if let (Some(ident), Some(outlet)) = (state.db.load_identity().ok().flatten(), state.db.load_outlet().ok().flatten())
        && ident.device_status == "ACTIVE"
    {
        state
            .mdns
            .start_advertising(&outlet.outlet_code, &outlet.trade_name, &ident.device_code, bound_port);
    }

    let server_state = state.clone();
    let watchdog_mdns = state.mdns.clone();
    let handle = tokio::spawn(async move {
        let watchdog = tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(45));
            interval.tick().await;
            loop {
                interval.tick().await;
                watchdog_mdns.refresh_if_ip_changed();
            }
        });

        let app = Router::new()
            .route("/lan/health", get(lan_health))
            .route("/lan/pair", post(lan_pair))
            .route("/lan/state", get(lan_state))
            .route("/lan/menu", get(lan_menu))
            .route("/lan/floorplan", get(lan_floorplan))
            .route("/lan/kots", get(lan_kots))
            .route("/lan/orders", post(lan_create_order))
            .route("/lan/orders/{id}", get(lan_get_order))
            .route("/lan/orders/{id}/items", post(lan_add_order_item))
            .route("/lan/orders/{id}/fire-kot", post(lan_fire_kot))
            .route("/lan/kots/{id}/status", post(lan_update_kot_status))
            .route("/lan/events", get(lan_events))
            .layer(middleware::from_fn(lan_cors_middleware))
            .with_state(server_state);

        tracing::info!("rasava LAN hub listening on http://0.0.0.0:{bound_port}");
        if let Err(e) = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        {
            tracing::warn!("rasava LAN hub stopped: {e}");
        }
        watchdog.abort();
    });

    *guard = Some(handle);
}

pub(crate) async fn stop_lan_hub(state: &AppState) {
    state.mdns.stop_advertising();
    let mut guard = state.lan_hub_handle.lock().await;
    if let Some(handle) = guard.take() {
        handle.abort();
    }
    state.lan_port.store(0, Ordering::Relaxed);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    #[test]
    fn enforces_lan_client_role_boundaries() {
        assert!(is_role_allowed("CAPTAIN", &["CAPTAIN", "SECONDARY_PC"]));
        assert!(!is_role_allowed("KDS", &["CAPTAIN", "SECONDARY_PC"]));
        assert!(is_role_allowed("KDS", &["KDS", "SECONDARY_PC"]));
        assert!(!is_role_allowed("CAPTAIN", &["KDS", "SECONDARY_PC"]));
        assert!(is_role_allowed("SECONDARY_PC", &["KDS", "SECONDARY_PC"]));
    }

    #[test]
    fn rate_limits_per_ip_and_triggers_global_lockout() {
        let limiter = LanPairRateLimiter::default();
        let ip1 = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20));
        let ip2 = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 21));
        let now = Instant::now();

        for _ in 0..PAIR_MAX_FAILS_PER_IP {
            assert!(limiter.check_allowed(ip1, now));
            assert!(!limiter.record_failure(ip1, now));
        }
        assert!(!limiter.check_allowed(ip1, now));
        // Second IP can still attempt until global threshold is hit
        assert!(limiter.check_allowed(ip2, now));

        for i in 0..PAIR_MAX_FAILS_PER_IP {
            let locked = limiter.record_failure(ip2, now);
            assert_eq!(locked, i + 1 == PAIR_MAX_FAILS_PER_IP);
        }
    }

    #[test]
    fn clears_ip_limit_on_success() {
        let limiter = LanPairRateLimiter::default();
        let ip = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 30));
        let now = Instant::now();

        for _ in 0..PAIR_MAX_FAILS_PER_IP {
            limiter.record_failure(ip, now);
        }
        assert!(!limiter.check_allowed(ip, now));
        limiter.record_success(ip);
        assert!(limiter.check_allowed(ip, now));
    }
}
