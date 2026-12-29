use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::db::pos::{
    AddOrderItemInput, CompItemInput, CreateOrderInput, OrderGuestInput, SeatTableInput,
    SettleInvoiceInput, TenderInput, UpsertBookingInput, UpsertCustomerInput, VoidItemInput,
};
use crate::db::EffectiveStaff;
use crate::error::json_err;
use crate::sync::flush_sync_outbox;
use crate::{require_bridge_token, AppState, BridgeError};

type ApiRes = Result<Json<Value>, (StatusCode, Json<BridgeError>)>;

pub(crate) fn require_staff_session(
    headers: &HeaderMap,
    state: &AppState,
    now_ts: i64,
) -> Result<EffectiveStaff, (StatusCode, Json<BridgeError>)> {
    require_bridge_token(headers, &state.bridge_token)?;
    let raw = headers
        .get("x-staff-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    state.db.authenticate_staff_token(raw, now_ts).ok_or_else(|| {
        json_err(
            StatusCode::UNAUTHORIZED,
            "STAFF_SESSION_REQUIRED",
            "Sign in with a staff account to continue.",
        )
    })
}

pub(crate) fn require_perm(actor: &EffectiveStaff, perm: &str) -> Result<(), (StatusCode, Json<BridgeError>)> {
    if actor.has_permission(perm) {
        return Ok(());
    }
    Err(json_err(
        StatusCode::FORBIDDEN,
        "PERMISSION_DENIED",
        format!("Your role does not have permission ({perm}) for this action."),
    ))
}

pub(crate) fn require_any_perm(
    actor: &EffectiveStaff,
    perms: &[&str],
) -> Result<(), (StatusCode, Json<BridgeError>)> {
    if actor.has_any_permission(perms) {
        return Ok(());
    }
    Err(json_err(
        StatusCode::FORBIDDEN,
        "PERMISSION_DENIED",
        format!("Your role does not have permission ({}) for this action.", perms.join(" or ")),
    ))
}

fn require_perm_or_approval(
    state: &AppState,
    actor: &EffectiveStaff,
    approval_token: Option<&str>,
    perm: &str,
    amount_minor: Option<i64>,
    bps: Option<i64>,
    now_ts: i64,
) -> Result<Option<String>, (StatusCode, Json<BridgeError>)> {
    let within_caps = actor.is_owner_role
        || (amount_minor.is_none_or(|a| a <= actor.max_void_minor)
            && bps.is_none_or(|b| b <= actor.max_discount_bps));
    if actor.has_permission(perm) && within_caps {
        return Ok(None);
    }
    if let Some(tok) = approval_token.filter(|s| !s.trim().is_empty()) {
        let consumed = state
            .db
            .consume_staff_approval(tok, perm, amount_minor, bps, now_ts)
            .ok_or_else(|| {
                json_err(
                    StatusCode::FORBIDDEN,
                    "INVALID_APPROVAL_TOKEN",
                    "Manager approval is invalid, expired, or below the required limit.",
                )
            })?;
        return Ok(Some(consumed.display_label()));
    }
    Err(json_err(
        StatusCode::FORBIDDEN,
        "APPROVAL_REQUIRED",
        format!("Manager approval is required for {perm}."),
    ))
}

#[derive(Debug, Deserialize)]
pub(crate) struct SeatTableReq {
    pub customer_id: Option<String>,
    #[serde(default)]
    pub guest_name: String,
    #[serde(default)]
    pub guest_phone: String,
    #[serde(default = "default_party")]
    pub party_size: i64,
    #[serde(default)]
    pub waiter_name: String,
    #[serde(default)]
    pub notes: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct MoveSessionReq {
    pub target_table_id: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CreateOrderReq {
    pub order_channel_code: String,
    pub table_id: Option<String>,
    pub customer_id: Option<String>,
    #[serde(default)]
    pub guest_name: String,
    #[serde(default)]
    pub guest_phone: String,
    #[serde(default)]
    pub delivery_address: String,
    #[serde(default)]
    pub hold: bool,
}

#[derive(Debug, Deserialize)]
pub(crate) struct AddItemReq {
    pub item_id: String,
    pub variation_id: Option<String>,
    pub open_price_minor: Option<i64>,
    #[serde(default = "default_qty_th")]
    pub quantity_thousandths: i64,
    #[serde(default = "default_arr")]
    pub modifiers: Value,
    #[serde(default)]
    pub note: String,
}

fn default_qty_th() -> i64 {
    1000
}
fn default_arr() -> Value {
    json!([])
}

#[derive(Debug, Deserialize)]
pub(crate) struct UpdateStagedReq {
    pub quantity_thousandths: i64,
    pub note: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub(crate) struct ActorReq {
    pub approval_token: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct VoidItemReq {
    pub cancel_qty_th: i64,
    pub reason: String,
    pub approval_token: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CompItemReq {
    pub is_complimentary: bool,
    #[serde(default)]
    pub reason: String,
    pub approval_token: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct DiscountReq {
    pub discount_minor: i64,
    pub approval_token: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct GuestReq {
    pub customer_id: Option<String>,
    #[serde(default)]
    pub guest_name: String,
    #[serde(default)]
    pub guest_phone: String,
    #[serde(default)]
    pub delivery_address: String,
    #[serde(default)]
    pub notes: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct HoldReq {
    pub hold: bool,
}

#[derive(Debug, Deserialize)]
pub(crate) struct MoveTableReq {
    pub target_table_id: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct SplitLineReq {
    pub order_item_id: String,
    pub quantity_thousandths: i64,
}

#[derive(Debug, Deserialize, Default)]
pub(crate) struct GenerateBillReq {
    pub split_items: Option<Vec<SplitLineReq>>,
    pub split_label: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct TenderDto {
    pub tender_type: String,
    pub amount_minor: i64,
    pub tendered_minor: Option<i64>,
    #[serde(default)]
    pub tip_minor: i64,
    pub psp_ref: Option<String>,
    pub customer_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct SettleInvoiceReq {
    pub customer_id: Option<String>,
    #[serde(default = "default_b2c")]
    pub supply_type: String,
    pub buyer_gstin: Option<String>,
    pub tenders: Vec<TenderDto>,
}

fn default_b2c() -> String {
    "B2C".into()
}

#[derive(Debug, Deserialize)]
pub(crate) struct ReprintReq {
    pub approval_token: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CancelInvoiceReq {
    pub reason: String,
    pub approval_token: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct MergeOrderReq {
    pub target_order_id: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct TransferItemLine {
    pub order_item_id: String,
    pub quantity_thousandths: i64,
}

#[derive(Debug, Deserialize)]
pub(crate) struct TransferItemsReq {
    pub target_order_id: Option<String>,
    pub target_table_id: Option<String>,
    pub items: Vec<TransferItemLine>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct RefundInvoiceReq {
    pub refund_amount_minor: i64,
    #[serde(default)]
    pub refund_items: Option<Vec<Value>>,
    #[serde(default = "default_cash")]
    pub tender_type: String,
    pub reason: String,
    pub approval_token: Option<String>,
}

fn default_cash() -> String {
    "CASH".into()
}

#[derive(Debug, Deserialize)]
pub(crate) struct PrintInvoiceReq {
    #[serde(default)]
    pub open_drawer: bool,
}

#[derive(Debug, Deserialize)]
pub(crate) struct StatusReq {
    pub status: String,
    pub table_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct UpsertCustomerReq {
    pub id: Option<String>,
    pub display_name: String,
    pub phone: String,
    pub email: Option<String>,
    pub gstin: Option<String>,
    #[serde(default)]
    pub credit_limit_minor: i64,
    #[serde(default)]
    pub is_credit_allowed: bool,
    #[serde(default)]
    pub is_blocked: bool,
    #[serde(default)]
    pub notes: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CustomerPaymentReq {
    pub amount_minor: i64,
    #[serde(default)]
    pub notes: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct UpsertBookingReq {
    pub id: Option<String>,
    pub guest_name: String,
    #[serde(default)]
    pub guest_phone: String,
    #[serde(default = "default_party")]
    pub party_size: i64,
    pub reserved_for: Option<i64>,
    pub quoted_wait_minutes: Option<i64>,
    pub table_id: Option<String>,
    pub status: Option<String>,
    #[serde(default)]
    pub notes: String,
}

fn default_party() -> i64 {
    2
}

fn bad_req(e: anyhow::Error) -> (StatusCode, Json<BridgeError>) {
    crate::error::map_domain_err("POS_ACTION_FAILED", e)
}

pub(crate) async fn local_pos_state(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(state.db.pos_overview_state()))
}

pub(crate) async fn local_seat_table(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(table_id): Path<String>,
    Json(req): Json<SeatTableReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "pos.order")?;
    let waiter = if req.waiter_name.trim().is_empty() {
        actor.name.clone()
    } else {
        req.waiter_name.trim().to_string()
    };
    let out = state
        .db
        .seat_table(&SeatTableInput {
            table_id: &table_id,
            customer_id: req.customer_id.as_deref(),
            guest_name: &req.guest_name,
            guest_phone: &req.guest_phone,
            party_size: req.party_size,
            waiter_name: &waiter,
            notes: &req.notes,
            now_ts,
        })
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_release_table(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(table_id): Path<String>,
) -> ApiRes {
    let actor = require_staff_session(&headers, &state, Utc::now().timestamp())?;
    require_perm(&actor, "pos.order")?;
    state.db.release_table(&table_id).map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(json!({ "ok": true })))
}

pub(crate) async fn local_move_table_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(table_id): Path<String>,
    Json(req): Json<MoveSessionReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "pos.order")?;
    state
        .db
        .move_table_session(&table_id, &req.target_table_id, now_ts)
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(json!({ "ok": true })))
}

pub(crate) async fn local_create_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateOrderReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "pos.order")?;
    let actor_label = actor.display_label();
    let out = state
        .db
        .create_or_get_order(&CreateOrderInput {
            order_channel_code: &req.order_channel_code,
            table_id: req.table_id.as_deref(),
            customer_id: req.customer_id.as_deref(),
            guest_name: &req.guest_name,
            guest_phone: &req.guest_phone,
            delivery_address: &req.delivery_address,
            hold: req.hold,
            actor_name: &actor_label,
            now_ts,
        })
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_get_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(state.db.get_order_detail(&id).map_err(bad_req)?))
}

pub(crate) async fn local_add_order_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<AddItemReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "pos.order")?;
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
            now_ts,
        })
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_update_staged_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((order_id, item_id)): Path<(String, String)>,
    Json(req): Json<UpdateStagedReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "pos.order")?;
    let out = state
        .db
        .update_staged_item(&order_id, &item_id, req.quantity_thousandths, req.note.as_deref(), now_ts)
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_fire_kot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(_req): Json<ActorReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "pos.order")?;
    let out = state.db.fire_kot(&id, &actor.display_label(), now_ts).map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_void_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((order_id, item_id)): Path<(String, String)>,
    Json(req): Json<VoidItemReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    if req.cancel_qty_th <= 0 {
        return Err(json_err(
            StatusCode::BAD_REQUEST,
            "INVALID_QUANTITY",
            "Void quantity must be greater than zero.",
        ));
    }
    if req.reason.trim().is_empty() {
        return Err(json_err(
            StatusCode::BAD_REQUEST,
            "REASON_REQUIRED",
            "Enter a reason before voiding this item.",
        ));
    }
    let void_amount_minor = state
        .db
        .order_item_void_amount_minor(&order_id, &item_id, req.cancel_qty_th)
        .ok_or_else(|| json_err(StatusCode::NOT_FOUND, "ITEM_NOT_FOUND", "Order item not found."))?;
    let approver = require_perm_or_approval(
        &state,
        &actor,
        req.approval_token.as_deref(),
        "pos.void_item",
        Some(void_amount_minor),
        None,
        now_ts,
    )?;
    let actor_label = actor.display_label();
    let out = state
        .db
        .void_fired_item(&VoidItemInput {
            order_id: &order_id,
            order_item_id: &item_id,
            cancel_qty_th: req.cancel_qty_th,
            reason: &req.reason,
            actor_name: &actor_label,
            approved_by_name: approver.as_deref(),
            now_ts,
        })
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_comp_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((order_id, item_id)): Path<(String, String)>,
    Json(req): Json<CompItemReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    let approver = require_perm_or_approval(
        &state,
        &actor,
        req.approval_token.as_deref(),
        "pos.comp",
        None,
        None,
        now_ts,
    )?;
    let actor_label = actor.display_label();
    let out = state
        .db
        .toggle_item_comp(&CompItemInput {
            order_id: &order_id,
            order_item_id: &item_id,
            is_complimentary: req.is_complimentary,
            reason: &req.reason,
            actor_name: &actor_label,
            approved_by_name: approver.as_deref(),
            now_ts,
        })
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_discount(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<DiscountReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    let subtotal = state.db.order_subtotal_minor(&id);
    if req.discount_minor < 0 || (subtotal > 0 && req.discount_minor > subtotal) || (subtotal == 0 && req.discount_minor > 0) {
        return Err(json_err(
            StatusCode::BAD_REQUEST,
            "INVALID_DISCOUNT",
            "Discount must be between ₹0 and the order subtotal.",
        ));
    }
    let approver = if req.discount_minor == 0 {
        require_any_perm(&actor, &["pos.discount", "pos.settle"])?;
        None
    } else {
        let requested_bps = ((req.discount_minor.saturating_mul(10_000)) / subtotal).min(10_000);
        require_perm_or_approval(
            &state,
            &actor,
            req.approval_token.as_deref(),
            "pos.discount",
            None,
            Some(requested_bps),
            now_ts,
        )?
    };
    let out = state
        .db
        .apply_order_discount(
            &id,
            req.discount_minor,
            &actor.display_label(),
            approver.as_deref(),
            now_ts,
        )
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_guest(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<GuestReq>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .update_order_guest(&OrderGuestInput {
            order_id: &id,
            customer_id: req.customer_id.as_deref(),
            guest_name: &req.guest_name,
            guest_phone: &req.guest_phone,
            delivery_address: &req.delivery_address,
            notes: &req.notes,
            now_ts: Utc::now().timestamp(),
        })
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_hold(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<HoldReq>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state.db.set_order_hold(&id, req.hold, Utc::now().timestamp()).map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_move_table(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<MoveTableReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "pos.order")?;
    let out = state
        .db
        .move_order_table(&id, &req.target_table_id, &actor.display_label(), now_ts)
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_reopen_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ActorReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    let _approver = require_perm_or_approval(
        &state,
        &actor,
        req.approval_token.as_deref(),
        "pos.reopen",
        None,
        None,
        now_ts,
    )?;
    let out = state.db.reopen_order(&id, &actor.display_label(), now_ts).map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_generate_bill(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<GenerateBillReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "pos.settle")?;
    let splits: Option<Vec<(String, i64)>> = req
        .split_items
        .map(|arr| arr.into_iter().map(|s| (s.order_item_id, s.quantity_thousandths)).collect());
    let out = state
        .db
        .generate_bill(&id, splits.as_deref(), req.split_label.as_deref(), &actor.display_label(), now_ts)
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_list_kots(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(json!({ "kitchen_order_tickets": state.db.list_kots() })))
}

pub(crate) async fn local_update_kot_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<StatusReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "kds.manage")?;
    let out = state.db.update_kot_status(&id, &req.status, now_ts).map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_list_invoices(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(json!({ "invoices": state.db.list_invoices() })))
}

pub(crate) async fn local_settle_invoice(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<SettleInvoiceReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "pos.settle")?;
    let tenders: Vec<TenderInput> = req
        .tenders
        .into_iter()
        .map(|t| TenderInput {
            tender_type: t.tender_type,
            amount_minor: t.amount_minor,
            tendered_minor: t.tendered_minor,
            tip_minor: t.tip_minor,
            psp_ref: t.psp_ref,
            customer_id: t.customer_id,
        })
        .collect();
    let actor_label = actor.display_label();
    let out = state
        .db
        .settle_invoice(&SettleInvoiceInput {
            invoice_id: &id,
            customer_id: req.customer_id.as_deref(),
            supply_type: &req.supply_type,
            buyer_gstin: req.buyer_gstin.as_deref(),
            tenders: &tenders,
            actor_name: &actor_label,
            now_ts,
        })
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_reprint_invoice(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ReprintReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    let already_printed = state
        .db
        .invoice_has_been_printed(&id)
        .ok_or_else(|| json_err(StatusCode::NOT_FOUND, "INVOICE_NOT_FOUND", "Invoice not found."))?;
    let approver = if !already_printed && actor.has_permission("pos.settle") {
        None
    } else {
        require_perm_or_approval(
            &state,
            &actor,
            req.approval_token.as_deref(),
            "pos.reprint",
            None,
            None,
            now_ts,
        )?
    };
    let out = state
        .db
        .increment_invoice_reprint(&id, &actor.display_label(), approver.as_deref(), now_ts)
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_cancel_invoice(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<CancelInvoiceReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    if req.reason.trim().len() < 2 {
        return Err(json_err(
            StatusCode::BAD_REQUEST,
            "REASON_REQUIRED",
            "Enter a reason before cancelling this invoice.",
        ));
    }
    let approver = require_perm_or_approval(
        &state,
        &actor,
        req.approval_token.as_deref(),
        "pos.cancel_bill",
        None,
        None,
        now_ts,
    )?;
    let out = state
        .db
        .cancel_invoice(&id, &req.reason, &actor.display_label(), approver.as_deref(), now_ts)
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_list_customers(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(json!({ "customers": state.db.list_customers() })))
}

pub(crate) async fn local_upsert_customer(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<UpsertCustomerReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "customers.manage")?;
    let out = state
        .db
        .upsert_customer(&UpsertCustomerInput {
            id: req.id.as_deref(),
            display_name: &req.display_name,
            phone: &req.phone,
            email: req.email.as_deref(),
            gstin: req.gstin.as_deref(),
            credit_limit_minor: req.credit_limit_minor,
            is_credit_allowed: req.is_credit_allowed,
            is_blocked: req.is_blocked,
            notes: &req.notes,
            now_ts,
        })
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_customer_ledger(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(json!({ "entries": state.db.get_customer_ledger(&id) })))
}

pub(crate) async fn local_customer_payment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<CustomerPaymentReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "customers.manage")?;
    let out = state
        .db
        .add_customer_payment(&id, req.amount_minor, &req.notes, &actor.display_label(), now_ts)
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_merge_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<MergeOrderReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "pos.order")?;
    let out = state
        .db
        .merge_orders(&id, &req.target_order_id, &actor.display_label(), now_ts)
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_transfer_order_items(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<TransferItemsReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "pos.order")?;
    let pairs: Vec<(String, i64)> = req
        .items
        .into_iter()
        .map(|l| (l.order_item_id, l.quantity_thousandths))
        .collect();
    let out = state
        .db
        .transfer_order_items(
            &id,
            req.target_order_id.as_deref(),
            req.target_table_id.as_deref(),
            &pairs,
            &actor.display_label(),
            now_ts,
        )
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_refund_invoice(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<RefundInvoiceReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    if req.refund_amount_minor <= 0 {
        return Err(json_err(
            StatusCode::BAD_REQUEST,
            "INVALID_AMOUNT",
            "Refund amount must be greater than zero.",
        ));
    }
    if req.reason.trim().len() < 2 {
        return Err(json_err(
            StatusCode::BAD_REQUEST,
            "REASON_REQUIRED",
            "Enter a reason before issuing a refund.",
        ));
    }
    let approver = require_perm_or_approval(
        &state,
        &actor,
        req.approval_token.as_deref(),
        "pos.refund",
        None,
        None,
        now_ts,
    )?;
    let out = state
        .db
        .issue_credit_note_refund(
            &id,
            req.refund_amount_minor,
            req.refund_items.as_deref(),
            &req.tender_type,
            &req.reason,
            &actor.display_label(),
            approver.as_deref(),
            now_ts,
        )
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_print_invoice_thermal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Option<Json<PrintInvoiceReq>>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_any_perm(&actor, &["pos.settle", "pos.reprint"])?;
    let open_drawer = body.map(|b| b.open_drawer).unwrap_or(false);
    let out = state
        .db
        .print_invoice_thermal(&id, open_drawer, now_ts)
        .map_err(bad_req)?;
    state.emit_local("PRINT_QUEUE_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_list_reservations(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(json!({ "reservations": state.db.list_reservations() })))
}

pub(crate) async fn local_upsert_reservation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<UpsertBookingReq>,
) -> ApiRes {
    let now = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now)?;
    require_perm(&actor, "reservations.manage")?;
    let out = state
        .db
        .upsert_reservation(&UpsertBookingInput {
            id: req.id.as_deref(),
            guest_name: &req.guest_name,
            guest_phone: &req.guest_phone,
            party_size: req.party_size,
            reserved_for_or_wait: req.reserved_for.unwrap_or(now + 1800),
            table_id: req.table_id.as_deref(),
            status: req.status.as_deref(),
            notes: &req.notes,
            now_ts: now,
        })
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_reservation_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<StatusReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "reservations.manage")?;
    let out = state
        .db
        .update_reservation_status(&id, &req.status, req.table_id.as_deref(), now_ts)
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_list_waitlist(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(json!({ "waitlist": state.db.list_waitlist() })))
}

pub(crate) async fn local_upsert_waitlist(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<UpsertBookingReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "reservations.manage")?;
    let out = state
        .db
        .upsert_waitlist(&UpsertBookingInput {
            id: req.id.as_deref(),
            guest_name: &req.guest_name,
            guest_phone: &req.guest_phone,
            party_size: req.party_size,
            reserved_for_or_wait: req.quoted_wait_minutes.unwrap_or(15),
            table_id: req.table_id.as_deref(),
            status: req.status.as_deref(),
            notes: &req.notes,
            now_ts,
        })
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_waitlist_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<StatusReq>,
) -> ApiRes {
    let now_ts = Utc::now().timestamp();
    let actor = require_staff_session(&headers, &state, now_ts)?;
    require_perm(&actor, "reservations.manage")?;
    let out = state
        .db
        .update_waitlist_status(&id, &req.status, req.table_id.as_deref(), now_ts)
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_outbox(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    Ok(Json(json!({
        "stats": state.db.outbox_stats(),
        "entries": state.db.list_outbox_entries(100),
    })))
}

pub(crate) async fn local_outbox_flush(State(state): State<AppState>, headers: HeaderMap) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    flush_sync_outbox(&state).await;
    Ok(Json(json!({
        "stats": state.db.outbox_stats(),
        "entries": state.db.list_outbox_entries(100),
    })))
}
