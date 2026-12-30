use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::db::ops::UpsertPrinterInput;
use crate::json_err;
use crate::lan_hub::detect_lan_ip;
use crate::pos::{require_any_perm, require_perm, require_staff_session};
use crate::{require_bridge_token, AppState, BridgeError};

type ApiRes = Result<Json<Value>, (StatusCode, Json<BridgeError>)>;

#[derive(Debug, Deserialize)]
pub(crate) struct OpenShiftReq {
    pub opening_cash_minor: i64,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CashEventReq {
    pub kind: String,
    pub amount_minor: i64,
    #[serde(default)]
    pub reason: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CloseShiftReq {
    pub counted_cash_minor: i64,
}

#[derive(Debug, Deserialize)]
pub(crate) struct DayEndReq {
    #[serde(default = "default_obj")]
    pub cash_denominations: Value,
    pub counted_cash_minor: i64,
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
    #[serde(default)]
    pub print_roles: Vec<String>,
    #[serde(default)]
    pub station_codes: Vec<String>,
    #[serde(default = "default_copies")]
    pub copies: i64,
    #[serde(default = "default_true")]
    pub is_active: bool,
}

fn default_copies() -> i64 {
    1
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
    crate::error::map_domain_err("OPERATION_FAILED", e)
}

pub(crate) async fn local_current_shift(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    let _actor = require_staff_session(&headers, &state, Utc::now().timestamp())?;
    Ok(Json(state.db.current_shift_x_report()))
}

pub(crate) async fn local_open_shift(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<OpenShiftReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_any_perm(&actor, &["pos.settle", "reports.view"])?;
    let out = state
        .db
        .open_shift(req.opening_cash_minor, &actor.display_label(), now_ts)
        .map_err(bad_req)?;
    state.emit_local("SHIFT_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_cash_event(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CashEventReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_any_perm(&actor, &["pos.settle", "reports.view"])?;
    let out = state
        .db
        .add_cash_event(&req.kind, req.amount_minor, &req.reason, &actor.display_label(), now_ts)
        .map_err(bad_req)?;
    state.emit_local("SHIFT_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_close_shift(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CloseShiftReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_any_perm(&actor, &["pos.settle", "reports.view"])?;
    let out = state
        .db
        .close_shift(req.counted_cash_minor, &actor.display_label(), now_ts)
        .map_err(bad_req)?;
    state.emit_local("SHIFT_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_list_day_end(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    let actor = require_staff_session(&headers, &state, Utc::now().timestamp())?;
    require_perm(&actor, "reports.view")?;
    Ok(Json(json!({ "reports": state.db.list_day_end_reports() })))
}

pub(crate) async fn local_create_day_end(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<DayEndReq>,
) -> ApiRes {
    let now = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now)?;
    require_perm(&actor, "reports.view")?;
    let out = state
        .db
        .generate_day_end_z_report(&req.cash_denominations, req.counted_cash_minor, &actor.display_label(), now)
        .map_err(bad_req)?;
    // Automatically queue formatted ESC/POS Z-Report slip to printers with Z_REPORT role.
    let outlet_name = state
        .db
        .load_outlet()
        .ok()
        .flatten()
        .map(|o| o.trade_name)
        .unwrap_or_else(|| "Rasava Outlet".into());
    let z_printers: Vec<String> = state
        .db
        .list_printers()
        .into_iter()
        .filter(|p| {
            p.get("is_active").and_then(|v| v.as_bool()).unwrap_or(false)
                && p.get("print_roles")
                    .and_then(|v| v.as_array())
                    .is_some_and(|arr| arr.iter().any(|r| r.as_str() == Some("Z_REPORT")))
        })
        .filter_map(|p| p.get("id").and_then(|v| v.as_str()).map(str::to_string))
        .collect();
    for pid in z_printers {
        if let Some(pr) = state.db.get_printer(&pid) {
            let (txt, raw) = crate::escpos::format_z_report_escpos(&out, &outlet_name, pr.paper_width_mm);
            let _ = state.db.enqueue_raw_print_job(
                "Z_REPORT",
                Some(&pid),
                out.get("id").and_then(|v| v.as_str()),
                &txt,
                &raw,
                now,
            );
        }
    }
    state.emit_local("SHIFT_UPDATED");
    state.emit_local("PRINT_QUEUE_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_list_printers(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    let _actor = require_staff_session(&headers, &state, Utc::now().timestamp())?;
    Ok(Json(json!({ "printers": state.db.list_printers() })))
}

pub(crate) async fn local_upsert_printer(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<PrinterReq>,
) -> ApiRes {
    let actor = require_staff_session(&headers, &state, Utc::now().timestamp())?;
    require_perm(&actor, "settings.manage")?;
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
            print_roles: &req.print_roles,
            station_codes: &req.station_codes,
            copies: req.copies,
            is_active: req.is_active,
        })
        .map_err(bad_req)?;
    Ok(Json(out))
}

pub(crate) async fn local_list_windows_printers(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let printers = tokio::task::spawn_blocking(crate::printer::list_windows_printers)
        .await
        .unwrap_or_default();
    Ok(Json(json!({ "printers": printers })))
}

pub(crate) async fn local_test_printer(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiRes {
    let actor = require_staff_session(&headers, &state, Utc::now().timestamp())?;
    require_perm(&actor, "settings.manage")?;
    let pr = state
        .db
        .get_printer(&id)
        .ok_or_else(|| bad_req(anyhow::anyhow!("Printer not found or inactive.")))?;
    let (txt, raw) = crate::escpos::format_test_slip(
        &pr.name,
        &pr.station_codes,
        pr.paper_width_mm,
        pr.opens_cash_drawer,
    );
    let out = state
        .db
        .enqueue_raw_print_job("TEST", Some(&pr.id), None, &txt, &raw, Utc::now().timestamp())
        .map_err(bad_req)?;
    state.emit_local("PRINT_QUEUE_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_delete_printer(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiRes {
    let actor = require_staff_session(&headers, &state, Utc::now().timestamp())?;
    require_perm(&actor, "settings.manage")?;
    state.db.delete_printer(&id);
    Ok(Json(json!({ "ok": true })))
}

pub(crate) async fn local_list_print_jobs(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    let _actor = require_staff_session(&headers, &state, Utc::now().timestamp())?;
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
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_any_perm(&actor, &["pos.order", "pos.bill", "settings.manage"])?;
    let out = state
        .db
        .enqueue_print_job(&req.job_type, req.printer_id.as_deref(), req.reference_id.as_deref(), &req.payload_text, now_ts)
        .map_err(bad_req)?;
    state.emit_local("PRINT_QUEUE_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_retry_print_jobs(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    let actor = require_staff_session(&headers, &state, Utc::now().timestamp())?;
    require_perm(&actor, "settings.manage")?;
    let retried = state.db.retry_all_failed_print_jobs();
    state.emit_local("PRINT_QUEUE_UPDATED");
    Ok(Json(json!({ "retried": retried })))
}

pub(crate) async fn local_dismiss_print_jobs(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    let actor = require_staff_session(&headers, &state, Utc::now().timestamp())?;
    require_perm(&actor, "settings.manage")?;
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
    let pending_requests = state.lan_pair_requests.list_pending(Utc::now().timestamp());
    Ok(Json(json!({
        "lan_active": lan_active,
        "lan_ip": ip,
        "lan_port": display_port,
        "pending_requests": pending_requests,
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

pub(crate) async fn local_lan_approve_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiRes {
    let now = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now)?;
    require_perm(&actor, "settings.manage")?;
    let Some((device_name, app_version, protocol_version)) =
        state.lan_pair_requests.take_pending_device_info(&id, now)
    else {
        return Err(json_err(
            StatusCode::NOT_FOUND,
            "PAIR_REQUEST_EXPIRED",
            "Pairing request was not found or has expired.",
        ));
    };
    let mut client = state
        .db
        .create_lan_client(&device_name, app_version.as_deref(), protocol_version, now)
        .map_err(bad_req)?;
    if let Some(outlet) = state.db.load_outlet().ok().flatten() {
        client["outlet_code"] = json!(outlet.outlet_code);
        client["outlet_name"] = json!(outlet.trade_name);
    }
    if let Some(ident) = state.db.load_identity().ok().flatten() {
        client["station_code"] = json!(ident.device_code);
    }
    state.lan_pair_requests.mark_approved(&id, client.clone(), now);
    state.emit_local("LAN_CLIENT_PAIRED");
    Ok(Json(json!({
        "ok": true,
        "client_id": client["client_id"],
        "device_name": client["device_name"],
    })))
}

pub(crate) async fn local_lan_reject_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiRes {
    let now = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now)?;
    require_perm(&actor, "settings.manage")?;
    state.lan_pair_requests.mark_rejected(&id, now);
    state.emit_local("LAN_PAIR_REQUESTED");
    Ok(Json(json!({ "ok": true })))
}

pub(crate) async fn local_lan_revoke_client(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiRes {
    let actor = require_staff_session(&headers, &state, Utc::now().timestamp())?;
    require_perm(&actor, "settings.manage")?;
    state.db.revoke_lan_client(&id);
    state.emit_local_extra("LAN_CLIENT_REVOKED", json!({ "client_id": id }));
    Ok(Json(json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
pub(crate) struct LocalWastageReq {
    pub inventory_item_id: String,
    #[serde(default)]
    pub unit_code: String,
    pub input_qty_th: i64,
    pub reason: String,
    #[serde(default)]
    pub notes: String,
}

pub(crate) async fn local_inventory_materials(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    let _actor = require_staff_session(&headers, &state, Utc::now().timestamp())?;
    let tracked = state.db.is_inventory_tracked();
    Ok(Json(json!({ "inventory_tracked": tracked, "items": state.db.list_all_items() })))
}

pub(crate) async fn local_inventory_low_stock(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    let _actor = require_staff_session(&headers, &state, Utc::now().timestamp())?;
    Ok(Json(json!({ "low_stock": state.db.list_low_stock_items() })))
}

pub(crate) async fn local_log_wastage(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<LocalWastageReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "inventory.manage")?;
    let out = state
        .db
        .log_local_wastage(
            &req.inventory_item_id,
            &req.unit_code,
            req.input_qty_th,
            &req.reason,
            &req.notes,
            &actor.display_label(),
            now_ts,
        )
        .map_err(bad_req)?;
    state.emit_local("INVENTORY_UPDATED");
    Ok(Json(out))
}
