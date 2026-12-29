use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, Request, State};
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

use crate::db::pos::{AddOrderItemInput, CreateOrderInput, SeatTableInput};
use crate::{json_err, AppState, BridgeError};

const PAIR_MAX_FAILS_PER_IP: u32 = 5;
const PAIR_IP_WINDOW: Duration = Duration::from_secs(60);
const PAIR_MAX_GLOBAL_CONSECUTIVE_FAILS: u32 = 10;
const IDEMPOTENCY_TTL: Duration = Duration::from_secs(10 * 60);
const IDEMPOTENCY_MAX_ENTRIES: usize = 2000;
const LAN_MAX_BODY_BYTES: usize = 256 * 1024;
const LAN_SIG_MAX_SKEW_SECS: i64 = 120;

enum IdempotencyEntry {
    InFlight(Instant),
    Completed(Value, Instant),
}

pub(crate) enum ClaimOutcome {
    Execute,
    Cached(Value),
    InFlight,
}

/// Stripe-style bounded TTL cache with in-flight deduplication so double-taps or concurrent
/// retries over flaky shop Wi-Fi never execute the same order/KOT mutation twice.
#[derive(Default)]
pub(crate) struct LanIdempotencyCache {
    entries: Mutex<HashMap<(String, String), IdempotencyEntry>>,
}

impl LanIdempotencyCache {
    pub fn claim(&self, scope: &str, key: &str, now: Instant) -> ClaimOutcome {
        let Ok(mut guard) = self.entries.lock() else {
            return ClaimOutcome::Execute;
        };
        guard.retain(|_, e| match e {
            IdempotencyEntry::InFlight(ts) | IdempotencyEntry::Completed(_, ts) => {
                now.duration_since(*ts) < IDEMPOTENCY_TTL
            }
        });
        let map_key = (scope.to_string(), key.to_string());
        match guard.get(&map_key) {
            Some(IdempotencyEntry::Completed(v, _)) => ClaimOutcome::Cached(v.clone()),
            Some(IdempotencyEntry::InFlight(_)) => ClaimOutcome::InFlight,
            None => {
                if guard.len() >= IDEMPOTENCY_MAX_ENTRIES
                    && let Some(oldest_key) = guard
                        .iter()
                        .min_by_key(|(_, e)| match e {
                            IdempotencyEntry::InFlight(ts) | IdempotencyEntry::Completed(_, ts) => *ts,
                        })
                        .map(|(k, _)| k.clone())
                {
                    guard.remove(&oldest_key);
                }
                guard.insert(map_key, IdempotencyEntry::InFlight(now));
                ClaimOutcome::Execute
            }
        }
    }

    pub fn complete(&self, scope: &str, key: &str, value: Value, now: Instant) {
        if let Ok(mut guard) = self.entries.lock() {
            guard.insert(
                (scope.to_string(), key.to_string()),
                IdempotencyEntry::Completed(value, now),
            );
        }
    }

    pub fn release(&self, scope: &str, key: &str) {
        if let Ok(mut guard) = self.entries.lock() {
            let map_key = (scope.to_string(), key.to_string());
            if matches!(guard.get(&map_key), Some(IdempotencyEntry::InFlight(_))) {
                guard.remove(&map_key);
            }
        }
    }
}

/// Drops an `InFlight` idempotency slot automatically on early error return or panic.
struct IdempotencyGuard<'a> {
    cache: &'a LanIdempotencyCache,
    scope: String,
    key: Option<String>,
    completed: bool,
}

impl<'a> IdempotencyGuard<'a> {
    fn new(cache: &'a LanIdempotencyCache, scope: &str, key: Option<String>) -> Self {
        Self {
            cache,
            scope: scope.to_string(),
            key,
            completed: false,
        }
    }

    fn finish(mut self, value: &Value) {
        if let Some(ref k) = self.key {
            self.cache.complete(&self.scope, k, value.clone(), Instant::now());
        }
        self.completed = true;
    }
}

impl Drop for IdempotencyGuard<'_> {
    fn drop(&mut self) {
        if !self.completed
            && let Some(ref k) = self.key
        {
            self.cache.release(&self.scope, k);
        }
    }
}

fn verify_lan_signature(
    headers: &HeaderMap,
    raw_token: &str,
    method: &str,
    path: &str,
    now_ts: i64,
) -> Result<(), (StatusCode, Json<BridgeError>)> {
    let ts_hdr = headers.get("x-rasava-lan-ts").and_then(|v| v.to_str().ok());
    let sig_hdr = headers.get("x-rasava-lan-sig").and_then(|v| v.to_str().ok());
    // Enforce replay signing whenever headers are supplied (strictly backward-compatible for v1 rollouts).
    if ts_hdr.is_none() && sig_hdr.is_none() {
        return Ok(());
    }
    let (Some(ts_raw), Some(sig_got)) = (ts_hdr, sig_hdr) else {
        return Err(json_err(
            StatusCode::UNAUTHORIZED,
            "INVALID_LAN_SIGNATURE",
            "Incomplete terminal request signature.",
        ));
    };
    let Ok(ts) = ts_raw.trim().parse::<i64>() else {
        return Err(json_err(
            StatusCode::UNAUTHORIZED,
            "INVALID_LAN_SIGNATURE",
            "Invalid terminal signature timestamp.",
        ));
    };
    if (now_ts - ts).abs() > LAN_SIG_MAX_SKEW_SECS {
        return Err(json_err(
            StatusCode::UNAUTHORIZED,
            "LAN_SIGNATURE_EXPIRED",
            "Terminal clock is out of sync with the main terminal.",
        ));
    }
    let expected = crate::db::sha256_hex(&format!("{raw_token}.{ts}.{method}.{path}"));
    if expected != sig_got.trim().to_ascii_lowercase() {
        return Err(json_err(
            StatusCode::UNAUTHORIZED,
            "INVALID_LAN_SIGNATURE",
            "Terminal request signature did not match.",
        ));
    }
    Ok(())
}

fn idempotency_key_from(headers: &HeaderMap) -> Option<String> {
    headers
        .get(crate::protocol::IDEMPOTENCY_KEY_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .map(str::to_string)
}

fn client_proto_from(headers: &HeaderMap, body_val: Option<u32>) -> Option<u32> {
    body_val.or_else(|| {
        headers
            .get(crate::protocol::PROTOCOL_HEADER)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse().ok())
    })
}

fn check_lan_protocol(headers: &HeaderMap, body_val: Option<u32>) -> Result<(), (StatusCode, Json<BridgeError>)> {
    if let Err(msg) = crate::protocol::check_lan_protocol_compat(client_proto_from(headers, body_val)) {
        return Err(json_err(StatusCode::UPGRADE_REQUIRED, "PROTOCOL_UPGRADE_REQUIRED", msg));
    }
    Ok(())
}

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
    #[serde(default)]
    protocol_version: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct LanCreateOrderReq {
    #[serde(default = "default_channel")]
    order_channel_code: String,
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
    quantity_thousandths: i64,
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

fn is_allowed_lan_origin(origin: Option<&str>) -> bool {
    match origin {
        None => true,
        Some(o) => {
            o == "null"
                || o.starts_with("file://")
                || o.starts_with("http://localhost:")
                || o.starts_with("http://127.0.0.1:")
                || o == "http://localhost"
                || o == "http://127.0.0.1"
        }
    }
}

async fn lan_cors_middleware(req: Request, next: Next) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    if !is_allowed_lan_origin(origin.as_deref()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let allow_headers = "Authorization, Content-Type, Idempotency-Key, X-Rasava-Protocol, X-Rasava-App-Version, X-Rasava-Lan-Ts, X-Rasava-Lan-Sig";
    let echo_origin = origin
        .as_deref()
        .and_then(|o| HeaderValue::from_str(o).ok());
    if req.method() == Method::OPTIONS {
        let mut resp = StatusCode::NO_CONTENT.into_response();
        let h = resp.headers_mut();
        if let Some(ov) = echo_origin {
            h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, ov);
        }
        h.insert(header::VARY, HeaderValue::from_static("Origin"));
        h.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, POST, OPTIONS"));
        h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static(allow_headers));
        h.insert(
            header::HeaderName::from_static("access-control-allow-private-network"),
            HeaderValue::from_static("true"),
        );
        return resp;
    }
    let mut resp = next.run(req).await;
    if let Some(ov) = echo_origin {
        let h = resp.headers_mut();
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, ov);
        h.insert(header::VARY, HeaderValue::from_static("Origin"));
        h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static(allow_headers));
        h.insert(
            header::HeaderName::from_static("access-control-allow-private-network"),
            HeaderValue::from_static("true"),
        );
    }
    resp
}

fn require_lan_role(
    headers: &HeaderMap,
    state: &AppState,
    allowed: Option<&[&str]>,
) -> Result<(String, String), (StatusCode, Json<BridgeError>)> {
    require_lan_role_signed(headers, state, allowed, None, None)
}

fn require_lan_role_signed(
    headers: &HeaderMap,
    state: &AppState,
    allowed: Option<&[&str]>,
    method: Option<&str>,
    path: Option<&str>,
) -> Result<(String, String), (StatusCode, Json<BridgeError>)> {
    check_lan_protocol(headers, None)?;
    let raw = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
        .unwrap_or("");
    let now_ts = Utc::now().timestamp();
    let Some(role) = (!raw.is_empty())
        .then(|| state.db.lan_client_role(raw, now_ts))
        .flatten()
    else {
        return Err(json_err(
            StatusCode::UNAUTHORIZED,
            "INVALID_LAN_TOKEN",
            "This terminal is no longer authorized. Pair it again from the main terminal.",
        ));
    };
    if let (Some(m), Some(p)) = (method, path) {
        verify_lan_signature(headers, raw, m, p, now_ts)?;
    }
    if let Some(list) = allowed
        && !is_role_allowed(&role, list)
    {
        return Err(json_err(
            StatusCode::FORBIDDEN,
            "LAN_ROLE_FORBIDDEN",
            format!("Role {role} is not permitted to perform this action."),
        ));
    }
    let token_scope = crate::db::sha256_hex(raw);
    Ok((role, token_scope))
}

fn bad_req(e: anyhow::Error) -> (StatusCode, Json<BridgeError>) {
    crate::error::map_domain_err("POS_ACTION_FAILED", e)
}

async fn lan_health(State(state): State<AppState>) -> Json<Value> {
    let outlet_name = state.db.load_outlet().ok().flatten().map(|o| o.trade_name);
    let station_code = state.db.load_identity().ok().flatten().map(|i| i.device_code);
    let port = state.lan_port.load(Ordering::Relaxed);
    let event_seq = state.event_seq.load(Ordering::Relaxed);
    Json(json!({
        "status": "ok",
        "service": "rasava-lan-hub",
        "app_version": env!("CARGO_PKG_VERSION"),
        "protocol_version": crate::protocol::PROTOCOL_VERSION,
        "min_protocol_version": crate::protocol::MIN_LAN_PROTOCOL_VERSION,
        "capabilities": crate::protocol::TERMINAL_CAPABILITIES,
        "event_seq": event_seq,
        "outlet_name": outlet_name,
        "station_code": station_code,
        "port": port,
    }))
}

async fn lan_pair(
    State(state): State<AppState>,
    headers: HeaderMap,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Json(req): Json<LanPairReq>,
) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    check_lan_protocol(&headers, req.protocol_version)?;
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
            out["protocol_version"] = json!(crate::protocol::PROTOCOL_VERSION);
            out["min_protocol_version"] = json!(crate::protocol::MIN_LAN_PROTOCOL_VERSION);
            out["app_version"] = json!(env!("CARGO_PKG_VERSION"));
            out["capabilities"] = json!(crate::protocol::TERMINAL_CAPABILITIES);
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
            Err(crate::error::map_domain_err("LAN_PAIR_FAILED", e))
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

#[derive(Debug, Deserialize)]
struct LanSeatTableReq {
    #[serde(default)]
    guest_name: String,
    #[serde(default)]
    guest_phone: String,
    #[serde(default = "lan_default_party")]
    party_size: i64,
    #[serde(default)]
    waiter_name: String,
    #[serde(default)]
    notes: String,
}

fn lan_default_party() -> i64 {
    2
}

async fn lan_seat_table(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(table_id): Path<String>,
    Json(req): Json<LanSeatTableReq>,
) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    let path = format!("/lan/tables/{table_id}/seat");
    require_lan_role_signed(&headers, &state, Some(&["CAPTAIN", "SECONDARY_PC"]), Some("POST"), Some(&path))?;
    let out = state
        .db
        .seat_table(&SeatTableInput {
            table_id: &table_id,
            customer_id: None,
            guest_name: &req.guest_name,
            guest_phone: &req.guest_phone,
            party_size: req.party_size,
            waiter_name: &req.waiter_name,
            notes: &req.notes,
            now_ts: Utc::now().timestamp(),
        })
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

async fn lan_release_table(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(table_id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    let path = format!("/lan/tables/{table_id}/release");
    require_lan_role_signed(&headers, &state, Some(&["CAPTAIN", "SECONDARY_PC"]), Some("POST"), Some(&path))?;
    state.db.release_table(&table_id).map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(json!({ "ok": true })))
}

async fn lan_kots(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    require_lan_role(&headers, &state, None)?;
    Ok(Json(json!({ "kitchen_order_tickets": state.db.list_kots() })))
}

async fn lan_create_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<LanCreateOrderReq>,
) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    let (_, scope) = require_lan_role_signed(&headers, &state, Some(&["CAPTAIN", "SECONDARY_PC"]), Some("POST"), Some("/lan/orders"))?;
    let idem_key = idempotency_key_from(&headers);
    if let Some(ref k) = idem_key {
        match state.lan_idempotency.claim(&scope, k, Instant::now()) {
            ClaimOutcome::Cached(v) => return Ok(Json(v)),
            ClaimOutcome::InFlight => {
                return Err(json_err(StatusCode::CONFLICT, "REQUEST_IN_PROGRESS", "This action is already in progress. Please wait."));
            }
            ClaimOutcome::Execute => {}
        }
    }
    let guard = IdempotencyGuard::new(&state.lan_idempotency, &scope, idem_key);
    let actor = if req.actor_name.trim().is_empty() { "Captain" } else { req.actor_name.trim() };
    let out = state
        .db
        .create_or_get_order(&CreateOrderInput {
            order_channel_code: &req.order_channel_code,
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
    guard.finish(&out);
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

async fn lan_get_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    require_lan_role_signed(&headers, &state, Some(&["CAPTAIN", "SECONDARY_PC"]), Some("GET"), Some(&format!("/lan/orders/{id}")))?;
    Ok(Json(state.db.get_order_detail(&id).map_err(bad_req)?))
}

async fn lan_add_order_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<LanAddItemReq>,
) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    let path = format!("/lan/orders/{id}/items");
    let (_, scope) = require_lan_role_signed(&headers, &state, Some(&["CAPTAIN", "SECONDARY_PC"]), Some("POST"), Some(&path))?;
    let idem_key = idempotency_key_from(&headers);
    if let Some(ref k) = idem_key {
        match state.lan_idempotency.claim(&scope, k, Instant::now()) {
            ClaimOutcome::Cached(v) => return Ok(Json(v)),
            ClaimOutcome::InFlight => {
                return Err(json_err(StatusCode::CONFLICT, "REQUEST_IN_PROGRESS", "This action is already in progress. Please wait."));
            }
            ClaimOutcome::Execute => {}
        }
    }
    let guard = IdempotencyGuard::new(&state.lan_idempotency, &scope, idem_key);
    let out = state
        .db
        .add_order_item(&AddOrderItemInput {
            order_id: &id,
            item_id: &req.item_id,
            variation_id: req.variation_id.as_deref(),
            open_price_minor: req.open_price_minor,
            quantity_thousandths: req.quantity_thousandths,
            modifiers: &req.modifiers,
            note: &req.note,
            now_ts: Utc::now().timestamp(),
        })
        .map_err(bad_req)?;
    guard.finish(&out);
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

async fn lan_fire_kot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<LanActorReq>,
) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    let path = format!("/lan/orders/{id}/fire-kot");
    let (_, scope) = require_lan_role_signed(&headers, &state, Some(&["CAPTAIN", "SECONDARY_PC"]), Some("POST"), Some(&path))?;
    let idem_key = idempotency_key_from(&headers);
    if let Some(ref k) = idem_key {
        match state.lan_idempotency.claim(&scope, k, Instant::now()) {
            ClaimOutcome::Cached(v) => return Ok(Json(v)),
            ClaimOutcome::InFlight => {
                return Err(json_err(StatusCode::CONFLICT, "REQUEST_IN_PROGRESS", "This action is already in progress. Please wait."));
            }
            ClaimOutcome::Execute => {}
        }
    }
    let guard = IdempotencyGuard::new(&state.lan_idempotency, &scope, idem_key);
    let actor = if req.actor_name.trim().is_empty() { "Captain" } else { req.actor_name.trim() };
    let out = state
        .db
        .fire_kot(&id, actor, Utc::now().timestamp())
        .map_err(bad_req)?;
    guard.finish(&out);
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
    let initial_seq = state.event_seq.load(Ordering::Relaxed);
    let stream = futures_util::stream::unfold((rx, false), move |(mut rx, sent_hello)| async move {
        if !sent_hello {
            let hello = json!({
                "type": "CONNECTED",
                "seq": initial_seq,
                "protocol_version": crate::protocol::PROTOCOL_VERSION,
                "ts": Utc::now().timestamp(),
            });
            return Some((
                Ok::<Event, Infallible>(Event::default().id(initial_seq.to_string()).data(hello.to_string())),
                (rx, true),
            ));
        }
        loop {
            match rx.recv().await {
                Ok(v) => {
                    let seq = v.get("seq").and_then(|s| s.as_u64()).unwrap_or(0);
                    return Some((
                        Ok::<Event, Infallible>(Event::default().id(seq.to_string()).data(v.to_string())),
                        (rx, true),
                    ));
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    let resync = json!({ "type": "RESYNC", "ts": Utc::now().timestamp() });
                    return Some((
                        Ok::<Event, Infallible>(Event::default().data(resync.to_string())),
                        (rx, true),
                    ));
                }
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
            .route("/lan/tables/{id}/seat", post(lan_seat_table))
            .route("/lan/tables/{id}/release", post(lan_release_table))
            .route("/lan/kitchen_order_tickets", get(lan_kots))
            .route("/lan/orders", post(lan_create_order))
            .route("/lan/orders/{id}", get(lan_get_order))
            .route("/lan/orders/{id}/items", post(lan_add_order_item))
            .route("/lan/orders/{id}/fire-kot", post(lan_fire_kot))
            .route("/lan/kitchen_order_tickets/{id}/status", post(lan_update_kot_status))
            .route("/lan/events", get(lan_events))
            .layer(DefaultBodyLimit::max(LAN_MAX_BODY_BYTES))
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

    #[test]
    fn caches_idempotent_lan_mutations_by_scope_and_key() {
        let cache = LanIdempotencyCache::default();
        let now = Instant::now();
        let payload = json!({ "order_id": "ord-1", "items": [1] });

        assert!(matches!(cache.claim("client-a", "req-1", now), ClaimOutcome::Execute));
        // Concurrent double-tap with same key gets InFlight
        assert!(matches!(cache.claim("client-a", "req-1", now), ClaimOutcome::InFlight));
        // Different client scope cannot collide on the same key
        assert!(matches!(cache.claim("client-b", "req-1", now), ClaimOutcome::Execute));
        cache.release("client-b", "req-1");

        // Completing returns cached payload on retry
        cache.complete("client-a", "req-1", payload.clone(), now);
        assert!(matches!(cache.claim("client-a", "req-1", now), ClaimOutcome::Cached(v) if v == payload));
        // Expired entries are evicted cleanly
        assert!(matches!(
            cache.claim("client-a", "req-1", now + IDEMPOTENCY_TTL + Duration::from_secs(1)),
            ClaimOutcome::Execute
        ));
    }

    #[test]
    fn validates_lan_origin_and_replay_signatures() {
        assert!(is_allowed_lan_origin(None));
        assert!(is_allowed_lan_origin(Some("null")));
        assert!(is_allowed_lan_origin(Some("http://localhost:5173")));
        assert!(!is_allowed_lan_origin(Some("https://evil.example")));

        let mut h = HeaderMap::new();
        let now = 1_800_000_000;
        let sig = crate::db::sha256_hex(&format!("tok1.{now}.POST./lan/orders"));
        h.insert("x-rasava-lan-ts", HeaderValue::from_str(&now.to_string()).unwrap());
        h.insert("x-rasava-lan-sig", HeaderValue::from_str(&sig).unwrap());
        assert!(verify_lan_signature(&h, "tok1", "POST", "/lan/orders", now + 10).is_ok());
        assert!(verify_lan_signature(&h, "tok1", "POST", "/lan/orders", now + 300).is_err());
        assert!(verify_lan_signature(&h, "tok2", "POST", "/lan/orders", now + 10).is_err());
    }
}
