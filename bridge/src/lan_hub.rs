use axum::body::to_bytes;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Request, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use rand::Rng;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use std::time::Duration;

use crate::{json_err, AppState};

const LAN_MAX_BODY_BYTES: usize = 256 * 1024;
const PAIR_REQUEST_TTL_SECS: i64 = 120;
const PAIR_MAX_PENDING: usize = 10;
const PAIR_MAX_PER_IP: usize = 3;

#[derive(Clone)]
enum PairStatus {
    Pending,
    Approved(Value),
    Rejected,
}

#[derive(Clone)]
struct PendingPairEntry {
    id: String,
    device_name: String,
    app_version: Option<String>,
    protocol_version: Option<u32>,
    ip: String,
    match_code: String,
    poll_secret_hash: String,
    created_at: i64,
    expires_at: i64,
    status: PairStatus,
}

/// In-memory store for Tap-to-Approve LAN pairing requests (bounded, short TTL, single-use token delivery).
#[derive(Default)]
pub(crate) struct PendingLanRequests {
    inner: Mutex<HashMap<String, PendingPairEntry>>,
}

impl PendingLanRequests {
    fn prune(map: &mut HashMap<String, PendingPairEntry>, now_ts: i64) {
        map.retain(|_, e| e.expires_at > now_ts);
    }

    pub fn create(
        &self,
        device_name: &str,
        app_version: Option<String>,
        protocol_version: Option<u32>,
        ip: IpAddr,
        now_ts: i64,
    ) -> Result<Value, &'static str> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune(&mut guard, now_ts);

        let ip_str = ip.to_string();
        let active_for_ip = guard
            .values()
            .filter(|e| e.ip == ip_str && matches!(e.status, PairStatus::Pending))
            .count();
        if active_for_ip >= PAIR_MAX_PER_IP {
            return Err("Too many pending pairing requests from this device. Wait for approval or try again shortly.");
        }
        if guard.len() >= PAIR_MAX_PENDING {
            return Err("Too many pending link requests on the Host Terminal. Try again shortly.");
        }

        let trimmed = device_name.trim();
        let clean_name = if trimmed.is_empty() {
            "Node Terminal".to_string()
        } else {
            trimmed.chars().take(64).collect()
        };
        let id = crate::db::new_uuid();
        let poll_secret = format!("rps_{}", uuid::Uuid::now_v7().simple());
        let match_code = format!("{:04}", rand::thread_rng().gen_range(0..10_000));
        let expires_at = now_ts + PAIR_REQUEST_TTL_SECS;

        guard.insert(
            id.clone(),
            PendingPairEntry {
                id: id.clone(),
                device_name: clean_name.clone(),
                app_version,
                protocol_version,
                ip: ip_str,
                match_code: match_code.clone(),
                poll_secret_hash: crate::db::sha256_hex(&poll_secret),
                created_at: now_ts,
                expires_at,
                status: PairStatus::Pending,
            },
        );

        Ok(json!({
            "request_id": id,
            "poll_secret": poll_secret,
            "match_code": match_code,
            "device_name": clean_name,
            "expires_at": expires_at,
        }))
    }

    pub fn list_pending(&self, now_ts: i64) -> Vec<Value> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune(&mut guard, now_ts);
        let mut out: Vec<_> = guard
            .values()
            .filter(|e| matches!(e.status, PairStatus::Pending))
            .collect();
        out.sort_by_key(|e| e.created_at);
        out.into_iter()
            .map(|e| {
                json!({
                    "id": e.id,
                    "device_name": e.device_name,
                    "app_version": e.app_version,
                    "protocol_version": e.protocol_version,
                    "ip": e.ip,
                    "match_code": e.match_code,
                    "created_at": e.created_at,
                    "expires_at": e.expires_at,
                })
            })
            .collect()
    }

    pub fn take_pending_device_info(
        &self,
        id: &str,
        now_ts: i64,
    ) -> Option<(String, Option<String>, Option<u32>)> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune(&mut guard, now_ts);
        let entry = guard.get(id)?;
        if matches!(entry.status, PairStatus::Pending) {
            Some((
                entry.device_name.clone(),
                entry.app_version.clone(),
                entry.protocol_version,
            ))
        } else {
            None
        }
    }

    pub fn mark_approved(&self, id: &str, payload: Value, now_ts: i64) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune(&mut guard, now_ts);
        let Some(entry) = guard.get_mut(id) else {
            return false;
        };
        if !matches!(entry.status, PairStatus::Pending) {
            return false;
        }
        entry.status = PairStatus::Approved(payload);
        entry.expires_at = now_ts + 60;
        true
    }

    pub fn mark_rejected(&self, id: &str, now_ts: i64) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune(&mut guard, now_ts);
        let Some(entry) = guard.get_mut(id) else {
            return false;
        };
        if !matches!(entry.status, PairStatus::Pending) {
            return false;
        }
        entry.status = PairStatus::Rejected;
        entry.expires_at = now_ts + 60;
        true
    }

    pub fn poll(&self, id: &str, poll_secret: &str, now_ts: i64) -> Value {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune(&mut guard, now_ts);
        let secret_hash = crate::db::sha256_hex(poll_secret.trim());
        let Some(entry) = guard.get(id) else {
            return json!({ "status": "EXPIRED" });
        };
        if entry.poll_secret_hash != secret_hash {
            return json!({ "status": "EXPIRED" });
        }
        match entry.status {
            PairStatus::Pending => json!({
                "status": "PENDING",
                "match_code": entry.match_code,
                "expires_at": entry.expires_at,
            }),
            PairStatus::Rejected => {
                guard.remove(id);
                json!({ "status": "REJECTED" })
            }
            PairStatus::Approved(_) => {
                if let Some(removed) = guard.remove(id)
                    && let PairStatus::Approved(mut payload) = removed.status
                {
                    payload["status"] = json!("APPROVED");
                    return payload;
                }
                json!({ "status": "EXPIRED" })
            }
        }
    }
}

fn attach_lan_version_headers(resp: &mut Response) {
    let h = resp.headers_mut();
    h.insert(
        HeaderName::from_static(crate::protocol::PROTOCOL_HEADER),
        HeaderValue::from_str(&crate::protocol::PROTOCOL_VERSION.to_string())
            .unwrap_or_else(|_| HeaderValue::from_static("1")),
    );
    h.insert(
        HeaderName::from_static(crate::protocol::MIN_PROTOCOL_HEADER),
        HeaderValue::from_str(&crate::protocol::MIN_LAN_PROTOCOL_VERSION.to_string())
            .unwrap_or_else(|_| HeaderValue::from_static("1")),
    );
    if let Ok(hv) = HeaderValue::from_str(env!("CARGO_PKG_VERSION")) {
        h.insert(HeaderName::from_static(crate::protocol::APP_VERSION_HEADER), hv);
    }
    h.insert(
        HeaderName::from_static(crate::protocol::CLIENT_KIND_HEADER),
        HeaderValue::from_static("master"),
    );
}

fn lan_upgrade_required_response(msg: &str, client_proto: Option<u32>) -> Response {
    let mut resp = (
        StatusCode::UPGRADE_REQUIRED,
        Json(json!({
            "error": {
                "code": "PROTOCOL_UPGRADE_REQUIRED",
                "message": msg,
                "details": {
                    "target": "secondary",
                    "client_protocol_version": client_proto,
                    "protocol_version": crate::protocol::PROTOCOL_VERSION,
                    "min_protocol_version": crate::protocol::MIN_LAN_PROTOCOL_VERSION,
                    "master_app_version": env!("CARGO_PKG_VERSION"),
                }
            }
        })),
    )
        .into_response();
    attach_lan_version_headers(&mut resp);
    resp
}

/// Authenticates every LAN POS request using `X-Lan-Token` (or `Authorization: Bearer rlan_...`),
/// enforces `X-Rasava-Protocol`, tracks peer app versions, implements `lan_idempotency_v1`,
/// strips any spoofed `X-Bridge-Token`, and injects the server's internal bridge token.
async fn lan_device_auth_middleware(
    State(state): State<AppState>,
    mut req: Request,
    next: Next,
) -> Response {
    let req_method = req.method().clone();
    let req_path = req.uri().path().to_string();
    let headers = req.headers_mut();
    headers.remove("x-bridge-token");

    // 1. Block Master-only routes from Secondary terminals even if they know the path
    if matches!(
        req_path.as_str(),
        "/local/sync" | "/local/outbox" | "/local/outbox/flush" | "/local/backup" | "/local/unlink" | "/local/shutdown"
    ) {
        let mut resp = json_err(
            StatusCode::FORBIDDEN,
            "MASTER_ONLY_ROUTE",
            "This operation can only be run on the Host Terminal.",
        )
        .into_response();
        attach_lan_version_headers(&mut resp);
        return resp;
    }

    // 2. Enforce minimum LAN protocol version (wiring up `check_lan_protocol_compat`)
    let client_proto = headers
        .get(crate::protocol::PROTOCOL_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u32>().ok());
    if let Err(msg) = crate::protocol::check_lan_protocol_compat(client_proto) {
        return lan_upgrade_required_response(msg, client_proto);
    }
    let client_app_ver = headers
        .get(crate::protocol::APP_VERSION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().chars().take(40).collect::<String>())
        .filter(|s| !s.is_empty());
    let idem_key = headers
        .get(crate::protocol::IDEMPOTENCY_KEY_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().chars().take(128).collect::<String>())
        .filter(|s| !s.is_empty());

    let raw_token = headers
        .get("x-lan-token")
        .and_then(|v| v.to_str().ok())
        .or_else(|| {
            headers
                .get(header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
        })
        .unwrap_or("")
        .to_string();

    let now_ts = Utc::now().timestamp();
    let Some((client_id, _name)) = state.db.verify_lan_token_with_meta(
        &raw_token,
        client_app_ver.as_deref(),
        client_proto,
        now_ts,
    ) else {
        let mut resp = json_err(
            StatusCode::UNAUTHORIZED,
            "LAN_DEVICE_REVOKED",
            "This Node Terminal is not authorized or was disconnected by the Host Terminal.",
        )
        .into_response();
        attach_lan_version_headers(&mut resp);
        return resp;
    };

    // 3. Replay cached response for retried mutating LAN requests carrying `Idempotency-Key`
    let is_mutation = matches!(req_method, Method::POST | Method::PUT | Method::PATCH);
    if is_mutation && let Some(ref key) = idem_key
        && let Some((st_code, cached_body)) = state.db.lookup_lan_idempotency(&client_id, key)
    {
        let status = StatusCode::from_u16(st_code).unwrap_or(StatusCode::OK);
        let mut resp = (
            status,
            [(header::CONTENT_TYPE, "application/json"), (HeaderName::from_static("x-idempotent-replay"), "true")],
            cached_body,
        )
            .into_response();
        attach_lan_version_headers(&mut resp);
        return resp;
    }

    if let Ok(val) = HeaderValue::from_str(&state.bridge_token) {
        req.headers_mut().insert(HeaderName::from_static("x-bridge-token"), val);
    }

    let mut resp = next.run(req).await;

    // 4. Cache successful 2xx JSON mutation responses when `Idempotency-Key` is provided
    if is_mutation && let Some(key) = idem_key && resp.status().is_success() {
        let status = resp.status();
        let headers_copy = resp.headers().clone();
        if let Ok(bytes) = to_bytes(resp.into_body(), LAN_MAX_BODY_BYTES).await {
            if let Ok(text) = std::str::from_utf8(&bytes) {
                state.db.save_lan_idempotency(
                    &client_id,
                    &key,
                    req_method.as_str(),
                    &req_path,
                    status.as_u16(),
                    text,
                    now_ts,
                );
            }
            let mut rebuilt = Response::new(axum::body::Body::from(bytes));
            *rebuilt.status_mut() = status;
            *rebuilt.headers_mut() = headers_copy;
            attach_lan_version_headers(&mut rebuilt);
            return rebuilt;
        }
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    attach_lan_version_headers(&mut resp);
    resp
}

async fn lan_health(State(state): State<AppState>) -> Response {
    let outlet_name = state.db.load_outlet().ok().flatten().map(|o| o.trade_name);
    let outlet_code = state.db.load_outlet().ok().flatten().map(|o| o.outlet_code);
    let station_code = state.db.load_identity().ok().flatten().map(|i| i.device_code);
    let port = state.lan_port.load(Ordering::Relaxed);
    let event_seq = state.event_seq.load(Ordering::Relaxed);
    let mut resp = Json(json!({
        "status": "ok",
        "service": "rasava-lan-hub",
        "app_version": env!("CARGO_PKG_VERSION"),
        "protocol_version": crate::protocol::PROTOCOL_VERSION,
        "min_protocol_version": crate::protocol::MIN_LAN_PROTOCOL_VERSION,
        "schema_version": state.db.schema_version(),
        "capabilities": crate::protocol::TERMINAL_CAPABILITIES,
        "event_seq": event_seq,
        "outlet_code": outlet_code,
        "outlet_name": outlet_name,
        "station_code": station_code,
        "port": port,
    }))
    .into_response();
    attach_lan_version_headers(&mut resp);
    resp
}

/// Sanitized status payload for paired Secondary terminals (never exposes Master's `db.path`).
async fn lan_status(State(state): State<AppState>) -> Response {
    let mut status = crate::build_status_payload(&state);
    if let Some(db_obj) = status.get_mut("db").and_then(|v| v.as_object_mut()) {
        db_obj.remove("path");
    }
    let mut resp = Json(status).into_response();
    attach_lan_version_headers(&mut resp);
    resp
}

#[derive(Debug, Deserialize)]
struct LanPairRequestBody {
    device_name: String,
    #[serde(default)]
    app_version: Option<String>,
    #[serde(default)]
    protocol_version: Option<u32>,
}

async fn lan_pair_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Json(req): Json<LanPairRequestBody>,
) -> Response {
    let proto = req.protocol_version.or_else(|| {
        headers
            .get(crate::protocol::PROTOCOL_HEADER)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<u32>().ok())
    });
    if let Err(msg) = crate::protocol::check_lan_protocol_compat(proto) {
        return lan_upgrade_required_response(msg, proto);
    }
    let app_ver = req
        .app_version
        .or_else(|| {
            headers
                .get(crate::protocol::APP_VERSION_HEADER)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.trim().to_string())
        })
        .filter(|s| !s.is_empty());

    let now = Utc::now().timestamp();
    let mut out = match state
        .lan_pair_requests
        .create(&req.device_name, app_ver, proto, addr.ip(), now)
    {
        Ok(v) => v,
        Err(msg) => {
            let mut r = json_err(StatusCode::TOO_MANY_REQUESTS, "PAIR_RATE_LIMITED", msg).into_response();
            attach_lan_version_headers(&mut r);
            return r;
        }
    };
    out["master_app_version"] = json!(env!("CARGO_PKG_VERSION"));
    out["master_protocol_version"] = json!(crate::protocol::PROTOCOL_VERSION);
    out["min_protocol_version"] = json!(crate::protocol::MIN_LAN_PROTOCOL_VERSION);
    if let Some(outlet) = state.db.load_outlet().ok().flatten() {
        out["outlet_code"] = json!(outlet.outlet_code);
        out["outlet_name"] = json!(outlet.trade_name);
    }
    if let Some(ident) = state.db.load_identity().ok().flatten() {
        out["station_code"] = json!(ident.device_code);
    }
    state.emit_local("LAN_PAIR_REQUESTED");
    let mut resp = Json(out).into_response();
    attach_lan_version_headers(&mut resp);
    resp
}

#[derive(Debug, Deserialize)]
struct LanPairPollBody {
    request_id: String,
    poll_secret: String,
}

async fn lan_pair_poll(
    State(state): State<AppState>,
    Json(req): Json<LanPairPollBody>,
) -> Json<Value> {
    Json(state.lan_pair_requests.poll(&req.request_id, &req.poll_secret, Utc::now().timestamp()))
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

/// Builds the LAN Router: public discovery + Tap-to-Approve pairing routes,
/// plus the exact same shared POS routes mounted behind `X-Lan-Token` device auth.
pub(crate) fn build_lan_router(state: AppState) -> Router {
    let protected_pos = crate::shared_pos_routes()
        .route("/lan/status", get(lan_status))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            lan_device_auth_middleware,
        ));
    Router::new()
        .route("/lan/health", get(lan_health))
        .route("/lan/pair/request", post(lan_pair_request))
        .route("/lan/pair/poll", post(lan_pair_poll))
        .merge(protected_pos)
        .layer(DefaultBodyLimit::max(LAN_MAX_BODY_BYTES))
        .with_state(state)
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

    let app = build_lan_router(state.clone());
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
    fn push_pairing_request_approve_single_use_and_reject() {
        let store = PendingLanRequests::default();
        let ip = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20));
        let now = 1_800_000_000;

        let req = store.create("Counter 2", Some("0.1.0".into()), Some(crate::protocol::PROTOCOL_VERSION), ip, now).unwrap();
        let id = req["request_id"].as_str().unwrap();
        let secret = req["poll_secret"].as_str().unwrap();
        assert_eq!(req["match_code"].as_str().unwrap().len(), 4);
        assert_eq!(store.list_pending(now + 1).len(), 1);
        assert_eq!(store.poll(id, secret, now + 1)["status"], "PENDING");

        // Wrong poll secret never reveals status
        assert_eq!(store.poll(id, "wrong", now + 1)["status"], "EXPIRED");

        // Approve and deliver token once
        assert!(store.mark_approved(id, json!({ "lan_token": "rlan_secret", "device_name": "Counter 2" }), now + 2));
        let ok = store.poll(id, secret, now + 3);
        assert_eq!(ok["status"], "APPROVED");
        assert_eq!(ok["lan_token"], "rlan_secret");

        // Second poll cannot re-read token
        assert_eq!(store.poll(id, secret, now + 4)["status"], "EXPIRED");

        // Reject flow
        let req2 = store.create("Bar Tablet", Some("0.1.0".into()), Some(crate::protocol::PROTOCOL_VERSION), ip, now + 5).unwrap();
        let id2 = req2["request_id"].as_str().unwrap();
        let secret2 = req2["poll_secret"].as_str().unwrap();
        assert!(store.mark_rejected(id2, now + 6));
        assert_eq!(store.poll(id2, secret2, now + 7)["status"], "REJECTED");
        assert_eq!(store.poll(id2, secret2, now + 8)["status"], "EXPIRED");
    }
}
