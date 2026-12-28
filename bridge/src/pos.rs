use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::db::pos::{
    AddOrderItemInput, CompItemInput, CreateOrderInput, OrderGuestInput, SettleInvoiceInput,
    TenderInput, UpsertBookingInput, UpsertCustomerInput, VoidItemInput,
};
use crate::sync::flush_sync_outbox;
use crate::{require_bridge_token, AppState, BridgeError};

type ApiRes = Result<Json<Value>, (StatusCode, Json<BridgeError>)>;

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
    #[serde(default)]
    pub actor_name: String,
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

#[derive(Debug, Deserialize)]
pub(crate) struct ActorReq {
    #[serde(default)]
    pub actor_name: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct VoidItemReq {
    pub cancel_qty_th: i64,
    pub reason: String,
    #[serde(default)]
    pub actor_name: String,
    pub approved_by_name: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CompItemReq {
    pub is_complimentary: bool,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub actor_name: String,
    pub approved_by_name: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct DiscountReq {
    pub discount_minor: i64,
    #[serde(default)]
    pub actor_name: String,
    pub approved_by_name: Option<String>,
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
    #[serde(default)]
    pub actor_name: String,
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
    #[serde(default)]
    pub actor_name: String,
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
    pub buyer_tax_id: Option<String>,
    pub tenders: Vec<TenderDto>,
    #[serde(default)]
    pub actor_name: String,
}

fn default_b2c() -> String {
    "B2C".into()
}

#[derive(Debug, Deserialize)]
pub(crate) struct ReprintReq {
    #[serde(default)]
    pub actor_name: String,
    pub approved_by_name: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CancelInvoiceReq {
    pub reason: String,
    #[serde(default)]
    pub actor_name: String,
    pub approved_by_name: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct MergeOrderReq {
    pub target_order_id: String,
    #[serde(default)]
    pub actor_name: String,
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
    #[serde(default)]
    pub actor_name: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct RefundInvoiceReq {
    pub refund_amount_minor: i64,
    #[serde(default)]
    pub refund_items: Option<Vec<Value>>,
    #[serde(default = "default_cash")]
    pub tender_type: String,
    pub reason: String,
    #[serde(default)]
    pub actor_name: String,
    pub approved_by_name: Option<String>,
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
    #[serde(default)]
    pub actor_name: String,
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

pub(crate) async fn local_create_order(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateOrderReq>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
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
            actor_name: &req.actor_name,
            now_ts: Utc::now().timestamp(),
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
    require_bridge_token(&headers, &state.bridge_token)?;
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
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_update_staged_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((order_id, item_id)): Path<(String, String)>,
    Json(req): Json<UpdateStagedReq>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .update_staged_item(&order_id, &item_id, req.quantity_thousandths, req.note.as_deref(), Utc::now().timestamp())
        .map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_fire_kot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ActorReq>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state.db.fire_kot(&id, &req.actor_name, Utc::now().timestamp()).map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_void_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((order_id, item_id)): Path<(String, String)>,
    Json(req): Json<VoidItemReq>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .void_fired_item(&VoidItemInput {
            order_id: &order_id,
            order_item_id: &item_id,
            cancel_qty_th: req.cancel_qty_th,
            reason: &req.reason,
            actor_name: &req.actor_name,
            approved_by_name: req.approved_by_name.as_deref(),
            now_ts: Utc::now().timestamp(),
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
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .toggle_item_comp(&CompItemInput {
            order_id: &order_id,
            order_item_id: &item_id,
            is_complimentary: req.is_complimentary,
            reason: &req.reason,
            actor_name: &req.actor_name,
            approved_by_name: req.approved_by_name.as_deref(),
            now_ts: Utc::now().timestamp(),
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
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .apply_order_discount(
            &id,
            req.discount_minor,
            &req.actor_name,
            req.approved_by_name.as_deref(),
            Utc::now().timestamp(),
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
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .move_order_table(&id, &req.target_table_id, &req.actor_name, Utc::now().timestamp())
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
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state.db.reopen_order(&id, &req.actor_name, Utc::now().timestamp()).map_err(bad_req)?;
    state.emit_local("POS_UPDATED");
    Ok(Json(out))
}

pub(crate) async fn local_generate_bill(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<GenerateBillReq>,
) -> ApiRes {
    require_bridge_token(&headers, &state.bridge_token)?;
    let splits: Option<Vec<(String, i64)>> = req
        .split_items
        .map(|arr| arr.into_iter().map(|s| (s.order_item_id, s.quantity_thousandths)).collect());
    let out = state
        .db
        .generate_bill(&id, splits.as_deref(), req.split_label.as_deref(), &req.actor_name, Utc::now().timestamp())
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
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state.db.update_kot_status(&id, &req.status, Utc::now().timestamp()).map_err(bad_req)?;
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
    require_bridge_token(&headers, &state.bridge_token)?;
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
    let out = state
        .db
        .settle_invoice(&SettleInvoiceInput {
            invoice_id: &id,
            customer_id: req.customer_id.as_deref(),
            supply_type: &req.supply_type,
            buyer_tax_id: req.buyer_tax_id.as_deref(),
            tenders: &tenders,
            actor_name: &req.actor_name,
            now_ts: Utc::now().timestamp(),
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
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .increment_invoice_reprint(&id, &req.actor_name, req.approved_by_name.as_deref(), Utc::now().timestamp())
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
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .cancel_invoice(&id, &req.reason, &req.actor_name, req.approved_by_name.as_deref(), Utc::now().timestamp())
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
    require_bridge_token(&headers, &state.bridge_token)?;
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
            now_ts: Utc::now().timestamp(),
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
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .add_customer_payment(&id, req.amount_minor, &req.notes, &req.actor_name, Utc::now().timestamp())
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
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .merge_orders(&id, &req.target_order_id, &req.actor_name, Utc::now().timestamp())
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
    require_bridge_token(&headers, &state.bridge_token)?;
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
            &req.actor_name,
            Utc::now().timestamp(),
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
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .issue_credit_note_refund(
            &id,
            req.refund_amount_minor,
            req.refund_items.as_deref(),
            &req.tender_type,
            &req.reason,
            &req.actor_name,
            req.approved_by_name.as_deref(),
            Utc::now().timestamp(),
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
    require_bridge_token(&headers, &state.bridge_token)?;
    let open_drawer = body.map(|b| b.open_drawer).unwrap_or(false);
    let out = state
        .db
        .print_invoice_thermal(&id, open_drawer, Utc::now().timestamp())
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
    require_bridge_token(&headers, &state.bridge_token)?;
    let now = Utc::now().timestamp();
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
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .update_reservation_status(&id, &req.status, req.table_id.as_deref(), Utc::now().timestamp())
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
    require_bridge_token(&headers, &state.bridge_token)?;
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
            now_ts: Utc::now().timestamp(),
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
    require_bridge_token(&headers, &state.bridge_token)?;
    let out = state
        .db
        .update_waitlist_status(&id, &req.status, req.table_id.as_deref(), Utc::now().timestamp())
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
