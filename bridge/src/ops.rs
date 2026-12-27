use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::db::ops::UpsertPrinterInput;
use crate::lan_hub::detect_lan_ip;
use crate::{json_err, require_bridge_token, AppState, BridgeError};

type ApiRes = Result<Json<Value>, (StatusCode, Json<BridgeError>)>;

#[derive(Debug, Deserialize)]
pub(crate) struct OpenShiftReq {
    pub opening_cash_minor: i64,
    #[serde(default)]
    pub actor_name: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CashEventReq {
    pub kind: String,
    pub amount_minor: i64,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub actor_name: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CloseShiftReq {
    pub counted_cash_minor: i64,
    #[serde(default)]
    pub actor_name: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct DayEndReq {
    #[serde(default = "default_obj")]
    pub denomination_json: Value,
    pub counted_cash_minor: i64,
    #[serde(default)]
    pub actor_name: String,
}

fn default_obj() -> Value {
    json!({})
}

#[derive(Debug, Deserialize)]
pub(crate) struct PrinterReq {
    pub id: Option<String>,
    pub name: String,
    #[serde(default = "default_tcp")]
    pub connection_type: String,
    #[serde(default)]
    pub address: String,
    #[serde(default = "default_9100")]
    pub port: i64,
    #[serde(default = "default_80")]
    pub paper_width_mm: i64,
    pub fallback_printer_id: Option<String>,
    #[serde(default)]
    pub opens_cash_drawer: bool,
    #[serde(default = "default_true")]
    pub is_active: bool,
}

fn default_tcp() -> String {
    "TCP_9100".into()
}
fn default_9100() -> i64 {
    9100
}
fn default_80() -> i64 {
    80
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
pub(crate) struct EnqueuePrintReq {
    pub job_type: String,
    pub printer_id: Option<String>,
    pub reference_id: Option<String>,
    pub payload_text: String,
}

fn bad_req(e: anyhow::Error) -> (StatusCode, Json<BridgeError>) {
    json_err(StatusCode::BAD_REQUEST, "OPS_ERROR", e.to_string())
}

pub(crate) async fn local_current_shift(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(state.db.current_shift_x_report()))
}

pub(crate) async fn local_open_shift(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<OpenShiftReq>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .open_shift(req.opening_cash_minor, &req.actor_name, Utc::now().timestamp())
        .map_err(bad_req)?;
    state.emit_local("SHIFT_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_cash_event(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CashEventReq>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .add_cash_event(&req.kind, req.amount_minor, &req.reason, &req.actor_name, Utc::now().timestamp())
        .map_err(bad_req)?;
    state.emit_local("SHIFT_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_close_shift(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CloseShiftReq>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .close_shift(req.counted_cash_minor, &req.actor_name, Utc::now().timestamp())
        .map_err(bad_req)?;
    state.emit_local("SHIFT_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_list_day_end(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(json!({ "reports": state.db.list_day_end_reports() })))
}

pub(crate) async fn local_create_day_end(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<DayEndReq>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .generate_day_end_z_report(&req.denomination_json, req.counted_cash_minor, &req.actor_name, Utc::now().timestamp())
        .map_err(bad_req)?;
    state.emit_local("SHIFT_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_list_printers(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(json!({ "printers": state.db.list_printers() })))
}

pub(crate) async fn local_upsert_printer(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<PrinterReq>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .upsert_printer(&UpsertPrinterInput {
            id: req.id.as_deref(),
            name: &req.name,
            connection_type: &req.connection_type,
            address: &req.address,
            port: req.port,
            paper_width_mm: req.paper_width_mm,
            fallback_printer_id: req.fallback_printer_id.as_deref(),
            opens_cash_drawer: req.opens_cash_drawer,
            is_active: req.is_active,
        })
        .map_err(bad_req)?;
    Ok(Json(out))
}

pub(crate) async fn local_delete_printer(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    state.db.delete_printer(&id);
    Ok(Json(json!({ "ok": true })))
}

pub(crate) async fn local_list_print_jobs(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(json!({
        "failed_count": state.db.failed_print_jobs_count(),
        "jobs": state.db.list_print_jobs(50),
    })))
}

pub(crate) async fn local_enqueue_print_job(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<EnqueuePrintReq>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .enqueue_print_job(&req.job_type, req.printer_id.as_deref(), req.reference_id.as_deref(), &req.payload_text, Utc::now().timestamp())
        .map_err(bad_req)?;
    state.emit_local("PRINT_QUEUE_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_retry_print_jobs(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let retried = state.db.retry_all_failed_print_jobs();
    state.emit_local("PRINT_QUEUE_UPDATED");
    Ok(Json(json!({ "retried": retried })))
}

pub(crate) async fn local_dismiss_print_jobs(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let dismissed = state.db.dismiss_failed_print_jobs();
    state.emit_local("PRINT_QUEUE_UPDATED");
    Ok(Json(json!({ "dismissed": dismissed })))
}

pub(crate) async fn local_lan_status(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let ip = detect_lan_ip();
    let actual_port = state.lan_port.load(std::sync::atomic::Ordering::Relaxed);
    let lan_active = actual_port > 0;
    let display_port = if lan_active { actual_port } else { state.lan_preferred_port };
    let pairing = state.db.get_lan_pairing_code(Utc::now().timestamp());
    Ok(Json(json!({
        "lan_active": lan_active,
        "lan_ip": ip,
        "lan_port": display_port,
        "pairing": pairing,
        "mdns": state.mdns.status(),
        "clients": state.db.list_lan_clients(),
    })))
}

pub(crate) async fn local_lan_discover(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let mdns = state.mdns.clone();
    let masters = tokio::task::spawn_blocking(move || mdns.discover(1800))
        .await
        .unwrap_or_default();
    Ok(Json(json!({ "masters": masters })))
}

pub(crate) async fn local_lan_rotate_code(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let pairing = state.db.rotate_lan_pairing_code(Utc::now().timestamp()).map_err(bad_req)?;
    let ip = detect_lan_ip();
    let actual_port = state.lan_port.load(std::sync::atomic::Ordering::Relaxed);
    let lan_active = actual_port > 0;
    let display_port = if lan_active { actual_port } else { state.lan_preferred_port };
    Ok(Json(json!({
        "lan_active": lan_active,
        "lan_ip": ip,
        "lan_port": display_port,
        "pairing": pairing,
        "mdns": state.mdns.status(),
    })))
}

pub(crate) async fn local_lan_revoke_client(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    state.db.revoke_lan_client(&id);
    Ok(Json(json!({ "ok": true })))
}
