mod billing;
mod crm;
mod orders;
mod outbox;

use anyhow::{anyhow, Result};
use chrono::{Datelike, FixedOffset, Utc};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

use super::{enqueue_outbox_tx, new_uuid, LocalDb};

pub struct CreateOrderInput<'a> {
    pub channel_code: &'a str,
    pub table_id: Option<&'a str>,
    pub customer_id: Option<&'a str>,
    pub guest_name: &'a str,
    pub guest_phone: &'a str,
    pub delivery_address: &'a str,
    pub hold: bool,
    pub actor_name: &'a str,
    pub now_ts: i64,
}

pub struct AddOrderItemInput<'a> {
    pub order_id: &'a str,
    pub item_id: &'a str,
    pub variation_id: Option<&'a str>,
    pub open_price_minor: Option<i64>,
    pub qty_thousandths: i64,
    pub modifiers: &'a Value,
    pub note: &'a str,
    pub now_ts: i64,
}

pub struct VoidItemInput<'a> {
    pub order_id: &'a str,
    pub order_item_id: &'a str,
    pub cancel_qty_th: i64,
    pub reason: &'a str,
    pub actor_name: &'a str,
    pub approved_by_name: Option<&'a str>,
    pub now_ts: i64,
}

pub struct TenderInput {
    pub tender_type: String,
    pub amount_minor: i64,
    pub tendered_minor: Option<i64>,
    pub tip_minor: i64,
    pub psp_ref: Option<String>,
    pub customer_id: Option<String>,
}

pub struct AuditEventInput<'a> {
    pub action: &'a str,
    pub entity_type: &'a str,
    pub entity_id: Option<&'a str>,
    pub actor_name: &'a str,
    pub approved_by_name: Option<&'a str>,
    pub reason: &'a str,
    pub metadata: Value,
    pub now_ts: i64,
}

pub struct CompItemInput<'a> {
    pub order_id: &'a str,
    pub order_item_id: &'a str,
    pub is_complimentary: bool,
    pub reason: &'a str,
    pub actor_name: &'a str,
    pub approved_by_name: Option<&'a str>,
    pub now_ts: i64,
}

pub struct OrderGuestInput<'a> {
    pub order_id: &'a str,
    pub customer_id: Option<&'a str>,
    pub guest_name: &'a str,
    pub guest_phone: &'a str,
    pub delivery_address: &'a str,
    pub notes: &'a str,
    pub now_ts: i64,
}

pub struct SettleInvoiceInput<'a> {
    pub invoice_id: &'a str,
    pub customer_id: Option<&'a str>,
    pub supply_type: &'a str,
    pub buyer_tax_id: Option<&'a str>,
    pub tenders: &'a [TenderInput],
    pub actor_name: &'a str,
    pub now_ts: i64,
}

pub struct UpsertCustomerInput<'a> {
    pub id: Option<&'a str>,
    pub display_name: &'a str,
    pub phone: &'a str,
    pub email: Option<&'a str>,
    pub gstin: Option<&'a str>,
    pub credit_limit_minor: i64,
    pub is_credit_allowed: bool,
    pub is_blocked: bool,
    pub notes: &'a str,
    pub now_ts: i64,
}

pub struct UpsertBookingInput<'a> {
    pub id: Option<&'a str>,
    pub guest_name: &'a str,
    pub guest_phone: &'a str,
    pub party_size: i64,
    pub reserved_for_or_wait: i64,
    pub table_id: Option<&'a str>,
    pub status: Option<&'a str>,
    pub notes: &'a str,
    pub now_ts: i64,
}

pub(super) fn india_fy_code(unix_ts: i64) -> String {
    let ist = FixedOffset::east_opt(5 * 3600 + 1800).expect("valid IST offset");
    let dt = chrono::DateTime::from_timestamp(unix_ts, 0)
        .unwrap_or_else(Utc::now)
        .with_timezone(&ist);
    let y = dt.year();
    let start_y = if dt.month() >= 4 { y } else { y - 1 };
    format!("{:02}{:02}", start_y % 100, (start_y + 1) % 100)
}

pub(super) fn next_seq(conn: &Connection, key: &str) -> Result<i64> {
    conn.execute(
        "INSERT INTO local_seq_counters (key, last_seq) VALUES (?1, 1) ON CONFLICT(key) DO UPDATE SET last_seq = last_seq + 1",
        params![key],
    )?;
    Ok(conn.query_row("SELECT last_seq FROM local_seq_counters WHERE key = ?1", params![key], |r| r.get(0))?)
}

pub(super) fn record_pos_audit_tx(conn: &Connection, ev: AuditEventInput<'_>) -> Result<()> {
    let id = new_uuid();
    conn.execute(
        "INSERT INTO pos_audit_logs (id, action, entity_type, entity_id, actor_name, approved_by_name, reason, metadata_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![id, ev.action, ev.entity_type, ev.entity_id, ev.actor_name, ev.approved_by_name, ev.reason, ev.metadata.to_string(), ev.now_ts],
    )?;
    enqueue_outbox_tx(
        conn,
        "AUDIT_LOG",
        &json!({
            "id": id,
            "action": ev.action,
            "entity_type": ev.entity_type,
            "entity_id": ev.entity_id,
            "actor_name": ev.actor_name,
            "approved_by_name": ev.approved_by_name,
            "reason": ev.reason,
            "metadata_json": ev.metadata,
            "created_at": ev.now_ts,
        }),
        ev.now_ts,
    )?;
    Ok(())
}

pub(super) fn resolve_outlet_tax_config(conn: &Connection) -> (String, String, String, Vec<Value>) {
    let settings: Value = conn
        .query_row("SELECT payload_json FROM outlet_settings WHERE id = 1", [], |r| r.get::<_, String>(0))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null);
    let gst_type = settings.get("gst_registration_type").and_then(|v| v.as_str()).unwrap_or("UNREGISTERED").to_string();
    let pricing_mode = settings.get("tax_pricing_mode").and_then(|v| v.as_str()).unwrap_or("EXCLUSIVE").to_string();
    let round_mode = settings.get("round_off_mode").and_then(|v| v.as_str()).unwrap_or("NEAREST_1").to_string();
    let tax_groups: Vec<Value> = conn
        .query_row("SELECT payload_json FROM ref_bundles WHERE key = 'tax_groups'", [], |r| r.get::<_, String>(0))
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<Value>>(&s).ok())
        .unwrap_or_default();
    (gst_type, pricing_mode, round_mode, tax_groups)
}

pub(super) fn total_tax_bps(tax_groups: &[Value], tax_group_id: Option<&str>) -> (i64, Vec<(String, String, i64)>) {
    let Some(tid) = tax_group_id else {
        return (0, Vec::new());
    };
    let Some(tg) = tax_groups.iter().find(|g| g.get("id").and_then(|v| v.as_str()) == Some(tid)) else {
        return (0, Vec::new());
    };
    let mut total = 0i64;
    let mut comps = Vec::new();
    if let Some(arr) = tg.get("components_json").and_then(|v| v.as_array()) {
        for c in arr {
            let code = c.get("code").and_then(|v| v.as_str()).unwrap_or("TAX").to_string();
            let name = c.get("name").and_then(|v| v.as_str()).unwrap_or(&code).to_string();
            let bps = c.get("rate_bps").and_then(|v| v.as_i64()).unwrap_or(0);
            if bps > 0 {
                total += bps;
                comps.push((code, name, bps));
            }
        }
    }
    (total, comps)
}

pub(super) fn resolve_item_price(
    conn: &Connection,
    item_id: &str,
    variation_id: Option<&str>,
    default_price: i64,
    section_id: Option<&str>,
    channel_code: &str,
) -> i64 {
    if let Some(vid) = variation_id {
        if let Some(sec_id) = section_id
            && let Ok(p) = conn.query_row(
                "SELECT price_minor FROM item_price_overrides WHERE item_id = ?1 AND variation_id = ?2 AND section_id = ?3 LIMIT 1",
                params![item_id, vid, sec_id],
                |r| r.get::<_, i64>(0),
            )
        {
            return p;
        }
        if let Ok(p) = conn.query_row(
            "SELECT price_minor FROM item_price_overrides WHERE item_id = ?1 AND variation_id = ?2 AND upper(channel_code) = upper(?3) AND section_id IS NULL LIMIT 1",
            params![item_id, vid, channel_code],
            |r| r.get::<_, i64>(0),
        ) {
            return p;
        }
    }
    if let Some(sec_id) = section_id
        && let Ok(p) = conn.query_row(
            "SELECT price_minor FROM item_price_overrides WHERE item_id = ?1 AND variation_id IS NULL AND section_id = ?2 LIMIT 1",
            params![item_id, sec_id],
            |r| r.get::<_, i64>(0),
        )
    {
        return p;
    }
    if let Ok(p) = conn.query_row(
        "SELECT price_minor FROM item_price_overrides WHERE item_id = ?1 AND variation_id IS NULL AND upper(channel_code) = upper(?2) AND section_id IS NULL LIMIT 1",
        params![item_id, channel_code],
        |r| r.get::<_, i64>(0),
    ) {
        return p;
    }
    default_price
}

pub(super) fn calc_line_minor(unit_price_minor: i64, qty_th: i64, is_comp: bool) -> i64 {
    if is_comp || qty_th <= 0 {
        return 0;
    }
    (unit_price_minor * qty_th + 500) / 1000
}

pub(super) fn modifier_delta_sum(modifiers: &Value) -> i64 {
    let Some(arr) = modifiers.as_array() else {
        return 0;
    };
    arr.iter()
        .filter_map(|m| {
            let delta = m.get("price_delta_minor").and_then(|v| v.as_i64())?;
            let qty = m.get("qty").and_then(|v| v.as_i64()).unwrap_or(1).max(1);
            Some(delta * qty)
        })
        .sum()
}

/// Loads a complete `INVOICE_RECORD` JSON snapshot so Cloud upserts never clobber fields with defaults.
pub(super) fn load_invoice_snapshot_tx(conn: &Connection, invoice_id: &str) -> Result<Value> {
    conn.query_row(
        r#"
        SELECT id, order_id, invoice_number, invoice_type, split_group_id, split_label,
               subtotal_minor, discount_minor, charges_minor, tax_minor, round_off_minor,
               grand_total_minor, paid_minor, refunded_minor, tax_breakdown_json, lines_json,
               status, supply_type, buyer_tax_id, customer_id, reprint_count,
               original_printed_at, created_by_name, created_at
        FROM invoices WHERE id = ?1
        "#,
        params![invoice_id],
        |r| {
            let tb_raw: String = r.get(14)?;
            let ln_raw: String = r.get(15)?;
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "order_id": r.get::<_, String>(1)?,
                "invoice_number": r.get::<_, String>(2)?,
                "invoice_type": r.get::<_, String>(3)?,
                "split_group_id": r.get::<_, Option<String>>(4)?,
                "split_label": r.get::<_, Option<String>>(5)?,
                "subtotal_minor": r.get::<_, i64>(6)?,
                "discount_minor": r.get::<_, i64>(7)?,
                "charges_minor": r.get::<_, i64>(8)?,
                "tax_minor": r.get::<_, i64>(9)?,
                "round_off_minor": r.get::<_, i64>(10)?,
                "grand_total_minor": r.get::<_, i64>(11)?,
                "paid_minor": r.get::<_, i64>(12)?,
                "refunded_minor": r.get::<_, i64>(13)?,
                "tax_breakdown_json": serde_json::from_str::<Value>(&tb_raw).unwrap_or_else(|_| json!([])),
                "lines_json": serde_json::from_str::<Value>(&ln_raw).unwrap_or_else(|_| json!([])),
                "status": r.get::<_, String>(16)?,
                "supply_type": r.get::<_, String>(17)?,
                "buyer_tax_id": r.get::<_, Option<String>>(18)?,
                "customer_id": r.get::<_, Option<String>>(19)?,
                "reprint_count": r.get::<_, i64>(20)?,
                "original_printed_at": r.get::<_, Option<i64>>(21)?,
                "created_by_name": r.get::<_, String>(22)?,
                "created_at": r.get::<_, i64>(23)?,
            }))
        },
    )
    .map_err(|_| anyhow!("Invoice not found"))
}

/// Loads a complete `KOT_RECORD` JSON snapshot so Cloud upserts preserve `items_json` & metadata.
pub(super) fn load_kot_snapshot_tx(conn: &Connection, kot_id: &str) -> Result<Value> {
    conn.query_row(
        "SELECT id, order_id, kot_number, kot_type, kds_status, reprint_count, items_json, created_by_name, created_at FROM kots WHERE id = ?1",
        params![kot_id],
        |r| {
            let raw: String = r.get(6)?;
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "order_id": r.get::<_, String>(1)?,
                "kot_number": r.get::<_, String>(2)?,
                "kot_type": r.get::<_, String>(3)?,
                "kds_status": r.get::<_, String>(4)?,
                "reprint_count": r.get::<_, i64>(5)?,
                "items_json": serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!([])),
                "created_by_name": r.get::<_, String>(7)?,
                "created_at": r.get::<_, i64>(8)?,
            }))
        },
    )
    .map_err(|_| anyhow!("KOT not found"))
}

/// Loads a complete `CUSTOMER_UPSERT` JSON snapshot so Cloud balances stay exact.
pub(super) fn load_customer_snapshot_tx(conn: &Connection, customer_id: &str) -> Result<Value> {
    conn.query_row(
        "SELECT id, display_name, phone, email, gstin, credit_limit_minor, credit_balance_minor, is_credit_allowed, is_blocked, notes, updated_at FROM customers WHERE id = ?1",
        params![customer_id],
        |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "display_name": r.get::<_, String>(1)?,
                "phone": r.get::<_, String>(2)?,
                "email": r.get::<_, Option<String>>(3)?,
                "gstin": r.get::<_, Option<String>>(4)?,
                "credit_limit_minor": r.get::<_, i64>(5)?,
                "credit_balance_minor": r.get::<_, i64>(6)?,
                "is_credit_allowed": r.get::<_, i64>(7)? != 0,
                "is_blocked": r.get::<_, i64>(8)? != 0,
                "notes": r.get::<_, String>(9)?,
                "updated_at": r.get::<_, i64>(10)?,
            }))
        },
    )
    .map_err(|_| anyhow!("Customer not found"))
}

pub(super) fn load_order_detail_tx(conn: &Connection, order_id: &str) -> Result<Value> {
    let order = conn
        .query_row(
            "SELECT id, order_number, channel_code, table_id, table_code, customer_id, guest_name, guest_phone, delivery_address, status, merged_into_order_id, discount_minor, charges_minor, notes, created_by_name, created_at, updated_at FROM orders WHERE id = ?1",
            params![order_id],
            |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "order_number": r.get::<_, String>(1)?,
                    "channel_code": r.get::<_, String>(2)?,
                    "table_id": r.get::<_, Option<String>>(3)?,
                    "table_code": r.get::<_, Option<String>>(4)?,
                    "customer_id": r.get::<_, Option<String>>(5)?,
                    "guest_name": r.get::<_, String>(6)?,
                    "guest_phone": r.get::<_, String>(7)?,
                    "delivery_address": r.get::<_, String>(8)?,
                    "status": r.get::<_, String>(9)?,
                    "merged_into_order_id": r.get::<_, Option<String>>(10)?,
                    "discount_minor": r.get::<_, i64>(11)?,
                    "charges_minor": r.get::<_, i64>(12)?,
                    "notes": r.get::<_, String>(13)?,
                    "created_by_name": r.get::<_, String>(14)?,
                    "created_at": r.get::<_, i64>(15)?,
                    "updated_at": r.get::<_, i64>(16)?,
                }))
            },
        )
        .map_err(|_| anyhow!("Order not found"))?;

    let mut items_stmt = conn.prepare(
        "SELECT id, item_id, variation_id, variation_name, item_name, category_name, dietary_type, kitchen_station, unit_price_minor, packing_charge_minor, container_charge_mode, qty_thousandths, invoiced_qty_th, tax_group_id, tax_rate_bps, tax_inclusive_override, is_discountable, modifiers_json, note, is_complimentary, kot_status, void_reason, approved_by_name FROM order_items WHERE order_id = ?1 ORDER BY created_at ASC",
    )?;
    let items: Vec<Value> = items_stmt
        .query_map(params![order_id], |r| {
            let mods_raw: String = r.get(17)?;
            let tax_inc: Option<i64> = r.get(15)?;
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "item_id": r.get::<_, Option<String>>(1)?,
                "variation_id": r.get::<_, Option<String>>(2)?,
                "variation_name": r.get::<_, Option<String>>(3)?,
                "item_name": r.get::<_, String>(4)?,
                "category_name": r.get::<_, String>(5)?,
                "dietary_type": r.get::<_, String>(6)?,
                "kitchen_station": r.get::<_, String>(7)?,
                "unit_price_minor": r.get::<_, i64>(8)?,
                "packing_charge_minor": r.get::<_, i64>(9)?,
                "container_charge_mode": r.get::<_, String>(10)?,
                "qty_thousandths": r.get::<_, i64>(11)?,
                "invoiced_qty_th": r.get::<_, i64>(12)?,
                "tax_group_id": r.get::<_, Option<String>>(13)?,
                "tax_rate_bps": r.get::<_, i64>(14)?,
                "tax_inclusive_override": tax_inc.map(|v| v != 0),
                "is_discountable": r.get::<_, i64>(16)? != 0,
                "modifiers_json": serde_json::from_str::<Value>(&mods_raw).unwrap_or_else(|_| json!([])),
                "note": r.get::<_, String>(18)?,
                "is_complimentary": r.get::<_, i64>(19)? != 0,
                "kot_status": r.get::<_, String>(20)?,
                "void_reason": r.get::<_, Option<String>>(21)?,
                "approved_by_name": r.get::<_, Option<String>>(22)?,
            }))
        })?
        .filter_map(|r| r.ok())
        .collect();
    drop(items_stmt);

    let mut kot_stmt = conn.prepare(
        "SELECT id, kot_number, kot_type, kds_status, reprint_count, items_json, created_by_name, created_at FROM kots WHERE order_id = ?1 ORDER BY created_at DESC",
    )?;
    let kots: Vec<Value> = kot_stmt
        .query_map(params![order_id], |r| {
            let raw: String = r.get(5)?;
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "order_id": order_id,
                "kot_number": r.get::<_, String>(1)?,
                "kot_type": r.get::<_, String>(2)?,
                "kds_status": r.get::<_, String>(3)?,
                "reprint_count": r.get::<_, i64>(4)?,
                "items_json": serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!([])),
                "created_by_name": r.get::<_, String>(6)?,
                "created_at": r.get::<_, i64>(7)?,
            }))
        })?
        .filter_map(|r| r.ok())
        .collect();
    drop(kot_stmt);

    let mut inv_stmt = conn.prepare(
        "SELECT id, invoice_number, invoice_type, split_group_id, split_label, subtotal_minor, discount_minor, charges_minor, tax_minor, round_off_minor, grand_total_minor, paid_minor, refunded_minor, tax_breakdown_json, lines_json, status, supply_type, buyer_tax_id, customer_id, reprint_count, original_printed_at, created_by_name, created_at FROM invoices WHERE order_id = ?1 ORDER BY created_at DESC",
    )?;
    let invoices: Vec<Value> = inv_stmt
        .query_map(params![order_id], |r| {
            let tb_raw: String = r.get(13)?;
            let ln_raw: String = r.get(14)?;
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "order_id": order_id,
                "invoice_number": r.get::<_, String>(1)?,
                "invoice_type": r.get::<_, String>(2)?,
                "split_group_id": r.get::<_, Option<String>>(3)?,
                "split_label": r.get::<_, Option<String>>(4)?,
                "subtotal_minor": r.get::<_, i64>(5)?,
                "discount_minor": r.get::<_, i64>(6)?,
                "charges_minor": r.get::<_, i64>(7)?,
                "tax_minor": r.get::<_, i64>(8)?,
                "round_off_minor": r.get::<_, i64>(9)?,
                "grand_total_minor": r.get::<_, i64>(10)?,
                "paid_minor": r.get::<_, i64>(11)?,
                "refunded_minor": r.get::<_, i64>(12)?,
                "tax_breakdown_json": serde_json::from_str::<Value>(&tb_raw).unwrap_or_else(|_| json!([])),
                "lines_json": serde_json::from_str::<Value>(&ln_raw).unwrap_or_else(|_| json!([])),
                "status": r.get::<_, String>(15)?,
                "supply_type": r.get::<_, String>(16)?,
                "buyer_tax_id": r.get::<_, Option<String>>(17)?,
                "customer_id": r.get::<_, Option<String>>(18)?,
                "reprint_count": r.get::<_, i64>(19)?,
                "original_printed_at": r.get::<_, Option<i64>>(20)?,
                "created_by_name": r.get::<_, String>(21)?,
                "created_at": r.get::<_, i64>(22)?,
            }))
        })?
        .filter_map(|r| r.ok())
        .collect();
    drop(inv_stmt);

    let mut out = order;
    out["items"] = Value::Array(items);
    out["kots"] = Value::Array(kots);
    out["invoices"] = Value::Array(invoices);
    Ok(out)
}

pub(super) fn snapshot_order_to_outbox(conn: &Connection, order_id: &str, now_ts: i64) -> Result<()> {
    let snap = load_order_detail_tx(conn, order_id)?;
    enqueue_outbox_tx(conn, "ORDER_SNAPSHOT", &snap, now_ts)
}

impl LocalDb {
    pub fn pos_overview_state(&self) -> Value {
        let conn = self.conn();
        let mut order_stmt = match conn.prepare(
            r#"
            SELECT o.id, o.order_number, o.channel_code, o.table_id, o.table_code, o.customer_id,
                   o.guest_name, o.guest_phone, o.status, o.discount_minor, o.created_at, o.updated_at,
                   COALESCE((SELECT SUM(CASE WHEN oi.is_complimentary = 0 AND oi.kot_status != 'VOID'
                               THEN (oi.unit_price_minor * oi.qty_thousandths + 500) / 1000 ELSE 0 END)
                             FROM order_items oi WHERE oi.order_id = o.id), 0) AS subtotal_minor,
                   (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.kot_status = 'STAGED') AS staged_count,
                   (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.kot_status IN ('PENDING', 'PREPARING')) AS cooking_count,
                   (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.kot_status = 'READY') AS ready_count,
                   (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.kot_status = 'SERVED') AS served_count
            FROM orders o
            ORDER BY o.updated_at DESC
            LIMIT 200
            "#,
        ) {
            Ok(s) => s,
            Err(_) => return json!({ "orders": [], "running_kots_count": 0, "outbox": self.outbox_stats_inner(&conn) }),
        };

        let orders: Vec<Value> = order_stmt
            .query_map([], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "order_number": r.get::<_, String>(1)?,
                    "channel_code": r.get::<_, String>(2)?,
                    "table_id": r.get::<_, Option<String>>(3)?,
                    "table_code": r.get::<_, Option<String>>(4)?,
                    "customer_id": r.get::<_, Option<String>>(5)?,
                    "guest_name": r.get::<_, String>(6)?,
                    "guest_phone": r.get::<_, String>(7)?,
                    "status": r.get::<_, String>(8)?,
                    "discount_minor": r.get::<_, i64>(9)?,
                    "created_at": r.get::<_, i64>(10)?,
                    "updated_at": r.get::<_, i64>(11)?,
                    "subtotal_minor": r.get::<_, i64>(12)?,
                    "staged_count": r.get::<_, i64>(13)?,
                    "cooking_count": r.get::<_, i64>(14)?,
                    "ready_count": r.get::<_, i64>(15)?,
                    "served_count": r.get::<_, i64>(16)?,
                }))
            })
            .ok()
            .map(|rows| rows.filter_map(|x| x.ok()).collect())
            .unwrap_or_default();
        drop(order_stmt);

        let running_kots_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM kots WHERE kot_type != 'VOID' AND kds_status IN ('PENDING', 'PREPARING', 'READY')",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);

        json!({
            "orders": orders,
            "running_kots_count": running_kots_count,
            "outbox": self.outbox_stats_inner(&conn),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn order_kot_move_table_split_cancel_full_snapshot_and_print_flow() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-pos-test-{}", Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();
        let now = 1_800_000_000;

        db.save_tables_bundle(&json!({
            "sections": [
                { "id": "s1", "outlet_id": "o1", "name": "Non-AC", "service_charge_enabled": false, "service_charge_bps": 0, "display_order": 1, "is_active": true, "version": 1 },
                { "id": "s2", "outlet_id": "o1", "name": "AC Hall", "service_charge_enabled": true, "service_charge_bps": 500, "display_order": 2, "is_active": true, "version": 1 }
            ],
            "tables": [
                { "id": "t1", "outlet_id": "o1", "section_id": "s1", "table_code": "T1", "capacity": 4, "display_order": 1, "is_active": true, "version": 1 },
                { "id": "t2", "outlet_id": "o1", "section_id": "s2", "table_code": "A1", "capacity": 4, "display_order": 1, "is_active": true, "version": 1 }
            ]
        })).unwrap();
        db.save_catalog_bundle(&json!({
            "categories": [{ "id": "c1", "name": "Starters", "display_order": 1, "is_active": true, "version": 1 }],
            "items": [{
                "id": "i1", "category_id": "c1", "category_name": "Starters", "name": "Paneer Tikka",
                "short_code": "101", "dietary_type": "VEG", "base_price_minor": 20000,
                "kitchen_station": "TANDOOR", "is_available": true, "is_active": true, "version": 1
            }],
            "price_overrides": [{ "id": "p1", "outlet_id": "o1", "item_id": "i1", "section_id": "s2", "price_minor": 25000 }]
        })).unwrap();

        let cust = db.upsert_customer(&UpsertCustomerInput {
            id: None, display_name: "Rohan Mehta", phone: "9876543210", email: None, gstin: None,
            credit_limit_minor: 100_000, is_credit_allowed: true, is_blocked: false, notes: "", now_ts: now,
        }).unwrap();
        let cust_id = cust["id"].as_str().unwrap();

        let ord = db.create_or_get_order(&CreateOrderInput {
            channel_code: "DINE_IN", table_id: Some("t1"), customer_id: Some(cust_id),
            guest_name: "Rohan Mehta", guest_phone: "9876543210", delivery_address: "",
            hold: false, actor_name: "Cashier", now_ts: now,
        }).unwrap();
        let ord_id = ord["id"].as_str().unwrap();

        db.add_order_item(&AddOrderItemInput {
            order_id: ord_id, item_id: "i1", variation_id: None, open_price_minor: None,
            qty_thousandths: 2000, modifiers: &json!([]), note: "Jain", now_ts: now,
        }).unwrap();
        let ord = db.fire_kot(ord_id, "Cashier", now).unwrap();
        let order_item_id = ord["items"][0]["id"].as_str().unwrap().to_string();

        // Move Non-AC -> AC Hall recalculates override (200 -> 250)
        let ord = db.move_order_table(ord_id, "t2", "Cashier", now).unwrap();
        assert_eq!(ord["items"][0]["unit_price_minor"], 25000);

        // Split bill: 1x on Split 1, 1x on Split 2
        let b1 = db.generate_bill(ord_id, Some(&[(order_item_id.clone(), 1000)]), Some("Split 1"), "Cashier", now).unwrap();
        let b2 = db.generate_bill(ord_id, Some(&[(order_item_id.clone(), 1000)]), Some("Split 2"), "Cashier", now).unwrap();
        let inv1_id = b1["invoice_id"].as_str().unwrap();
        let inv2_id = b2["invoice_id"].as_str().unwrap();
        assert_eq!(b2["order"]["items"][0]["invoiced_qty_th"], 2000);

        // Cancelling Split 2 ONLY releases Split 2's 1x qty (Split 1 stays billed!)
        db.cancel_invoice(inv2_id, "Guest split changed", "Cashier", None, now).unwrap();
        assert_eq!(db.get_order_detail(ord_id).unwrap()["items"][0]["invoiced_qty_th"], 1000);

        // Settle Split 1 via Khata (₹250 + 5% AC service charge = ₹263 rounded)
        db.settle_invoice(&SettleInvoiceInput {
            invoice_id: inv1_id, customer_id: Some(cust_id), supply_type: "B2C", buyer_tax_id: None,
            tenders: &[TenderInput { tender_type: "CREDIT".into(), amount_minor: 26300, tendered_minor: None, tip_minor: 0, psp_ref: None, customer_id: Some(cust_id.into()) }],
            actor_name: "Cashier", now_ts: now,
        }).unwrap();
        assert_eq!(db.list_customers()[0]["credit_balance_minor"], 26300);

        // First print marks original_printed_at with reprint_count = 0; second print bumps reprint_count = 1
        let p1 = db.increment_invoice_reprint(inv1_id, "Cashier", None, now).unwrap();
        assert_eq!(p1["is_reprint"], false);
        assert_eq!(p1["reprint_count"], 0);
        let p2 = db.increment_invoice_reprint(inv1_id, "Cashier", None, now + 5).unwrap();
        assert_eq!(p2["is_reprint"], true);
        assert_eq!(p2["reprint_count"], 1);

        // Verify the latest outbox INVOICE_RECORD for inv1 is a COMPLETE snapshot (never resets PAID/paid_minor!)
        let batch = db.pending_outbox_batch(100);
        let last_inv1 = batch.iter().rev().find(|e| {
            e["event_type"] == "INVOICE_RECORD" && e["payload"]["id"].as_str() == Some(inv1_id)
        }).unwrap();
        assert_eq!(last_inv1["payload"]["status"], "PAID");
        assert_eq!(last_inv1["payload"]["paid_minor"], 26300);
        assert_eq!(last_inv1["payload"]["grand_total_minor"], 26300);
        assert_eq!(last_inv1["payload"]["reprint_count"], 1);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
