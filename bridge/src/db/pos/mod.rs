pub(crate) mod billing;
mod crm;
mod orders;
mod outbox;

use anyhow::{anyhow, Result};
use chrono::{Datelike, FixedOffset, Utc};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

use super::{enqueue_outbox_tx, new_uuid, LocalDb};

pub struct SeatTableInput<'a> {
    pub table_id: &'a str,
    pub customer_id: Option<&'a str>,
    pub guest_name: &'a str,
    pub guest_phone: &'a str,
    pub party_size: i64,
    pub waiter_name: &'a str,
    pub notes: &'a str,
    pub now_ts: i64,
}

pub struct CreateOrderInput<'a> {
    pub order_channel_code: &'a str,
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
    pub quantity_thousandths: i64,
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
    pub buyer_gstin: Option<&'a str>,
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
        "INSERT INTO sequence_counters (counter_key, last_sequence) VALUES (?1, 1) ON CONFLICT(counter_key) DO UPDATE SET last_sequence = last_sequence + 1",
        params![key],
    )?;
    Ok(conn.query_row("SELECT last_sequence FROM sequence_counters WHERE counter_key = ?1", params![key], |r| r.get(0))?)
}

pub(super) fn record_pos_audit_tx(conn: &Connection, ev: AuditEventInput<'_>) -> Result<()> {
    let id = new_uuid();
    conn.execute(
        "INSERT INTO pos_audit_logs (id, action, entity_type, entity_id, actor_name, approved_by_name, reason, metadata, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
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
            "metadata": ev.metadata,
            "created_at": ev.now_ts,
        }),
        ev.now_ts,
    )?;
    Ok(())
}

pub(super) fn resolve_outlet_tax_config(conn: &Connection) -> (String, String, String) {
    let settings: Value = conn
        .query_row("SELECT payload FROM outlet_settings WHERE id = 1", [], |r| r.get::<_, String>(0))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null);
    let gst_type = settings.get("gst_registration_type").and_then(|v| v.as_str()).unwrap_or("UNREGISTERED").to_string();
    let pricing_mode = settings.get("tax_pricing_mode").and_then(|v| v.as_str()).unwrap_or("EXCLUSIVE").to_string();
    let round_mode = settings.get("rounding_mode").and_then(|v| v.as_str()).unwrap_or("NEAREST_WHOLE").to_string();
    (gst_type, pricing_mode, round_mode)
}

/// Splits an integer GST tax amount (paise) 50/50 into `(cgst_minor, sgst_minor)` as fallback.
pub(super) fn gst_cgst_sgst_split(tax_minor: i64) -> (i64, i64) {
    let cgst = tax_minor / 2;
    let sgst = tax_minor - cgst;
    (cgst, sgst)
}

/// Loads synced `tax_slabs` and `platform_rules` from SQLite `reference_bundles`.
pub(super) fn load_synced_tax_and_rules(conn: &Connection) -> (Vec<Value>, Value) {
    let slabs: Vec<Value> = conn
        .query_row("SELECT payload FROM reference_bundles WHERE bundle_key = 'tax_slabs'", [], |r| r.get::<_, String>(0))
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<Value>>(&s).ok())
        .unwrap_or_default();
    let rules: Value = conn
        .query_row("SELECT payload FROM reference_bundles WHERE bundle_key = 'platform_rules'", [], |r| r.get::<_, String>(0))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or_else(|| json!({}));
    (slabs, rules)
}

/// Resolves `(collects_tax, invoice_type, prefix)` from synced `tax.registration_rules`.
/// Falls back cleanly to standard Indian GST rules if offline before first sync.
pub(super) fn resolve_registration_rule(rules: &Value, gst_type: &str) -> (bool, String, String) {
    if let Some(entry) = rules
        .get("tax.registration_rules")
        .and_then(|v| v.as_object())
        .and_then(|m| m.get(gst_type))
    {
        let collects_tax = entry.get("collects_tax").and_then(|v| v.as_bool()).unwrap_or(gst_type == "REGULAR");
        let doc_type = entry
            .get("document_type")
            .and_then(|v| v.as_str())
            .unwrap_or(if collects_tax { "TAX_INVOICE" } else { "BILL_OF_SUPPLY" })
            .to_string();
        let prefix = entry
            .get("prefix")
            .and_then(|v| v.as_str())
            .unwrap_or(if collects_tax { "INV" } else { "BOS" })
            .to_string();
        return (collects_tax, doc_type, prefix);
    }
    let collects_tax = gst_type == "REGULAR";
    (
        collects_tax,
        if collects_tax { "TAX_INVOICE" } else { "BILL_OF_SUPPLY" }.to_string(),
        if collects_tax { "INV" } else { "BOS" }.to_string(),
    )
}

/// Returns `YYYY-MM-DD` in IST (`+05:30`) for a Unix timestamp.
pub(super) fn ist_date_string(ts: i64) -> String {
    let ist = FixedOffset::east_opt(5 * 3600 + 1800).expect("valid IST offset");
    chrono::DateTime::from_timestamp(ts, 0)
        .unwrap_or_else(Utc::now)
        .with_timezone(&ist)
        .format("%Y-%m-%d")
        .to_string()
}

/// Captures seller registration identity at bill time so historical reprints remain accurate.
pub(super) fn build_seller_tax_snapshot_tx(
    conn: &Connection,
    tax_regime: &str,
    gst_registration_type: &str,
) -> Value {
    conn.query_row(
        "SELECT trade_name, legal_name, gstin, gst_state_code, state_name, fssai_number FROM outlet_snapshot LIMIT 1",
        [],
        |r| {
            Ok(json!({
                "tax_regime": tax_regime,
                "registration_type": gst_registration_type,
                "trade_name": r.get::<_, String>(0)?,
                "legal_name": r.get::<_, String>(1)?,
                "gstin": r.get::<_, Option<String>>(2)?,
                "state_code": r.get::<_, Option<String>>(3)?,
                "state_name": r.get::<_, String>(4)?,
                "fssai_number": r.get::<_, Option<String>>(5)?,
            }))
        },
    )
    .unwrap_or_else(|_| {
        json!({
            "tax_regime": tax_regime,
            "registration_type": gst_registration_type,
        })
    })
}

/// Validates basic 15-character Indian GSTIN structure (`NNAAAAANNNNAXZX`).
pub(super) fn validate_indian_gstin(raw: &str) -> Result<String> {
    let norm = raw.trim().to_ascii_uppercase();
    if norm.len() != 15 {
        return Err(anyhow!("Buyer GSTIN must be exactly 15 characters."));
    }
    let bytes = norm.as_bytes();
    if !bytes[0].is_ascii_digit() || !bytes[1].is_ascii_digit() {
        return Err(anyhow!("Buyer GSTIN must start with a 2-digit state code."));
    }
    if !bytes[2..7].iter().all(|b| b.is_ascii_uppercase())
        || !bytes[7..11].iter().all(|b| b.is_ascii_digit())
        || !bytes[11].is_ascii_uppercase()
        || !bytes[12].is_ascii_alphanumeric()
        || bytes[13] != b'Z'
        || !bytes[14].is_ascii_alphanumeric()
    {
        return Err(anyhow!("Buyer GSTIN format is invalid (expected e.g. 29ABCDE1234F1Z5)."));
    }
    Ok(norm)
}

/// For inter-state B2B supplies (buyer GSTIN state code != seller state code), collapses
/// intra-state `CGST` + `SGST`/`UTGST` tax breakdown entries into `IGST` per slab.
pub(super) fn reclassify_tax_breakdown_for_supply(
    tax_breakdown_json: &str,
    seller_state_code: Option<&str>,
    buyer_gstin: Option<&str>,
    supply_type: &str,
) -> String {
    if !supply_type.eq_ignore_ascii_case("B2B") {
        return tax_breakdown_json.to_string();
    }
    let Some(seller_sc) = seller_state_code.map(str::trim).filter(|s| s.len() == 2) else {
        return tax_breakdown_json.to_string();
    };
    let Some(buyer_g) = buyer_gstin.map(str::trim).filter(|s| s.len() >= 2) else {
        return tax_breakdown_json.to_string();
    };
    let buyer_sc = &buyer_g[..2];
    if seller_sc.eq_ignore_ascii_case(buyer_sc) {
        return tax_breakdown_json.to_string();
    }
    let Ok(Value::Array(entries)) = serde_json::from_str::<Value>(tax_breakdown_json) else {
        return tax_breakdown_json.to_string();
    };
    let mut igst_amt = 0i64;
    let mut igst_taxable = 0i64;
    let mut igst_rate_bps = 0i64;
    let mut non_gst: Vec<Value> = Vec::new();
    let mut saw_intra = false;
    for entry in entries {
        let code = entry.get("code").and_then(|v| v.as_str()).unwrap_or("").to_ascii_uppercase();
        if matches!(code.as_str(), "CGST" | "SGST" | "UTGST") {
            saw_intra = true;
            igst_amt += entry.get("amount_minor").and_then(|v| v.as_i64()).unwrap_or(0);
            igst_rate_bps += entry.get("rate_bps").and_then(|v| v.as_i64()).unwrap_or(0);
            let tb = entry.get("taxable_minor").and_then(|v| v.as_i64()).unwrap_or(0);
            if tb > igst_taxable {
                igst_taxable = tb;
            }
        } else {
            non_gst.push(entry);
        }
    }
    if !saw_intra {
        return tax_breakdown_json.to_string();
    }
    let pct = (igst_rate_bps as f64) / 100.0;
    let label = if (pct.fract()).abs() < 0.001 {
        format!("IGST ({:.0}%)", pct)
    } else {
        format!("IGST ({:.2}%)", pct)
    };
    let mut out = vec![json!({
        "code": "IGST",
        "name": label,
        "rate_bps": igst_rate_bps,
        "taxable_minor": igst_taxable,
        "amount_minor": igst_amt,
    })];
    out.extend(non_gst);
    Value::Array(out).to_string()
}

/// Splits `line_tax` using the matching synced `tax_slabs` entry active on `bill_date_ist` (`YYYY-MM-DD`).
/// Falls back to 50/50 CGST + SGST if no matching slab exists offline.
pub(super) fn split_tax_with_slabs(
    slabs: &[Value],
    bps: i64,
    line_tax: i64,
    bill_date_ist: &str,
) -> (String, Vec<(String, String, i64, i64)>) {
    if line_tax == 0 || bps <= 0 {
        return ("GST".to_string(), Vec::new());
    }
    if let Some(slab) = slabs.iter().find(|s| {
        if !s.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true) {
            return false;
        }
        if s.get("rate_bps").and_then(|v| v.as_i64()) != Some(bps) {
            return false;
        }
        if let Some(from) = s.get("effective_from").and_then(|v| v.as_str()).filter(|x| !x.is_empty())
            && bill_date_ist < from
        {
            return false;
        }
        if let Some(to) = s.get("effective_to").and_then(|v| v.as_str()).filter(|x| !x.is_empty())
            && bill_date_ist > to
        {
            return false;
        }
        true
    }) {
        let regime = slab
            .get("tax_regime")
            .and_then(|v| v.as_str())
            .filter(|x| !x.trim().is_empty())
            .unwrap_or("GST")
            .to_string();
        if let Some(comps) = slab
            .get("components")
            .and_then(|v| v.as_array())
            .filter(|arr| !arr.is_empty())
        {
            let total_share: i128 = comps
                .iter()
                .map(|c| c.get("share_bps").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as i128)
                .sum();
            if total_share > 0 {
                let mut out = Vec::with_capacity(comps.len());
                let mut remaining = line_tax;
                let last_idx = comps.len() - 1;
                for (idx, c) in comps.iter().enumerate() {
                    let code = c.get("code").and_then(|v| v.as_str()).unwrap_or("TAX").to_string();
                    let name = c.get("name").and_then(|v| v.as_str()).unwrap_or(&code).to_string();
                    let share_bps = c.get("share_bps").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as i128;
                    let amt = if idx == last_idx {
                        remaining
                    } else {
                        let s = ((line_tax as i128 * share_bps) / total_share) as i64;
                        remaining -= s;
                        s
                    };
                    let comp_bps = ((bps as i128 * share_bps) / total_share) as i64;
                    out.push((code, name, comp_bps, amt));
                }
                return (regime, out);
            }
        }
        let (cgst, sgst) = gst_cgst_sgst_split(line_tax);
        let half_bps = bps / 2;
        return (
            regime,
            vec![
                ("CGST".to_string(), "CGST".to_string(), half_bps, cgst),
                ("SGST".to_string(), "SGST".to_string(), half_bps, sgst),
            ],
        );
    }
    let (cgst, sgst) = gst_cgst_sgst_split(line_tax);
    let half_bps = bps / 2;
    (
        "GST".to_string(),
        vec![
            ("CGST".to_string(), "CGST".to_string(), half_bps, cgst),
            ("SGST".to_string(), "SGST".to_string(), half_bps, sgst),
        ],
    )
}

/// Resolves rounding step in paise from synced `billing.rounding_modes`.
pub(super) fn resolve_rounding_step_minor(rules: &Value, round_mode: &str) -> i64 {
    if let Some(modes) = rules.get("billing.rounding_modes").and_then(|v| v.as_array())
        && let Some(m) = modes.iter().find(|x| {
            x.get("code")
                .and_then(|v| v.as_str())
                .is_some_and(|c| c.eq_ignore_ascii_case(round_mode))
        })
    {
        return m.get("step_minor").and_then(|v| v.as_i64()).unwrap_or(0);
    }
    match round_mode {
        "NEAREST_WHOLE" => 100,
        "NEAREST_HALF" => 50,
        _ => 0,
    }
}

pub(super) fn round_grand_total_step(pre_round: i64, step_minor: i64) -> i64 {
    if step_minor <= 1 {
        return pre_round;
    }
    ((pre_round + step_minor / 2) / step_minor) * step_minor
}

pub(super) fn resolve_item_price(
    conn: &Connection,
    item_id: &str,
    variation_id: Option<&str>,
    default_price: i64,
    section_id: Option<&str>,
    order_channel_code: &str,
) -> i64 {
    if let Some(vid) = variation_id {
        if let Some(sec_id) = section_id
            && let Ok(p) = conn.query_row(
                "SELECT price_minor FROM menu_item_price_overrides WHERE menu_item_id = ?1 AND menu_item_variation_id = ?2 AND section_id = ?3 LIMIT 1",
                params![item_id, vid, sec_id],
                |r| r.get::<_, i64>(0),
            )
        {
            return p;
        }
        if let Ok(p) = conn.query_row(
            "SELECT price_minor FROM menu_item_price_overrides WHERE menu_item_id = ?1 AND menu_item_variation_id = ?2 AND upper(channel_code) = upper(?3) AND section_id IS NULL LIMIT 1",
            params![item_id, vid, order_channel_code],
            |r| r.get::<_, i64>(0),
        ) {
            return p;
        }
    }
    if let Some(sec_id) = section_id
        && let Ok(p) = conn.query_row(
            "SELECT price_minor FROM menu_item_price_overrides WHERE menu_item_id = ?1 AND menu_item_variation_id IS NULL AND section_id = ?2 LIMIT 1",
            params![item_id, sec_id],
            |r| r.get::<_, i64>(0),
        )
    {
        return p;
    }
    if let Ok(p) = conn.query_row(
        "SELECT price_minor FROM menu_item_price_overrides WHERE menu_item_id = ?1 AND menu_item_variation_id IS NULL AND upper(channel_code) = upper(?2) AND section_id IS NULL LIMIT 1",
        params![item_id, order_channel_code],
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

pub(super) fn round_grand_total(pre_round: i64, round_mode: &str) -> i64 {
    let step = resolve_rounding_step_minor(&json!({}), round_mode);
    round_grand_total_step(pre_round, step)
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
        SELECT id, order_id, invoice_number, invoice_type,
               subtotal_minor, discount_minor, charges_minor, charges_breakdown, tax_minor, round_off_minor,
               grand_total_minor, paid_minor, refunded_minor, tax_breakdown, line_items,
               status, tax_regime, seller_tax_snapshot, supply_type, buyer_gstin, customer_id, original_invoice_id,
               refund_reason, reprint_count, original_printed_at, created_by_name, created_at
        FROM invoices WHERE id = ?1
        "#,
        params![invoice_id],
        |r| {
            let cb_raw: String = r.get(7)?;
            let tb_raw: String = r.get(13)?;
            let ln_raw: String = r.get(14)?;
            let seller_snap_raw: String = r.get(17)?;
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "order_id": r.get::<_, String>(1)?,
                "invoice_number": r.get::<_, String>(2)?,
                "invoice_type": r.get::<_, String>(3)?,
                "subtotal_minor": r.get::<_, i64>(4)?,
                "discount_minor": r.get::<_, i64>(5)?,
                "charges_minor": r.get::<_, i64>(6)?,
                "charges_breakdown": serde_json::from_str::<Value>(&cb_raw).unwrap_or_else(|_| json!([])),
                "tax_minor": r.get::<_, i64>(8)?,
                "round_off_minor": r.get::<_, i64>(9)?,
                "grand_total_minor": r.get::<_, i64>(10)?,
                "paid_minor": r.get::<_, i64>(11)?,
                "refunded_minor": r.get::<_, i64>(12)?,
                "tax_breakdown": serde_json::from_str::<Value>(&tb_raw).unwrap_or_else(|_| json!([])),
                "line_items": serde_json::from_str::<Value>(&ln_raw).unwrap_or_else(|_| json!([])),
                "status": r.get::<_, String>(15)?,
                "tax_regime": r.get::<_, String>(16)?,
                "seller_tax_snapshot": serde_json::from_str::<Value>(&seller_snap_raw).unwrap_or_else(|_| json!({})),
                "supply_type": r.get::<_, String>(18)?,
                "buyer_gstin": r.get::<_, Option<String>>(19)?,
                "customer_id": r.get::<_, Option<String>>(20)?,
                "original_invoice_id": r.get::<_, Option<String>>(21)?,
                "refund_reason": r.get::<_, Option<String>>(22)?,
                "reprint_count": r.get::<_, i64>(23)?,
                "original_printed_at": r.get::<_, Option<i64>>(24)?,
                "created_by_name": r.get::<_, String>(25)?,
                "created_at": r.get::<_, i64>(26)?,
            }))
        },
    )
    .map_err(|_| anyhow!("Invoice not found"))
}

/// Loads a complete `KOT_RECORD` JSON snapshot so Cloud upserts preserve `items` & metadata.
pub(super) fn load_kot_snapshot_tx(conn: &Connection, kot_id: &str) -> Result<Value> {
    conn.query_row(
        "SELECT id, order_id, kot_number, station_code, kot_type, kitchen_status, reprint_count, items, created_by_name, created_at FROM kitchen_order_tickets WHERE id = ?1",
        params![kot_id],
        |r| {
            let raw: String = r.get(7)?;
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "order_id": r.get::<_, String>(1)?,
                "kot_number": r.get::<_, String>(2)?,
                "station_code": r.get::<_, String>(3)?,
                "kot_type": r.get::<_, String>(4)?,
                "kitchen_status": r.get::<_, String>(5)?,
                "reprint_count": r.get::<_, i64>(6)?,
                "items": serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!([])),
                "created_by_name": r.get::<_, String>(8)?,
                "created_at": r.get::<_, i64>(9)?,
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
            "SELECT id, order_number, order_channel_code, table_id, table_code, customer_id, guest_name, guest_phone, delivery_address, status, merged_into_order_id, parent_order_id, discount_minor, charges_minor, applied_charges, packing_waived, estimate_print_count, notes, created_by_name, created_at, updated_at FROM orders WHERE id = ?1",
            params![order_id],
            |r| {
                let applied_raw: String = r.get(14)?;
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "order_number": r.get::<_, String>(1)?,
                    "order_channel_code": r.get::<_, String>(2)?,
                    "table_id": r.get::<_, Option<String>>(3)?,
                    "table_code": r.get::<_, Option<String>>(4)?,
                    "customer_id": r.get::<_, Option<String>>(5)?,
                    "guest_name": r.get::<_, String>(6)?,
                    "guest_phone": r.get::<_, String>(7)?,
                    "delivery_address": r.get::<_, String>(8)?,
                    "status": r.get::<_, String>(9)?,
                    "merged_into_order_id": r.get::<_, Option<String>>(10)?,
                    "parent_order_id": r.get::<_, Option<String>>(11)?,
                    "discount_minor": r.get::<_, i64>(12)?,
                    "charges_minor": r.get::<_, i64>(13)?,
                    "applied_charges": serde_json::from_str::<Value>(&applied_raw).unwrap_or_else(|_| json!([])),
                    "packing_waived": r.get::<_, i64>(15)? != 0,
                    "estimate_print_count": r.get::<_, i64>(16)?,
                    "notes": r.get::<_, String>(17)?,
                    "created_by_name": r.get::<_, String>(18)?,
                    "created_at": r.get::<_, i64>(19)?,
                    "updated_at": r.get::<_, i64>(20)?,
                }))
            },
        )
        .map_err(|_| anyhow!("Order not found"))?;

    let mut items_stmt = conn.prepare(
        "SELECT id, menu_item_id, menu_item_variation_id, variation_name, item_name, category_name, dietary_type, kitchen_station, unit_price_minor, packing_charge_minor, packing_charge_mode, quantity_thousandths, tax_rate_bps, is_tax_inclusive, is_discountable, selected_modifiers, note, is_complimentary, kitchen_status, void_reason, approved_by_name, kot_id FROM order_items WHERE order_id = ?1 ORDER BY created_at ASC",
    )?;
    let items: Vec<Value> = items_stmt
        .query_map(params![order_id], |r| {
            let mods_raw: String = r.get(15)?;
            let tax_inc: Option<i64> = r.get(13)?;
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "menu_item_id": r.get::<_, Option<String>>(1)?,
                "menu_item_variation_id": r.get::<_, Option<String>>(2)?,
                "variation_name": r.get::<_, Option<String>>(3)?,
                "item_name": r.get::<_, String>(4)?,
                "category_name": r.get::<_, String>(5)?,
                "dietary_type": r.get::<_, String>(6)?,
                "kitchen_station": r.get::<_, String>(7)?,
                "unit_price_minor": r.get::<_, i64>(8)?,
                "packing_charge_minor": r.get::<_, i64>(9)?,
                "packing_charge_mode": r.get::<_, String>(10)?,
                "quantity_thousandths": r.get::<_, i64>(11)?,
                "tax_rate_bps": r.get::<_, i64>(12)?,
                "is_tax_inclusive": tax_inc.map(|v| v != 0),
                "is_discountable": r.get::<_, i64>(14)? != 0,
                "selected_modifiers": serde_json::from_str::<Value>(&mods_raw).unwrap_or_else(|_| json!([])),
                "note": r.get::<_, String>(16)?,
                "is_complimentary": r.get::<_, i64>(17)? != 0,
                "kitchen_status": r.get::<_, String>(18)?,
                "void_reason": r.get::<_, Option<String>>(19)?,
                "approved_by_name": r.get::<_, Option<String>>(20)?,
                "kot_id": r.get::<_, Option<String>>(21)?,
            }))
        })?
        .filter_map(|r| r.ok())
        .collect();
    drop(items_stmt);

    let mut kot_stmt = conn.prepare(
        "SELECT id, kot_number, station_code, kot_type, kitchen_status, reprint_count, items, created_by_name, created_at FROM kitchen_order_tickets WHERE order_id = ?1 ORDER BY created_at DESC",
    )?;
    let kitchen_order_tickets: Vec<Value> = kot_stmt
        .query_map(params![order_id], |r| {
            let raw: String = r.get(6)?;
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "order_id": order_id,
                "kot_number": r.get::<_, String>(1)?,
                "station_code": r.get::<_, String>(2)?,
                "kot_type": r.get::<_, String>(3)?,
                "kitchen_status": r.get::<_, String>(4)?,
                "reprint_count": r.get::<_, i64>(5)?,
                "items": serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!([])),
                "created_by_name": r.get::<_, String>(7)?,
                "created_at": r.get::<_, i64>(8)?,
            }))
        })?
        .filter_map(|r| r.ok())
        .collect();
    drop(kot_stmt);

    let order_channel_code = order.get("order_channel_code").and_then(|v| v.as_str()).unwrap_or("DINE_IN").to_string();
    let table_code = order.get("table_code").and_then(|v| v.as_str()).map(|s| s.to_string());
    let mut inv_stmt = conn.prepare(
        "SELECT id, invoice_number, invoice_type, subtotal_minor, discount_minor, charges_minor, charges_breakdown, tax_minor, round_off_minor, grand_total_minor, paid_minor, refunded_minor, tax_breakdown, line_items, status, supply_type, buyer_gstin, customer_id, reprint_count, original_printed_at, created_by_name, created_at FROM invoices WHERE order_id = ?1 ORDER BY created_at DESC",
    )?;
    let invoices: Vec<Value> = inv_stmt
        .query_map(params![order_id], |r| {
            let cb_raw: String = r.get(6)?;
            let tb_raw: String = r.get(12)?;
            let ln_raw: String = r.get(13)?;
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "order_id": order_id,
                "order_channel_code": order_channel_code,
                "table_code": table_code,
                "invoice_number": r.get::<_, String>(1)?,
                "invoice_type": r.get::<_, String>(2)?,
                "subtotal_minor": r.get::<_, i64>(3)?,
                "discount_minor": r.get::<_, i64>(4)?,
                "charges_minor": r.get::<_, i64>(5)?,
                "charges_breakdown": serde_json::from_str::<Value>(&cb_raw).unwrap_or_else(|_| json!([])),
                "tax_minor": r.get::<_, i64>(7)?,
                "round_off_minor": r.get::<_, i64>(8)?,
                "grand_total_minor": r.get::<_, i64>(9)?,
                "paid_minor": r.get::<_, i64>(10)?,
                "refunded_minor": r.get::<_, i64>(11)?,
                "tax_breakdown": serde_json::from_str::<Value>(&tb_raw).unwrap_or_else(|_| json!([])),
                "line_items": serde_json::from_str::<Value>(&ln_raw).unwrap_or_else(|_| json!([])),
                "status": r.get::<_, String>(14)?,
                "supply_type": r.get::<_, String>(15)?,
                "buyer_gstin": r.get::<_, Option<String>>(16)?,
                "customer_id": r.get::<_, Option<String>>(17)?,
                "reprint_count": r.get::<_, i64>(18)?,
                "original_printed_at": r.get::<_, Option<i64>>(19)?,
                "created_by_name": r.get::<_, String>(20)?,
                "created_at": r.get::<_, i64>(21)?,
            }))
        })?
        .filter_map(|r| r.ok())
        .collect();
    drop(inv_stmt);

    let mut out = order;
    out["items"] = Value::Array(items);
    out["kitchen_order_tickets"] = Value::Array(kitchen_order_tickets);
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
            SELECT o.id, o.order_number, o.order_channel_code, o.table_id, o.table_code, o.customer_id,
                   o.guest_name, o.guest_phone, o.status, o.parent_order_id, o.discount_minor, o.created_at, o.updated_at,
                   COALESCE((SELECT SUM(CASE WHEN oi.is_complimentary = 0 AND oi.kitchen_status != 'VOID'
                               THEN (oi.unit_price_minor * oi.quantity_thousandths + 500) / 1000 ELSE 0 END)
                             FROM order_items oi WHERE oi.order_id = o.id), 0) AS subtotal_minor,
                   (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.kitchen_status = 'STAGED') AS staged_count,
                   (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.kitchen_status IN ('PENDING', 'PREPARING')) AS cooking_count,
                   (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.kitchen_status = 'READY') AS ready_count,
                   (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.kitchen_status = 'SERVED') AS served_count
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
                    "order_channel_code": r.get::<_, String>(2)?,
                    "table_id": r.get::<_, Option<String>>(3)?,
                    "table_code": r.get::<_, Option<String>>(4)?,
                    "customer_id": r.get::<_, Option<String>>(5)?,
                    "guest_name": r.get::<_, String>(6)?,
                    "guest_phone": r.get::<_, String>(7)?,
                    "status": r.get::<_, String>(8)?,
                    "parent_order_id": r.get::<_, Option<String>>(9)?,
                    "discount_minor": r.get::<_, i64>(10)?,
                    "created_at": r.get::<_, i64>(11)?,
                    "updated_at": r.get::<_, i64>(12)?,
                    "subtotal_minor": r.get::<_, i64>(13)?,
                    "staged_count": r.get::<_, i64>(14)?,
                    "cooking_count": r.get::<_, i64>(15)?,
                    "ready_count": r.get::<_, i64>(16)?,
                    "served_count": r.get::<_, i64>(17)?,
                }))
            })
            .ok()
            .map(|rows| rows.filter_map(|x| x.ok()).collect())
            .unwrap_or_default();
        drop(order_stmt);

        let running_kots_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM kitchen_order_tickets WHERE kot_type != 'VOID' AND kitchen_status IN ('PENDING', 'PREPARING', 'READY')",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);

        let table_sessions = orders::list_table_sessions_tx(&conn);

        json!({
            "orders": orders,
            "table_sessions": table_sessions,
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
                { "id": "s1", "outlet_id": "o1", "name": "Non-AC", "display_order": 1, "is_active": true, "version": 1 },
                { "id": "s2", "outlet_id": "o1", "name": "AC Hall", "display_order": 2, "is_active": true, "version": 1 }
            ],
            "tables": [
                { "id": "t1", "outlet_id": "o1", "section_id": "s1", "table_code": "T1", "seat_capacity": 4, "display_order": 1, "is_active": true, "version": 1 },
                { "id": "t2", "outlet_id": "o1", "section_id": "s2", "table_code": "A1", "seat_capacity": 4, "display_order": 1, "is_active": true, "version": 1 }
            ]
        })).unwrap();
        db.save_catalog_bundle(&json!({
            "categories": [{ "id": "c1", "name": "Starters", "display_order": 1, "is_active": true, "version": 1 }],
            "items": [{
                "id": "i1", "category_id": "c1", "category_name": "Starters", "name": "Paneer Tikka",
                "short_code": "101", "dietary_type": "VEG", "base_price_minor": 20000,
                "kitchen_station": "TANDOOR", "is_available": true, "is_active": true, "version": 1
            }],
            "price_overrides": [{ "id": "p1", "outlet_id": "o1", "menu_item_id": "i1", "section_id": "s2", "price_minor": 25000 }]
        })).unwrap();

        let cust = db.upsert_customer(&UpsertCustomerInput {
            id: None, display_name: "Rohan Mehta", phone: "9876543210", email: None, gstin: None,
            credit_limit_minor: 100_000, is_credit_allowed: true, is_blocked: false, notes: "", now_ts: now,
        }).unwrap();
        let cust_id = cust["id"].as_str().unwrap();

        let ord = db.create_or_get_order(&CreateOrderInput {
            order_channel_code: "DINE_IN", table_id: Some("t1"), customer_id: Some(cust_id),
            guest_name: "Rohan Mehta", guest_phone: "9876543210", delivery_address: "",
            hold: false, actor_name: "Cashier", now_ts: now,
        }).unwrap();
        let ord_id = ord["id"].as_str().unwrap();

        db.add_order_item(&AddOrderItemInput {
            order_id: ord_id, item_id: "i1", variation_id: None, open_price_minor: None,
            quantity_thousandths: 2000, modifiers: &json!([]), note: "Jain", now_ts: now,
        }).unwrap();
        let ord = db.fire_kot(ord_id, "Cashier", now).unwrap();
        let order_item_id = ord["items"][0]["id"].as_str().unwrap().to_string();

        // Move Non-AC -> AC Hall recalculates override (200 -> 250)
        let ord = db.move_order_table(ord_id, "t2", "Cashier", now).unwrap();
        assert_eq!(ord["items"][0]["unit_price_minor"], 25000);

        // Split order into sibling orders: 1x on source, 1x on sibling
        let split_res = db.split_order_items(ord_id, &[(order_item_id.clone(), 1000)], "Cashier", now).unwrap();
        let sib_id = split_res["sibling"]["id"].as_str().unwrap().to_string();
        assert_eq!(split_res["sibling"]["parent_order_id"], ord_id);
        assert_eq!(split_res["source"]["items"][0]["quantity_thousandths"], 1000);
        assert_eq!(split_res["sibling"]["items"][0]["quantity_thousandths"], 1000);

        let b1 = db.generate_bill(ord_id, "Cashier", now).unwrap();
        let b2 = db.generate_bill(&sib_id, "Cashier", now).unwrap();
        let inv1_id = b1["invoice_id"].as_str().unwrap();
        let inv2_id = b2["invoice_id"].as_str().unwrap();

        // Generating a second active invoice on the same order must fail
        assert!(db.generate_bill(ord_id, "Cashier", now).is_err());

        // Cancelling unpaid bill on sibling reopens sibling to OPEN
        db.cancel_invoice(inv2_id, "Guest split changed", "Cashier", None, now).unwrap();
        assert_eq!(db.get_order_detail(&sib_id).unwrap()["status"], "OPEN");

        // Settle source order via Khata (₹250 — no auto-added section charge!)
        db.settle_invoice(&SettleInvoiceInput {
            invoice_id: inv1_id, customer_id: Some(cust_id), supply_type: "B2C", buyer_gstin: None,
            tenders: &[TenderInput { tender_type: "CREDIT".into(), amount_minor: 25000, tendered_minor: None, tip_minor: 0, psp_ref: None, customer_id: Some(cust_id.into()) }],
            actor_name: "Cashier", now_ts: now,
        }).unwrap();
        assert_eq!(db.list_customers()[0]["credit_balance_minor"], 25000);

        // Table must remain occupied while sibling order is still OPEN
        assert_eq!(db.list_table_sessions().len(), 1);

        // Cancelling or reopening a PAID invoice must be rejected (must use Credit Note)
        assert!(db.cancel_invoice(inv1_id, "Customer returned dish", "Cashier", None, now + 10).is_err());
        assert!(db.reopen_order(ord_id, "Customer changed mind", "Cashier", None, now + 10).is_err());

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
        assert_eq!(last_inv1["payload"]["paid_minor"], 25000);
        assert_eq!(last_inv1["payload"]["grand_total_minor"], 25000);
        assert_eq!(last_inv1["payload"]["reprint_count"], 1);

        // Bill and settle sibling order -> NOW the table session is cleared!
        let b2_again = db.generate_bill(&sib_id, "Cashier", now + 15).unwrap();
        let inv2_again = b2_again["invoice_id"].as_str().unwrap();
        let sib_total = b2_again["order"]["invoices"][0]["grand_total_minor"].as_i64().unwrap();
        db.settle_invoice(&SettleInvoiceInput {
            invoice_id: inv2_again, customer_id: None, supply_type: "B2C", buyer_gstin: None,
            tenders: &[TenderInput { tender_type: "CASH".into(), amount_minor: sib_total, tendered_minor: Some(sib_total), tip_minor: 0, psp_ref: None, customer_id: None }],
            actor_name: "Cashier", now_ts: now + 20,
        }).unwrap();
        assert!(db.list_table_sessions().is_empty());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn rounding_modes_and_split_discount_and_pruning() {
        assert_eq!(round_grand_total(10_049, "NEAREST_WHOLE"), 10_000);
        assert_eq!(round_grand_total(10_050, "NEAREST_WHOLE"), 10_100);
        assert_eq!(round_grand_total(10_037, "NONE"), 10_037);
        assert_eq!(round_grand_total_step(10_024, 50), 10_000);
        assert_eq!(round_grand_total_step(10_025, 50), 10_050);
        assert_eq!(round_grand_total_step(10_249, 500), 10_000);
        assert_eq!(round_grand_total_step(10_250, 500), 10_500);
        let regime_slabs = vec![
            json!({
                "code": "VAT_5",
                "tax_regime": "VAT",
                "rate_bps": 500,
                "is_active": true,
                "effective_to": "2027-03-31",
                "components": [{ "code": "VAT", "name": "VAT", "share_bps": 10000 }]
            }),
            json!({
                "code": "GST_5",
                "tax_regime": "GST",
                "rate_bps": 500,
                "is_active": true,
                "effective_from": "2027-04-01",
                "components": [
                    { "code": "CGST", "name": "CGST", "share_bps": 5000 },
                    { "code": "SGST", "name": "SGST", "share_bps": 5000 }
                ]
            }),
        ];
        assert_eq!(
            split_tax_with_slabs(&regime_slabs, 500, 100, "2027-03-31"),
            ("VAT".into(), vec![("VAT".into(), "VAT".into(), 500, 100)])
        );
        assert_eq!(
            split_tax_with_slabs(&regime_slabs, 500, 101, "2027-04-01"),
            (
                "GST".into(),
                vec![
                    ("CGST".into(), "CGST".into(), 250, 50),
                    ("SGST".into(), "SGST".into(), 250, 51),
                ]
            )
        );
        let rules = json!({
            "tax.registration_rules": {
                "SPECIAL": { "collects_tax": true, "document_type": "TAX_INVOICE", "prefix": "SP" }
            }
        });
        assert_eq!(
            resolve_registration_rule(&rules, "SPECIAL"),
            (true, "TAX_INVOICE".into(), "SP".into())
        );

        let tmp_dir = std::env::temp_dir().join(format!("rasava-round-test-{}", Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();
        let now = 1_800_000_000;
        db.save_settings_bundle(&json!({
            "outlet_settings": {
                "gst_registration_type": "REGULAR",
                "tax_pricing_mode": "EXCLUSIVE",
                "rounding_mode": "NEAREST_WHOLE"
            }
        }), now).unwrap();
        db.save_catalog_bundle(&json!({
            "categories": [{ "id": "c1", "name": "Mains", "display_order": 1, "is_active": true, "version": 1 }],
            "items": [
                { "id": "i_excl", "category_id": "c1", "category_name": "Mains", "name": "Curry", "dietary_type": "VEG", "base_price_minor": 10000, "gst_rate_bps": 500, "is_tax_inclusive": false, "is_discountable": true, "kitchen_station": "KITCHEN", "is_available": true, "is_active": true, "version": 1 },
                { "id": "i_incl", "category_id": "c1", "category_name": "Mains", "name": "Water", "dietary_type": "VEG", "base_price_minor": 10500, "gst_rate_bps": 500, "is_tax_inclusive": true, "is_discountable": false, "kitchen_station": "BAR", "is_available": true, "is_active": true, "version": 1 }
            ],
            "price_overrides": []
        })).unwrap();

        let ord = db.create_or_get_order(&CreateOrderInput {
            order_channel_code: "TAKEAWAY", table_id: None, customer_id: None, guest_name: "", guest_phone: "",
            delivery_address: "", hold: false, actor_name: "Cashier", now_ts: now,
        }).unwrap();
        let oid = ord["id"].as_str().unwrap();
        db.add_order_item(&AddOrderItemInput { order_id: oid, item_id: "i_excl", variation_id: None, open_price_minor: None, quantity_thousandths: 2000, modifiers: &json!([]), note: "", now_ts: now }).unwrap();
        db.add_order_item(&AddOrderItemInput { order_id: oid, item_id: "i_incl", variation_id: None, open_price_minor: None, quantity_thousandths: 1000, modifiers: &json!([]), note: "", now_ts: now }).unwrap();
        let ord = db.fire_kot(oid, "Cashier", now).unwrap();
        db.apply_order_discount(oid, 2000, "Cashier", None, now).unwrap();

        let excl_id = ord["items"].as_array().unwrap().iter().find(|i| i["item_name"] == "Curry").unwrap()["id"].as_str().unwrap().to_string();
        let split_res = db.split_order_items(oid, &[(excl_id, 1000)], "Cashier", now).unwrap();
        let sib_id = split_res["sibling"]["id"].as_str().unwrap().to_string();
        // Split half of order discount cleanly to sibling order
        db.apply_order_discount(oid, 1000, "Cashier", None, now).unwrap();
        db.apply_order_discount(&sib_id, 1000, "Cashier", None, now).unwrap();

        let b1 = db.generate_bill(&sib_id, "Cashier", now).unwrap();
        let inv1 = b1["order"]["invoices"].as_array().unwrap().iter().find(|i| i["id"] == b1["invoice_id"]).unwrap();
        assert_eq!(inv1["discount_minor"], 1000);
        // ₹100 - ₹10 = ₹90 + 5% (₹4.50) = ₹94.50 -> rounded NEAREST_WHOLE = ₹95.00
        assert_eq!(inv1["tax_minor"], 450);
        assert_eq!(inv1["grand_total_minor"], 9500);
        assert_eq!(inv1["round_off_minor"], 50);

        // Source order gets remaining ₹10 discount; Water tax (₹5) stays unscaled
        let b2 = db.generate_bill(oid, "Cashier", now).unwrap();
        let inv2 = b2["order"]["invoices"].as_array().unwrap().iter().find(|i| i["id"] == b2["invoice_id"]).unwrap();
        assert_eq!(inv2["discount_minor"], 1000);
        assert_eq!(inv2["tax_minor"], 950); // ₹4.50 on Curry + ₹5.00 on Water

        let (p_outbox, p_prints, p_sessions) = db.prune_stale_records(now + 40 * 86_400);
        assert_eq!(p_outbox, 0);
        assert_eq!(p_prints, 0);
        assert_eq!(p_sessions, 0);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn reusable_addon_validation_authoritative_price_and_open_price_guard() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-addon-test-{}", Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();
        let now = 1_800_000_000;

        db.save_catalog_bundle(&json!({
            "categories": [{ "id": "c1", "name": "Meals", "display_order": 1, "is_active": true, "version": 1 }],
            "addon_groups": [
                { "id": "ag_spice", "name": "Spice Level", "is_required": true, "max_choices": 1, "allow_repeat": false, "is_active": true, "version": 1 },
                { "id": "ag_top", "name": "Toppings", "is_required": false, "max_choices": 2, "allow_repeat": true, "is_active": true, "version": 1 }
            ],
            "addon_options": [
                { "id": "ao_mild", "addon_group_id": "ag_spice", "name": "Mild", "dietary_type": "VEG", "price_minor": 0, "is_default": true, "is_available": true, "is_active": true, "display_order": 1, "version": 1 },
                { "id": "ao_cheese", "addon_group_id": "ag_top", "name": "Extra Cheese", "dietary_type": "VEG", "price_minor": 4000, "is_default": false, "is_available": true, "is_active": true, "display_order": 1, "version": 1 }
            ],
            "menu_item_addon_groups": [
                { "id": "l1", "menu_item_id": "pizza1", "menu_item_variation_id": null, "addon_group_id": "ag_spice", "display_order": 1 },
                { "id": "l2", "menu_item_id": "pizza1", "menu_item_variation_id": "pv_lg", "addon_group_id": "ag_top", "display_order": 2 }
            ],
            "items": [
                { "id": "pizza1", "category_id": "c1", "category_name": "Meals", "name": "Farmhouse Pizza", "dietary_type": "VEG", "base_price_minor": 20000, "has_variations": true, "is_available": true, "is_active": true, "version": 1 },
                { "id": "open1", "category_id": "c1", "category_name": "Meals", "name": "Chef Special", "dietary_type": "VEG", "base_price_minor": 0, "is_open_price": true, "is_available": true, "is_active": true, "version": 1 }
            ],
            "menu_item_variations": [
                { "id": "pv_reg", "menu_item_id": "pizza1", "name": "Regular", "price_minor": 20000, "is_default": true, "is_available": true, "is_active": true, "display_order": 1, "version": 1 },
                { "id": "pv_lg", "menu_item_id": "pizza1", "name": "Large", "price_minor": 30000, "is_default": false, "is_available": true, "is_active": true, "display_order": 2, "version": 1 }
            ],
            "price_overrides": []
        })).unwrap();

        let ord = db.create_or_get_order(&CreateOrderInput {
            order_channel_code: "TAKEAWAY", table_id: None, customer_id: None, guest_name: "", guest_phone: "",
            delivery_address: "", hold: false, actor_name: "Cashier", now_ts: now,
        }).unwrap();
        let ord_id = ord["id"].as_str().unwrap();

        // Missing required dish-wide group fails
        assert!(db.add_order_item(&AddOrderItemInput {
            order_id: ord_id, item_id: "pizza1", variation_id: Some("pv_reg"), open_price_minor: None,
            quantity_thousandths: 1000, modifiers: &json!([]), note: "", now_ts: now,
        }).is_err());

        // Large-scoped toppings rejected on Regular
        assert!(db.add_order_item(&AddOrderItemInput {
            order_id: ord_id, item_id: "pizza1", variation_id: Some("pv_reg"), open_price_minor: None,
            quantity_thousandths: 1000,
            modifiers: &json!([{ "addon_option_id": "ao_mild" }, { "addon_option_id": "ao_cheese", "qty": 1 }]),
            note: "", now_ts: now,
        }).is_err());

        // Client tampers price_delta_minor -> bridge enforces authoritative 4000 * 2 = 8000
        let updated = db.add_order_item(&AddOrderItemInput {
            order_id: ord_id, item_id: "pizza1", variation_id: Some("pv_lg"), open_price_minor: None,
            quantity_thousandths: 1000,
            modifiers: &json!([{ "addon_option_id": "ao_mild" }, { "addon_option_id": "ao_cheese", "qty": 2, "price_delta_minor": 0 }]),
            note: "", now_ts: now,
        }).unwrap();
        assert_eq!(updated["items"][0]["unit_price_minor"], 38000);

        // Open price missing or negative fails
        assert!(db.add_order_item(&AddOrderItemInput {
            order_id: ord_id, item_id: "open1", variation_id: None, open_price_minor: None,
            quantity_thousandths: 1000, modifiers: &json!([]), note: "", now_ts: now,
        }).is_err());
        assert!(db.add_order_item(&AddOrderItemInput {
            order_id: ord_id, item_id: "open1", variation_id: None, open_price_minor: Some(-500),
            quantity_thousandths: 1000, modifiers: &json!([]), note: "", now_ts: now,
        }).is_err());

        // Valid open price succeeds
        let updated = db.add_order_item(&AddOrderItemInput {
            order_id: ord_id, item_id: "open1", variation_id: None, open_price_minor: Some(45000),
            quantity_thousandths: 1000, modifiers: &json!([]), note: "", now_ts: now,
        }).unwrap();
        assert_eq!(updated["items"][1]["unit_price_minor"], 45000);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn table_sessions_decoupled_from_orders_and_survive_floorplan_sync() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava_ts_{}", new_uuid()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db = LocalDb::open(&tmp_dir.join("pos.sqlite")).unwrap();
        let now = 1_750_000_000_i64;

        db.conn().execute(
            "INSERT INTO floor_sections (id, outlet_id, name, display_order) VALUES ('s1', 'o1', 'Main', 1)",
            [],
        ).unwrap();
        db.conn().execute(
            "INSERT INTO dining_tables (id, outlet_id, section_id, table_code, seat_capacity, display_order) VALUES ('t1', 'o1', 's1', 'T1', 4, 1), ('t2', 'o1', 's1', 'T2', 4, 2)",
            [],
        ).unwrap();
        db.conn().execute("INSERT INTO menu_categories (id, name, display_order) VALUES ('c1', 'Food', 1)", []).unwrap();
        db.conn().execute(
            "INSERT INTO menu_items (id, category_id, category_name, name, base_price_minor) VALUES ('i1', 'c1', 'Food', 'Masala Dosa', 12000)",
            [],
        ).unwrap();

        // 1. Seat guest on T1 -> table_sessions created, NO order row created!
        let seated = db.seat_table(&SeatTableInput {
            table_id: "t1",
            customer_id: None,
            guest_name: "Meera Shah",
            guest_phone: "9876500001",
            party_size: 3,
            waiter_name: "Kiran",
            notes: "Window seat",
            now_ts: now,
        }).unwrap();
        assert_eq!(seated["guest_name"], "Meera Shah");
        assert!(seated["active_order_id"].is_null());
        let state = db.pos_overview_state();
        assert_eq!(state["orders"].as_array().unwrap().len(), 0);
        assert_eq!(state["table_sessions"].as_array().unwrap().len(), 1);

        // 2. Simulate cloud floorplan refresh deleting & re-inserting dining_tables -> session survives!
        db.conn().execute("DELETE FROM dining_tables", []).unwrap();
        db.conn().execute(
            "INSERT INTO dining_tables (id, outlet_id, section_id, table_code, seat_capacity, display_order) VALUES ('t1', 'o1', 's1', 'T1', 4, 1), ('t2', 'o1', 's1', 'T2', 4, 2)",
            [],
        ).unwrap();
        assert_eq!(db.list_table_sessions().len(), 1);

        // 3. Move seated-only session T1 -> T2
        db.move_table_session("t1", "t2", now + 10).unwrap();
        let sessions = db.list_table_sessions();
        assert_eq!(sessions[0]["table_id"], "t2");

        // 4. Lazy order creation inherits guest info & links active_order_id
        let ord = db.create_or_get_order(&CreateOrderInput {
            order_channel_code: "DINE_IN",
            table_id: Some("t2"),
            customer_id: None,
            guest_name: "",
            guest_phone: "",
            delivery_address: "",
            hold: false,
            actor_name: "Cashier",
            now_ts: now + 20,
        }).unwrap();
        assert_eq!(ord["guest_name"], "Meera Shah");
        assert_eq!(ord["guest_phone"], "9876500001");
        assert_eq!(ord["notes"], "Window seat");
        let ord_id = ord["id"].as_str().unwrap().to_string();
        assert_eq!(db.list_table_sessions()[0]["active_order_id"], ord_id);

        // 5. Cannot release a table that now has an active order
        assert!(db.release_table("t2").is_err());

        // 6. Add item, fire KOT, bill, settle -> session is automatically cleared!
        db.add_order_item(&AddOrderItemInput {
            order_id: &ord_id, item_id: "i1", variation_id: None, open_price_minor: None,
            quantity_thousandths: 1000, modifiers: &json!([]), note: "", now_ts: now + 30,
        }).unwrap();
        // Billing with STAGED items must be blocked
        assert!(db.generate_bill(&ord_id, "Cashier", now + 35).is_err());
        db.fire_kot(&ord_id, "Cashier", now + 36).unwrap();
        let bill = db.generate_bill(&ord_id, "Cashier", now + 40).unwrap();
        let inv_id = bill["invoice_id"].as_str().unwrap();
        let total = bill["order"]["invoices"][0]["grand_total_minor"].as_i64().unwrap();
        db.settle_invoice(&SettleInvoiceInput {
            invoice_id: inv_id, customer_id: None, supply_type: "B2C", buyer_gstin: None,
            tenders: &[TenderInput { tender_type: "CASH".into(), amount_minor: total, tendered_minor: Some(total), tip_minor: 0, psp_ref: None, customer_id: None }],
            actor_name: "Cashier", now_ts: now + 50,
        }).unwrap();
        assert!(db.list_table_sessions().is_empty());

        // 7. Seat & release without ever creating an order
        db.seat_table(&SeatTableInput {
            table_id: "t1", customer_id: None, guest_name: "Walk-in", guest_phone: "",
            party_size: 2, waiter_name: "", notes: "", now_ts: now + 60,
        }).unwrap();
        assert!(db.release_table("t1").is_ok());
        assert!(db.list_table_sessions().is_empty());
        assert_eq!(db.pos_overview_state()["orders"].as_array().unwrap().len(), 1);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn estimate_charges_packing_gst_zone_filter_and_waiver_audit() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-chg-test-{}", Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();
        let now = 1_800_000_000;

        db.save_settings_bundle(
            &json!({
                "outlet_settings": {
                    "gst_registration_type": "REGULAR",
                    "tax_pricing_mode": "EXCLUSIVE",
                    "rounding_mode": "NEAREST_RUPEE",
                    "custom_charges": [
                        {
                            "id": "chg_lounge",
                            "label": "Lounge Contribution",
                            "rate_type": "PERCENT_BPS",
                            "rate_value": 500,
                            "channels": ["DINE_IN"],
                            "section_ids": ["s2"],
                            "is_voluntary": true,
                            "is_taxable": false,
                            "default_applied": true,
                            "is_active": true
                        }
                    ]
                }
            }),
            now,
        )
        .unwrap();

        db.save_tables_bundle(&json!({
            "sections": [
                { "id": "s1", "outlet_id": "o1", "name": "Main", "display_order": 1, "is_active": true, "version": 1 },
                { "id": "s2", "outlet_id": "o1", "name": "Lounge", "display_order": 2, "is_active": true, "version": 1 }
            ],
            "tables": [
                { "id": "t1", "outlet_id": "o1", "section_id": "s1", "table_code": "T1", "seat_capacity": 4, "display_order": 1, "is_active": true, "version": 1 },
                { "id": "t2", "outlet_id": "o1", "section_id": "s2", "table_code": "L1", "seat_capacity": 4, "display_order": 2, "is_active": true, "version": 1 }
            ]
        }))
        .unwrap();

        db.save_catalog_bundle(&json!({
            "categories": [{ "id": "c1", "name": "Mains", "display_order": 1, "is_active": true, "version": 1 }],
            "items": [{
                "id": "i1", "category_id": "c1", "category_name": "Mains", "name": "Dal Makhani",
                "short_code": "10", "dietary_type": "VEG", "base_price_minor": 40000,
                "packing_charge_minor": 3000, "packing_charge_mode": "FLAT",
                "tax_rate_bps": 500, "is_tax_inclusive": false,
                "kitchen_station": "KITCHEN", "has_variations": false, "is_available": true,
                "is_active": true, "version": 1
            }],
            "menu_item_variations": [],
            "menu_item_addon_groups": [],
            "menu_item_addon_options": []
        }))
        .unwrap();

        // 1. Takeaway packing charge MUST be taxed at principal food GST rate (5% on ₹30 = ₹1.50 = 150 minor)
        let tw = db.create_or_get_order(&CreateOrderInput {
            order_channel_code: "TAKEAWAY", table_id: None, customer_id: None,
            guest_name: "Guest", guest_phone: "", delivery_address: "", hold: false,
            actor_name: "Cashier", now_ts: now,
        }).unwrap();
        let tw_id = tw["id"].as_str().unwrap();
        db.add_order_item(&AddOrderItemInput {
            order_id: tw_id, item_id: "i1", variation_id: None, open_price_minor: None,
            quantity_thousandths: 1000, modifiers: &json!([]), note: "", now_ts: now + 1,
        }).unwrap();
        db.fire_kot(tw_id, "Cashier", now + 2).unwrap();
        let tw_est = db.preview_estimate(tw_id, now + 3).unwrap();
        assert_eq!(tw_est["subtotal_minor"], 40000);
        assert_eq!(tw_est["charges_minor"], 3000);
        // 5% of (40000 + 3000) = 2150 minor (2000 food + 150 packing)
        assert_eq!(tw_est["tax_minor"], 2150);
        assert_eq!(tw_est["charges_breakdown"][0]["label"], "Packing Charge");
        assert_eq!(tw_est["charges_breakdown"][0]["tax_minor"], 150);
        assert!(tw_est["available_charges"].as_array().unwrap().is_empty());

        // 2. Dine-in Zone filter: t1 (s1) does NOT see chg_lounge; t2 (s2) sees it, NOT auto-applied!
        let d1 = db.create_or_get_order(&CreateOrderInput {
            order_channel_code: "DINE_IN", table_id: Some("t1"), customer_id: None,
            guest_name: "", guest_phone: "", delivery_address: "", hold: false,
            actor_name: "Cashier", now_ts: now + 4,
        }).unwrap();
        let d1_id = d1["id"].as_str().unwrap();
        db.add_order_item(&AddOrderItemInput {
            order_id: d1_id, item_id: "i1", variation_id: None, open_price_minor: None,
            quantity_thousandths: 1000, modifiers: &json!([]), note: "", now_ts: now + 5,
        }).unwrap();
        assert!(db.preview_estimate(d1_id, now + 6).unwrap()["available_charges"].as_array().unwrap().is_empty());

        let d2 = db.create_or_get_order(&CreateOrderInput {
            order_channel_code: "DINE_IN", table_id: Some("t2"), customer_id: None,
            guest_name: "", guest_phone: "", delivery_address: "", hold: false,
            actor_name: "Cashier", now_ts: now + 7,
        }).unwrap();
        let d2_id = d2["id"].as_str().unwrap();
        db.add_order_item(&AddOrderItemInput {
            order_id: d2_id, item_id: "i1", variation_id: None, open_price_minor: None,
            quantity_thousandths: 1000, modifiers: &json!([]), note: "", now_ts: now + 8,
        }).unwrap();
        db.fire_kot(d2_id, "Cashier", now + 9).unwrap();

        let d2_est0 = db.preview_estimate(d2_id, now + 10).unwrap();
        assert_eq!(d2_est0["charges_minor"], 0); // voluntary never auto-applied even if template tampered!
        assert_eq!(d2_est0["available_charges"][0]["label"], "Lounge Contribution");

        // Opt in Lounge Contribution (5% of 40000 = 2000 minor, 0% GST!)
        let opted = db.update_check_charges(
            d2_id,
            billing::CheckChargeMutation::ToggleOutletCharge {
                charge_id: "chg_lounge",
                applied: true,
                reason: "",
            },
            "Cashier",
            None,
            now + 11,
        ).unwrap();
        assert_eq!(opted["estimate"]["charges_minor"], 2000);
        assert_eq!(opted["estimate"]["tax_minor"], 2000); // 5% of food only (40000 -> 2000)

        // Print estimate twice: NO invoice created, reprint logged!
        let p1 = db.print_estimate_thermal(d2_id, "Cashier", now + 12).unwrap();
        let p2 = db.print_estimate_thermal(d2_id, "Cashier", now + 13).unwrap();
        assert_eq!(p1["estimate"]["estimate_print_count"], 1);
        assert_eq!(p2["estimate"]["estimate_print_count"], 2);
        assert!(db.list_invoices().is_empty());

        // Remove optional charge with reason -> logs CHARGE_WAIVED, discount stays 0!
        let waived = db.update_check_charges(
            d2_id,
            billing::CheckChargeMutation::ToggleOutletCharge {
                charge_id: "chg_lounge",
                applied: false,
                reason: "Guest declined",
            },
            "Manager",
            None,
            now + 14,
        ).unwrap();
        assert_eq!(waived["estimate"]["charges_minor"], 0);
        assert_eq!(waived["estimate"]["discount_minor"], 0);

        let conn = db.conn();
        let waived_cnt: i64 = conn.query_row(
            "SELECT COUNT(*) FROM pos_audit_logs WHERE action = 'CHARGE_WAIVED'",
            [],
            |r| r.get(0),
        ).unwrap();
        let reprint_cnt: i64 = conn.query_row(
            "SELECT COUNT(*) FROM pos_audit_logs WHERE action = 'ESTIMATE_REPRINTED'",
            [],
            |r| r.get(0),
        ).unwrap();
        drop(conn);
        assert_eq!(waived_cnt, 1);
        assert_eq!(reprint_cnt, 1);

        // Verify ESC/POS estimate formats custom label cleanly with Optional suffix
        let (txt, _) = crate::escpos::format_estimate_escpos(&crate::escpos::EstimatePrintContext {
            estimate: &opted["estimate"],
            trade_name: "Test Kitchen",
            legal_name: "Test Kitchen",
            address_line1: "MG Road",
            city: "Bengaluru",
            gstin: Some("29ABCDE1234F1Z5"),
            fssai: None,
            phone: "9999999999",
            header: "",
            footer: "",
            show_hsn: false,
            paper_width_mm: 80,
        });
        assert!(txt.contains("ESTIMATE / GUEST CHECK"));
        assert!(txt.contains("Lounge Contribution (Optional)"));
        assert!(!txt.contains("Service Charge"));

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn reclassifies_inter_state_b2b_tax_to_igst() {
        assert!(validate_indian_gstin("29ABCDE1234F1Z5").is_ok());
        assert!(validate_indian_gstin("BAD").is_err());

        let intra = r#"[{"code":"CGST","name":"CGST 2.5%","rate_bps":250,"taxable_minor":10000,"amount_minor":250},{"code":"SGST","name":"SGST 2.5%","rate_bps":250,"taxable_minor":10000,"amount_minor":250}]"#;
        // Same state -> unchanged
        let same = reclassify_tax_breakdown_for_supply(intra, Some("29"), Some("29ABCDE1234F1Z5"), "B2B");
        assert!(same.contains("CGST"));
        assert!(same.contains("SGST"));
        // Inter-state -> IGST 5%
        let inter = reclassify_tax_breakdown_for_supply(intra, Some("29"), Some("27ABCDE1234F1Z5"), "B2B");
        let parsed: Value = serde_json::from_str(&inter).unwrap();
        assert_eq!(parsed.as_array().unwrap().len(), 1);
        assert_eq!(parsed[0]["code"], "IGST");
        assert_eq!(parsed[0]["rate_bps"], 500);
        assert_eq!(parsed[0]["taxable_minor"], 10000);
        assert_eq!(parsed[0]["amount_minor"], 500);
    }
}
