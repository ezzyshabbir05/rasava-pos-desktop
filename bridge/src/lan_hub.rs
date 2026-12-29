use axum::extract::{ConnectInfo, DefaultBodyLimit, Request, State};
use axum::http::{header, HeaderName, HeaderValue, StatusCode};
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

use crate::{json_err, AppState, BridgeError};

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

    pub fn create(&self, device_name: &str, ip: IpAddr, now_ts: i64) -> Result<Value, &'static str> {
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
            return Err("Too many pending pairing requests on the Master Station. Try again shortly.");
        }

        let trimmed = device_name.trim();
        let clean_name = if trimmed.is_empty() {
            "Secondary Terminal".to_string()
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
                    "ip": e.ip,
                    "match_code": e.match_code,
                    "created_at": e.created_at,
                    "expires_at": e.expires_at,
                })
            })
            .collect()
    }

    pub fn take_pending_device_name(&self, id: &str, now_ts: i64) -> Option<String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        Self::prune(&mut guard, now_ts);
        let entry = guard.get(id)?;
        if matches!(entry.status, PairStatus::Pending) {
            Some(entry.device_name.clone())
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

/// Authenticates every LAN POS request using `X-Lan-Token` (or `Authorization: Bearer rlan_...`),
/// strips any spoofed `X-Bridge-Token`, and injects the server's internal bridge token so the
/// exact same POS handlers run identically on loopback and LAN without duplicating routes.
async fn lan_device_auth_middleware(
    State(state): State<AppState>,
    mut req: Request,
    next: Next,
) -> Response {
    let headers = req.headers_mut();
    headers.remove("x-bridge-token");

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

    if state.db.verify_lan_token(&raw_token, Utc::now().timestamp()).is_none() {
        let (st, Json(err)) = json_err(
            StatusCode::UNAUTHORIZED,
            "LAN_DEVICE_REVOKED",
            "This terminal is not authorized or was disconnected by the Master Station.",
        );
        return (st, Json(err)).into_response();
    }

    if let Ok(val) = HeaderValue::from_str(&state.bridge_token) {
        headers.insert(HeaderName::from_static("x-bridge-token"), val);
    }
    next.run(req).await
}

async fn lan_health(State(state): State<AppState>) -> Json<Value> {
    let outlet_name = state.db.load_outlet().ok().flatten().map(|o| o.trade_name);
    let outlet_code = state.db.load_outlet().ok().flatten().map(|o| o.outlet_code);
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
        "outlet_code": outlet_code,
        "outlet_name": outlet_name,
        "station_code": station_code,
        "port": port,
    }))
}

#[derive(Debug, Deserialize)]
struct LanPairRequestBody {
    device_name: String,
}

async fn lan_pair_request(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Json(req): Json<LanPairRequestBody>,
) -> Result<Json<Value>, (StatusCode, Json<BridgeError>)> {
    let now = Utc::now().timestamp();
    let mut out = state
        .lan_pair_requests
        .create(&req.device_name, addr.ip(), now)
        .map_err(|msg| json_err(StatusCode::TOO_MANY_REQUESTS, "PAIR_RATE_LIMITED", msg))?;
    if let Some(outlet) = state.db.load_outlet().ok().flatten() {
        out["outlet_code"] = json!(outlet.outlet_code);
        out["outlet_name"] = json!(outlet.trade_name);
    }
    if let Some(ident) = state.db.load_identity().ok().flatten() {
        out["station_code"] = json!(ident.device_code);
    }
    state.emit_local("LAN_PAIR_REQUESTED");
    Ok(Json(out))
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
    let protected_pos = crate::shared_pos_routes().layer(middleware::from_fn_with_state(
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

        let req = store.create("Counter 2", ip, now).unwrap();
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
        let req2 = store.create("Bar Tablet", ip, now + 5).unwrap();
        let id2 = req2["request_id"].as_str().unwrap();
        let secret2 = req2["poll_secret"].as_str().unwrap();
        assert!(store.mark_rejected(id2, now + 6));
        assert_eq!(store.poll(id2, secret2, now + 7)["status"], "REJECTED");
        assert_eq!(store.poll(id2, secret2, now + 8)["status"], "EXPIRED");
    }
}
