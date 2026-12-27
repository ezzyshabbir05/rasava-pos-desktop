use anyhow::{anyhow, Result};
use rusqlite::params;
use serde_json::{json, Value};

use super::{
    calc_line_minor, india_fy_code, load_customer_snapshot_tx, load_invoice_snapshot_tx,
    load_order_detail_tx, next_seq, record_pos_audit_tx, resolve_outlet_tax_config,
    snapshot_order_to_outbox, total_tax_bps, AuditEventInput, SettleInvoiceInput,
};
use crate::db::{enqueue_outbox_tx, new_uuid, LocalDb};

struct UnbilledLineRow {
    id: String,
    item_name: String,
    variation_name: Option<String>,
    unit_price_minor: i64,
    packing_charge_minor: i64,
    container_charge_mode: String,
    qty_thousandths: i64,
    invoiced_qty_th: i64,
    tax_group_id: Option<String>,
    tax_inclusive_override: Option<bool>,
    is_discountable: bool,
    is_complimentary: bool,
    modifiers_json: String,
}

struct ChosenBillLine {
    id: String,
    item_name: String,
    variation_name: Option<String>,
    unit_price_minor: i64,
    packing_charge_minor: i64,
    container_charge_mode: String,
    qty_thousandths: i64,
    tax_group_id: Option<String>,
    tax_inclusive_override: Option<bool>,
    is_discountable: bool,
    is_complimentary: bool,
    modifiers_json: String,
}

impl LocalDb {
    pub fn generate_bill(
        &self,
        order_id: &str,
        split_items: Option<&[(String, i64)]>,
        split_label: Option<&str>,
        actor_name: &str,
        now_ts: i64,
    ) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        let (discount_total, customer_id, table_id, channel_code): (i64, Option<String>, Option<String>, String) = tx
            .query_row("SELECT discount_minor, customer_id, table_id, channel_code FROM orders WHERE id = ?1", params![order_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .map_err(|_| anyhow!("Order not found"))?;

        let (gst_type, pricing_mode, round_mode, tax_groups) = resolve_outlet_tax_config(&tx);
        let is_gst = gst_type != "UNREGISTERED";
        let inv_type = if is_gst { "TAX_INVOICE" } else { "BILL_OF_SUPPLY" };
        let prefix = if is_gst { "INV" } else { "BOS" };

        let sc_bps: i64 = if let Some(tid) = table_id.as_deref() {
            tx.query_row(
                "SELECT CASE WHEN s.service_charge_enabled != 0 THEN s.service_charge_bps ELSE 0 END FROM dining_tables t JOIN floor_sections s ON s.id = t.section_id WHERE t.id = ?1",
                params![tid],
                |r| r.get(0),
            )
            .unwrap_or(0)
        } else {
            0
        };

        let mut stmt = tx.prepare(
            "SELECT id, item_name, variation_name, unit_price_minor, packing_charge_minor, container_charge_mode, qty_thousandths, invoiced_qty_th, tax_group_id, tax_inclusive_override, is_discountable, is_complimentary, modifiers_json FROM order_items WHERE order_id = ?1 AND kot_status != 'VOID' AND qty_thousandths > invoiced_qty_th ORDER BY created_at ASC",
        )?;
        let unbilled: Vec<UnbilledLineRow> = stmt
            .query_map(params![order_id], |r| {
                let tax_inc: Option<i64> = r.get(9)?;
                Ok(UnbilledLineRow {
                    id: r.get(0)?,
                    item_name: r.get(1)?,
                    variation_name: r.get(2)?,
                    unit_price_minor: r.get(3)?,
                    packing_charge_minor: r.get(4)?,
                    container_charge_mode: r.get(5)?,
                    qty_thousandths: r.get(6)?,
                    invoiced_qty_th: r.get(7)?,
                    tax_group_id: r.get(8)?,
                    tax_inclusive_override: tax_inc.map(|v| v != 0),
                    is_discountable: r.get::<_, i64>(10)? != 0,
                    is_complimentary: r.get::<_, i64>(11)? != 0,
                    modifiers_json: r.get(12)?,
                })
            })?
            .filter_map(|r| r.ok())
            .collect();
        drop(stmt);

        if unbilled.is_empty() {
            return Err(anyhow!("All active items are already billed"));
        }

        let mut chosen: Vec<ChosenBillLine> = Vec::new();
        if let Some(specs) = split_items {
            for (oid, req_qty) in specs {
                if let Some(row) = unbilled.iter().find(|r| &r.id == oid) {
                    let take = (*req_qty).clamp(0, row.qty_thousandths - row.invoiced_qty_th);
                    if take > 0 {
                        chosen.push(ChosenBillLine {
                            id: row.id.clone(),
                            item_name: row.item_name.clone(),
                            variation_name: row.variation_name.clone(),
                            unit_price_minor: row.unit_price_minor,
                            packing_charge_minor: row.packing_charge_minor,
                            container_charge_mode: row.container_charge_mode.clone(),
                            qty_thousandths: take,
                            tax_group_id: row.tax_group_id.clone(),
                            tax_inclusive_override: row.tax_inclusive_override,
                            is_discountable: row.is_discountable,
                            is_complimentary: row.is_complimentary,
                            modifiers_json: row.modifiers_json.clone(),
                        });
                    }
                }
            }
        } else {
            for row in &unbilled {
                chosen.push(ChosenBillLine {
                    id: row.id.clone(),
                    item_name: row.item_name.clone(),
                    variation_name: row.variation_name.clone(),
                    unit_price_minor: row.unit_price_minor,
                    packing_charge_minor: row.packing_charge_minor,
                    container_charge_mode: row.container_charge_mode.clone(),
                    qty_thousandths: row.qty_thousandths - row.invoiced_qty_th,
                    tax_group_id: row.tax_group_id.clone(),
                    tax_inclusive_override: row.tax_inclusive_override,
                    is_discountable: row.is_discountable,
                    is_complimentary: row.is_complimentary,
                    modifiers_json: row.modifiers_json.clone(),
                });
            }
        }
        if chosen.is_empty() {
            return Err(anyhow!("Select at least one item to bill"));
        }

        let mut subtotal = 0i64;
        let mut discountable_subtotal = 0i64;
        let mut packing_total = 0i64;
        let mut lines = Vec::new();
        let mut tax_buckets: std::collections::BTreeMap<(String, String, i64), i64> = std::collections::BTreeMap::new();
        let mut raw_tax_excl_total = 0i64;
        let mut raw_tax_total = 0i64;
        let charge_packing = !channel_code.eq_ignore_ascii_case("DINE_IN");

        for line in &chosen {
            let line_amt = calc_line_minor(line.unit_price_minor, line.qty_thousandths, line.is_complimentary);
            subtotal += line_amt;
            if line.is_discountable && !line.is_complimentary {
                discountable_subtotal += line_amt;
            }
            if charge_packing && !line.is_complimentary && line.packing_charge_minor > 0 {
                packing_total += if line.container_charge_mode.eq_ignore_ascii_case("FLAT") {
                    line.packing_charge_minor
                } else {
                    calc_line_minor(line.packing_charge_minor, line.qty_thousandths, false)
                };
            }
            let (bps, comps) = total_tax_bps(&tax_groups, line.tax_group_id.as_deref());
            let display_name = match &line.variation_name {
                Some(v) if !v.is_empty() => format!("{} ({v})", line.item_name),
                _ => line.item_name.clone(),
            };
            let line_inclusive = line
                .tax_inclusive_override
                .unwrap_or_else(|| pricing_mode == "INCLUSIVE");
            lines.push(json!({
                "order_item_id": line.id,
                "item_name": display_name,
                "variation_name": line.variation_name,
                "unit_price_minor": line.unit_price_minor,
                "qty_thousandths": line.qty_thousandths,
                "amount_minor": line_amt,
                "is_complimentary": line.is_complimentary,
                "tax_rate_bps": bps,
                "modifiers_json": serde_json::from_str::<Value>(&line.modifiers_json).unwrap_or_else(|_| json!([])),
            }));
            if is_gst && !line.is_complimentary && bps > 0 && line_amt > 0 {
                let line_tax = if line_inclusive {
                    line_amt - ((line_amt * 10_000) / (10_000 + bps))
                } else {
                    let t = (line_amt * bps + 5_000) / 10_000;
                    raw_tax_excl_total += t;
                    t
                };
                raw_tax_total += line_tax;
                for (code, cname, cbps) in comps {
                    let share = (line_tax * cbps + bps / 2) / bps;
                    *tax_buckets.entry((code, cname, cbps)).or_insert(0) += share;
                }
            }
        }

        let applied_discount = if split_items.is_some() {
            0
        } else {
            discount_total.min(discountable_subtotal)
        };
        let after_disc = (subtotal - applied_discount).max(0);
        let service_charge_minor = if sc_bps > 0 { (after_disc * sc_bps + 5_000) / 10_000 } else { 0 };
        let charges_minor = service_charge_minor + packing_total;
        let scaled_excl_tax = if is_gst && subtotal > 0 && applied_discount > 0 {
            (raw_tax_excl_total * after_disc + subtotal / 2) / subtotal
        } else {
            raw_tax_excl_total
        };
        let tax_minor = if is_gst && pricing_mode != "INCLUSIVE" && subtotal > 0 && applied_discount > 0 {
            (raw_tax_total * after_disc + subtotal / 2) / subtotal
        } else {
            raw_tax_total
        };
        let pre_round = after_disc + charges_minor + scaled_excl_tax;
        let grand_total = if round_mode == "NEAREST_1" {
            ((pre_round + 50) / 100) * 100
        } else {
            pre_round
        };
        let round_off = grand_total - pre_round;
        let tax_breakdown: Vec<Value> = tax_buckets
            .into_iter()
            .map(|((code, name, rate_bps), amount_minor)| json!({ "code": code, "name": name, "rate_bps": rate_bps, "amount_minor": amount_minor }))
            .collect();

        let fy = india_fy_code(now_ts);
        let seq = next_seq(&tx, &format!("inv:{prefix}:{fy}"))?;
        let inv_number = format!("{prefix}-{fy}-{seq:04}");
        let inv_id = new_uuid();
        let split_group_id = if split_items.is_some() { Some(order_id.to_string()) } else { None };

        tx.execute(
            "INSERT INTO invoices (id, order_id, invoice_number, invoice_type, split_group_id, split_label, subtotal_minor, discount_minor, charges_minor, tax_minor, round_off_minor, grand_total_minor, paid_minor, refunded_minor, tax_breakdown_json, lines_json, status, supply_type, customer_id, reprint_count, original_printed_at, created_by_name, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0, 0, ?13, ?14, 'UNPAID', 'B2C', ?15, 0, NULL, ?16, ?17)",
            params![
                inv_id, order_id, inv_number, inv_type, split_group_id, split_label,
                subtotal, applied_discount, charges_minor, tax_minor, round_off, grand_total,
                Value::Array(tax_breakdown).to_string(), Value::Array(lines).to_string(),
                customer_id, actor_name, now_ts,
            ],
        )?;

        for line in &chosen {
            tx.execute(
                "UPDATE order_items SET invoiced_qty_th = invoiced_qty_th + ?2, updated_at = ?3 WHERE id = ?1",
                params![line.id, line.qty_thousandths, now_ts],
            )?;
        }
        let still_unbilled: i64 = tx.query_row(
            "SELECT COUNT(*) FROM order_items WHERE order_id = ?1 AND kot_status != 'VOID' AND qty_thousandths > invoiced_qty_th",
            params![order_id],
            |r| r.get(0),
        )?;
        let status_sql = if still_unbilled == 0 {
            "UPDATE orders SET status = 'BILLED', charges_minor = charges_minor + ?2, updated_at = ?3 WHERE id = ?1"
        } else {
            "UPDATE orders SET charges_minor = charges_minor + ?2, updated_at = ?3 WHERE id = ?1"
        };
        tx.execute(status_sql, params![order_id, charges_minor, now_ts])?;

        let inv_snap = load_invoice_snapshot_tx(&tx, &inv_id)?;
        enqueue_outbox_tx(&tx, "INVOICE_RECORD", &inv_snap, now_ts)?;
        snapshot_order_to_outbox(&tx, order_id, now_ts)?;
        let out = load_order_detail_tx(&tx, order_id)?;
        tx.commit()?;
        Ok(json!({ "invoice_id": inv_id, "invoice_number": inv_number, "order": out }))
    }

    pub fn settle_invoice(&self, input: &SettleInvoiceInput<'_>) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        let (order_id, grand_total, already_paid, inv_status): (String, i64, i64, String) = tx
            .query_row(
                "SELECT order_id, grand_total_minor, paid_minor, status FROM invoices WHERE id = ?1",
                params![input.invoice_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .map_err(|_| anyhow!("Invoice not found"))?;
        if inv_status == "CANCELLED" {
            return Err(anyhow!("Cannot settle a cancelled invoice"));
        }

        let mut added_paid = 0i64;
        for t in input.tenders {
            if t.amount_minor <= 0 {
                continue;
            }
            let effective_cust = t.customer_id.as_deref().or(input.customer_id);
            if t.tender_type.eq_ignore_ascii_case("CREDIT") {
                let Some(cid) = effective_cust else {
                    return Err(anyhow!("Customer account is required for Credit / Khata payment"));
                };
                let (limit, bal, allowed, blocked): (i64, i64, i64, i64) = tx
                    .query_row(
                        "SELECT credit_limit_minor, credit_balance_minor, is_credit_allowed, is_blocked FROM customers WHERE id = ?1",
                        params![cid],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                    )
                    .map_err(|_| anyhow!("Customer not found"))?;
                if blocked != 0 {
                    return Err(anyhow!("Customer is blocked from credit"));
                }
                if allowed == 0 {
                    return Err(anyhow!("Credit is not enabled for this customer"));
                }
                if limit > 0 && bal + t.amount_minor > limit {
                    return Err(anyhow!("Payment exceeds customer credit limit"));
                }
                tx.execute(
                    "UPDATE customers SET credit_balance_minor = ?2, updated_at = ?3 WHERE id = ?1",
                    params![cid, bal + t.amount_minor, input.now_ts],
                )?;
                let ledger_id = new_uuid();
                tx.execute(
                    "INSERT INTO customer_ledger (id, customer_id, entry_type, amount_minor, reference_id, notes, created_by_name, created_at) VALUES (?1, ?2, 'DEBIT_SALE', ?3, ?4, ?5, ?6, ?7)",
                    params![ledger_id, cid, t.amount_minor, input.invoice_id, "Credit bill sale", input.actor_name, input.now_ts],
                )?;
                // Sync both customer profile snapshot and ledger entry for exact Cloud Khata parity.
                let cust_snap = load_customer_snapshot_tx(&tx, cid)?;
                enqueue_outbox_tx(&tx, "CUSTOMER_UPSERT", &cust_snap, input.now_ts)?;
                enqueue_outbox_tx(
                    &tx,
                    "CUSTOMER_LEDGER_ENTRY",
                    &json!({
                        "id": ledger_id, "customer_id": cid, "entry_type": "DEBIT_SALE",
                        "amount_minor": t.amount_minor, "reference_id": input.invoice_id,
                        "notes": "Credit bill sale", "created_by_name": input.actor_name, "created_at": input.now_ts,
                    }),
                    input.now_ts,
                )?;
            }

            let pay_id = new_uuid();
            tx.execute(
                "INSERT INTO payments (id, invoice_id, order_id, payment_type, tender_type, amount_minor, tendered_minor, tip_minor, psp_ref, customer_id, created_by_name, created_at) VALUES (?1, ?2, ?3, 'PAYMENT', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![pay_id, input.invoice_id, order_id, t.tender_type.to_ascii_uppercase(), t.amount_minor, t.tendered_minor, t.tip_minor.max(0), t.psp_ref, effective_cust, input.actor_name, input.now_ts],
            )?;
            enqueue_outbox_tx(
                &tx,
                "PAYMENT_RECORD",
                &json!({
                    "id": pay_id, "invoice_id": input.invoice_id, "order_id": order_id, "payment_type": "PAYMENT",
                    "tender_type": t.tender_type.to_ascii_uppercase(), "amount_minor": t.amount_minor,
                    "tendered_minor": t.tendered_minor, "tip_minor": t.tip_minor.max(0),
                    "psp_ref": t.psp_ref, "customer_id": effective_cust, "created_by_name": input.actor_name, "created_at": input.now_ts,
                }),
                input.now_ts,
            )?;
            added_paid += t.amount_minor;
        }

        let new_paid = already_paid + added_paid;
        let next_status = if new_paid >= grand_total { "PAID" } else if new_paid > 0 { "PARTIAL" } else { "UNPAID" };
        tx.execute(
            "UPDATE invoices SET paid_minor = ?2, status = ?3, supply_type = ?4, buyer_tax_id = COALESCE(?5, buyer_tax_id), customer_id = COALESCE(?6, customer_id) WHERE id = ?1",
            params![input.invoice_id, new_paid, next_status, input.supply_type, input.buyer_tax_id, input.customer_id],
        )?;

        let unpaid_invs: i64 = tx.query_row(
            "SELECT COUNT(*) FROM invoices WHERE order_id = ?1 AND status NOT IN ('PAID', 'CANCELLED')",
            params![order_id],
            |r| r.get(0),
        )?;
        let unbilled_items: i64 = tx.query_row(
            "SELECT COUNT(*) FROM order_items WHERE order_id = ?1 AND kot_status != 'VOID' AND qty_thousandths > invoiced_qty_th",
            params![order_id],
            |r| r.get(0),
        )?;
        if unpaid_invs == 0 && unbilled_items == 0 {
            tx.execute("UPDATE orders SET status = 'CLOSED', updated_at = ?2 WHERE id = ?1", params![order_id, input.now_ts])?;
        }

        let inv_snap = load_invoice_snapshot_tx(&tx, input.invoice_id)?;
        enqueue_outbox_tx(&tx, "INVOICE_RECORD", &inv_snap, input.now_ts)?;
        snapshot_order_to_outbox(&tx, &order_id, input.now_ts)?;
        let out = load_order_detail_tx(&tx, &order_id)?;
        tx.commit()?;
        Ok(out)
    }

    /// Distinguishes the customer's unwatermarked Original Copy (`original_printed_at` set, `reprint_count = 0`)
    /// from subsequent Duplicate Reprints (`reprint_count += 1`, logged in audit trail).
    pub fn increment_invoice_reprint(&self, invoice_id: &str, actor: &str, approver: Option<&str>, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let (inv_no, prev_printed, prev_count): (String, Option<i64>, i64) = tx.query_row(
            "SELECT invoice_number, original_printed_at, reprint_count FROM invoices WHERE id = ?1",
            params![invoice_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;

        let (is_reprint, next_count, next_printed_at) = if prev_printed.is_none() {
            tx.execute(
                "UPDATE invoices SET original_printed_at = ?2 WHERE id = ?1",
                params![invoice_id, now_ts],
            )?;
            (false, prev_count, now_ts)
        } else {
            let bumped = prev_count + 1;
            tx.execute(
                "UPDATE invoices SET reprint_count = ?2 WHERE id = ?1",
                params![invoice_id, bumped],
            )?;
            record_pos_audit_tx(
                &tx,
                AuditEventInput {
                    action: "REPRINT",
                    entity_type: "invoice",
                    entity_id: Some(invoice_id),
                    actor_name: actor,
                    approved_by_name: approver,
                    reason: &format!("Duplicate bill reprint #{bumped}"),
                    metadata: json!({ "invoice_number": inv_no, "reprint_count": bumped }),
                    now_ts,
                },
            )?;
            (true, bumped, prev_printed.unwrap_or(now_ts))
        };

        let inv_snap = load_invoice_snapshot_tx(&tx, invoice_id)?;
        enqueue_outbox_tx(&tx, "INVOICE_RECORD", &inv_snap, now_ts)?;
        tx.commit()?;
        Ok(json!({
            "invoice_id": invoice_id,
            "is_reprint": is_reprint,
            "reprint_count": next_count,
            "original_printed_at": next_printed_at,
        }))
    }

    /// Cancels an invoice and releases ONLY that invoice's `lines_json` quantities back to unbilled
    /// so sibling split bills on the same order stay intact.
    pub fn cancel_invoice(&self, invoice_id: &str, reason: &str, actor: &str, approver: Option<&str>, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let (order_id, inv_no, lines_raw): (String, String, String) = tx.query_row(
            "SELECT order_id, invoice_number, lines_json FROM invoices WHERE id = ?1",
            params![invoice_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        tx.execute("UPDATE invoices SET status = 'CANCELLED' WHERE id = ?1", params![invoice_id])?;

        if let Ok(lines) = serde_json::from_str::<Vec<Value>>(&lines_raw) {
            for ln in &lines {
                if let Some(oid) = ln.get("order_item_id").and_then(|v| v.as_str()) {
                    let qty_th = ln.get("qty_thousandths").and_then(|v| v.as_i64()).unwrap_or(0);
                    if qty_th > 0 {
                        tx.execute(
                            "UPDATE order_items SET invoiced_qty_th = MAX(0, invoiced_qty_th - ?2), updated_at = ?3 WHERE id = ?1",
                            params![oid, qty_th, now_ts],
                        )?;
                    }
                }
            }
        }
        tx.execute("UPDATE orders SET status = 'OPEN', updated_at = ?2 WHERE id = ?1", params![order_id, now_ts])?;

        record_pos_audit_tx(
            &tx,
            AuditEventInput {
                action: "CREDIT_NOTE",
                entity_type: "invoice",
                entity_id: Some(invoice_id),
                actor_name: actor,
                approved_by_name: approver,
                reason,
                metadata: json!({ "invoice_number": inv_no, "order_id": order_id }),
                now_ts,
            },
        )?;
        let inv_snap = load_invoice_snapshot_tx(&tx, invoice_id)?;
        enqueue_outbox_tx(&tx, "INVOICE_RECORD", &inv_snap, now_ts)?;
        snapshot_order_to_outbox(&tx, &order_id, now_ts)?;
        tx.commit()?;
        Ok(json!({ "ok": true, "invoice_id": invoice_id }))
    }

    pub fn list_invoices(&self) -> Vec<Value> {
        let conn = self.conn();
        conn.prepare(
            "SELECT i.id, i.order_id, o.order_number, o.table_code, o.channel_code, i.invoice_number, i.invoice_type, i.split_label, i.subtotal_minor, i.discount_minor, i.charges_minor, i.tax_minor, i.round_off_minor, i.grand_total_minor, i.paid_minor, i.tax_breakdown_json, i.lines_json, i.status, i.supply_type, i.reprint_count, i.original_printed_at, i.created_by_name, i.created_at FROM invoices i JOIN orders o ON o.id = i.order_id ORDER BY i.created_at DESC LIMIT 200",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| {
                let tb: String = r.get(15)?;
                let ln: String = r.get(16)?;
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "order_id": r.get::<_, String>(1)?,
                    "order_number": r.get::<_, String>(2)?,
                    "table_code": r.get::<_, Option<String>>(3)?,
                    "channel_code": r.get::<_, String>(4)?,
                    "invoice_number": r.get::<_, String>(5)?,
                    "invoice_type": r.get::<_, String>(6)?,
                    "split_label": r.get::<_, Option<String>>(7)?,
                    "subtotal_minor": r.get::<_, i64>(8)?,
                    "discount_minor": r.get::<_, i64>(9)?,
                    "charges_minor": r.get::<_, i64>(10)?,
                    "tax_minor": r.get::<_, i64>(11)?,
                    "round_off_minor": r.get::<_, i64>(12)?,
                    "grand_total_minor": r.get::<_, i64>(13)?,
                    "paid_minor": r.get::<_, i64>(14)?,
                    "tax_breakdown_json": serde_json::from_str::<Value>(&tb).unwrap_or_else(|_| json!([])),
                    "lines_json": serde_json::from_str::<Value>(&ln).unwrap_or_else(|_| json!([])),
                    "status": r.get::<_, String>(17)?,
                    "supply_type": r.get::<_, String>(18)?,
                    "reprint_count": r.get::<_, i64>(19)?,
                    "original_printed_at": r.get::<_, Option<i64>>(20)?,
                    "created_by_name": r.get::<_, String>(21)?,
                    "created_at": r.get::<_, i64>(22)?,
                }))
            })
            .ok()
            .map(|rows| rows.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default()
    }
}
