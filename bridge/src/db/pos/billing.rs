use anyhow::{anyhow, Result};
use rusqlite::params;
use serde_json::{json, Value};

use super::{
    build_seller_tax_snapshot_tx, calc_line_minor, india_fy_code, ist_date_string,
    load_customer_snapshot_tx, load_invoice_snapshot_tx, load_order_detail_tx,
    load_synced_tax_and_rules, next_seq, record_pos_audit_tx, resolve_outlet_tax_config,
    resolve_registration_rule, resolve_rounding_step_minor, round_grand_total_step,
    snapshot_order_to_outbox, split_tax_with_slabs, AuditEventInput, SettleInvoiceInput,
};
use crate::db::{enqueue_outbox_tx, new_uuid, LocalDb};

struct UnbilledLineRow {
    id: String,
    item_name: String,
    variation_name: Option<String>,
    unit_price_minor: i64,
    packing_charge_minor: i64,
    packing_charge_mode: String,
    quantity_thousandths: i64,
    invoiced_quantity_thousandths: i64,
    tax_rate_bps: i64,
    is_tax_inclusive: Option<bool>,
    is_discountable: bool,
    is_complimentary: bool,
    selected_modifiers: String,
}

struct ChosenBillLine {
    id: String,
    item_name: String,
    variation_name: Option<String>,
    unit_price_minor: i64,
    packing_charge_minor: i64,
    packing_charge_mode: String,
    quantity_thousandths: i64,
    tax_rate_bps: i64,
    is_tax_inclusive: Option<bool>,
    is_discountable: bool,
    is_complimentary: bool,
    selected_modifiers: String,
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

        let (discount_total, customer_id, table_id, order_channel_code): (i64, Option<String>, Option<String>, String) = tx
            .query_row("SELECT discount_minor, customer_id, table_id, order_channel_code FROM orders WHERE id = ?1", params![order_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .map_err(|_| anyhow!("Order not found"))?;

        let (gst_type, pricing_mode, round_mode) = resolve_outlet_tax_config(&tx);
        let (tax_slabs, platform_rules) = load_synced_tax_and_rules(&tx);
        let (is_gst, inv_type_s, prefix_s) = resolve_registration_rule(&platform_rules, &gst_type);
        let inv_type = inv_type_s.as_str();
        let prefix = prefix_s.as_str();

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
            "SELECT id, item_name, variation_name, unit_price_minor, packing_charge_minor, packing_charge_mode, quantity_thousandths, invoiced_quantity_thousandths, tax_rate_bps, is_tax_inclusive, is_discountable, is_complimentary, selected_modifiers FROM order_items WHERE order_id = ?1 AND kitchen_status != 'VOID' AND quantity_thousandths > invoiced_quantity_thousandths ORDER BY created_at ASC",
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
                    packing_charge_mode: r.get(5)?,
                    quantity_thousandths: r.get(6)?,
                    invoiced_quantity_thousandths: r.get(7)?,
                    tax_rate_bps: r.get(8)?,
                    is_tax_inclusive: tax_inc.map(|v| v != 0),
                    is_discountable: r.get::<_, i64>(10)? != 0,
                    is_complimentary: r.get::<_, i64>(11)? != 0,
                    selected_modifiers: r.get(12)?,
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
                    let take = (*req_qty).clamp(0, row.quantity_thousandths - row.invoiced_quantity_thousandths);
                    if take > 0 {
                        chosen.push(ChosenBillLine {
                            id: row.id.clone(),
                            item_name: row.item_name.clone(),
                            variation_name: row.variation_name.clone(),
                            unit_price_minor: row.unit_price_minor,
                            packing_charge_minor: row.packing_charge_minor,
                            packing_charge_mode: row.packing_charge_mode.clone(),
                            quantity_thousandths: take,
                            tax_rate_bps: row.tax_rate_bps,
                            is_tax_inclusive: row.is_tax_inclusive,
                            is_discountable: row.is_discountable,
                            is_complimentary: row.is_complimentary,
                            selected_modifiers: row.selected_modifiers.clone(),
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
                    packing_charge_mode: row.packing_charge_mode.clone(),
                    quantity_thousandths: row.quantity_thousandths - row.invoiced_quantity_thousandths,
                    tax_rate_bps: row.tax_rate_bps,
                    is_tax_inclusive: row.is_tax_inclusive,
                    is_discountable: row.is_discountable,
                    is_complimentary: row.is_complimentary,
                    selected_modifiers: row.selected_modifiers.clone(),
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
        let mut taxable_lines: Vec<(bool, bool, i64, i64)> = Vec::new();
        let charge_packing = !order_channel_code.eq_ignore_ascii_case("DINE_IN");

        for line in &chosen {
            if line.unit_price_minor < 0 {
                return Err(anyhow!("Invalid negative unit price for {}", line.item_name));
            }
            let line_amt = calc_line_minor(line.unit_price_minor, line.quantity_thousandths, line.is_complimentary);
            subtotal += line_amt;
            if line.is_discountable && !line.is_complimentary {
                discountable_subtotal += line_amt;
            }
            if charge_packing && !line.is_complimentary && line.packing_charge_minor > 0 {
                packing_total += if line.packing_charge_mode.eq_ignore_ascii_case("FLAT") {
                    line.packing_charge_minor
                } else {
                    calc_line_minor(line.packing_charge_minor, line.quantity_thousandths, false)
                };
            }
            let bps = if is_gst { line.tax_rate_bps } else { 0 };
            let display_name = match &line.variation_name {
                Some(v) if !v.is_empty() => format!("{} ({v})", line.item_name),
                _ => line.item_name.clone(),
            };
            let line_inclusive = line
                .is_tax_inclusive
                .unwrap_or_else(|| pricing_mode == "INCLUSIVE");
            lines.push(json!({
                "order_item_id": line.id,
                "item_name": display_name,
                "variation_name": line.variation_name,
                "unit_price_minor": line.unit_price_minor,
                "quantity_thousandths": line.quantity_thousandths,
                "amount_minor": line_amt,
                "is_complimentary": line.is_complimentary,
                "tax_rate_bps": bps,
                "selected_modifiers": serde_json::from_str::<Value>(&line.selected_modifiers).unwrap_or_else(|_| json!([])),
            }));
            if is_gst && !line.is_complimentary && bps > 0 && line_amt > 0 {
                taxable_lines.push((line_inclusive, line.is_discountable, line_amt, bps));
            }
        }

        // Allocate remaining order-level discount across full or split bills without double-discounting.
        let already_discounted: i64 = tx
            .query_row(
                "SELECT COALESCE(SUM(discount_minor), 0) FROM invoices WHERE order_id = ?1 AND status != 'CANCELLED'",
                params![order_id],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let remaining_discount = (discount_total - already_discounted).max(0);
        let applied_discount = if split_items.is_some() {
            let remaining_order_discountable: i64 = unbilled
                .iter()
                .filter(|r| r.is_discountable && !r.is_complimentary)
                .map(|r| calc_line_minor(r.unit_price_minor, r.quantity_thousandths - r.invoiced_quantity_thousandths, false))
                .sum();
            if remaining_discount > 0 && remaining_order_discountable > 0 && discountable_subtotal > 0 {
                ((remaining_discount * discountable_subtotal + remaining_order_discountable / 2) / remaining_order_discountable)
                    .min(remaining_discount)
                    .min(discountable_subtotal)
            } else {
                0
            }
        } else {
            remaining_discount.min(discountable_subtotal)
        };

        // Compute per-line tax after discount allocation using effective-dated synced slabs.
        let bill_date_ist = ist_date_string(now_ts);
        let mut tax_regime = "GST".to_string();
        let mut tax_buckets: std::collections::BTreeMap<(String, String, i64), i64> = std::collections::BTreeMap::new();
        let mut excl_tax_total = 0i64;
        let mut tax_minor = 0i64;
        for (line_inclusive, is_disc, line_amt, bps) in taxable_lines {
            let taxable_base = if is_disc && applied_discount > 0 && discountable_subtotal > 0 {
                let line_disc = (applied_discount * line_amt + discountable_subtotal / 2) / discountable_subtotal;
                (line_amt - line_disc).max(0)
            } else {
                line_amt
            };
            if taxable_base <= 0 {
                continue;
            }
            let line_tax = if line_inclusive {
                taxable_base - ((taxable_base * 10_000) / (10_000 + bps))
            } else {
                let t = (taxable_base * bps + 5_000) / 10_000;
                excl_tax_total += t;
                t
            };
            tax_minor += line_tax;
            let (slab_regime, splits) = split_tax_with_slabs(&tax_slabs, bps, line_tax, &bill_date_ist);
            tax_regime = slab_regime;
            for (code, cname, cbps, share) in splits {
                *tax_buckets.entry((code, cname, cbps)).or_insert(0) += share;
            }
        }

        let after_disc = (subtotal - applied_discount).max(0);
        let service_charge_minor = if sc_bps > 0 { (after_disc * sc_bps + 5_000) / 10_000 } else { 0 };
        let charges_minor = service_charge_minor + packing_total;
        let pre_round = after_disc + charges_minor + excl_tax_total;
        let round_step = resolve_rounding_step_minor(&platform_rules, &round_mode);
        let grand_total = round_grand_total_step(pre_round, round_step);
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

        let seller_snapshot = build_seller_tax_snapshot_tx(&tx, &tax_regime, &gst_type);
        tx.execute(
            "INSERT INTO invoices (id, order_id, invoice_number, invoice_type, split_group_id, split_label, subtotal_minor, discount_minor, charges_minor, tax_minor, round_off_minor, grand_total_minor, paid_minor, refunded_minor, tax_breakdown, line_items, status, tax_regime, seller_tax_snapshot, supply_type, customer_id, reprint_count, original_printed_at, created_by_name, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0, 0, ?13, ?14, 'UNPAID', ?15, ?16, 'B2C', ?17, 0, NULL, ?18, ?19)",
            params![
                inv_id, order_id, inv_number, inv_type, split_group_id, split_label,
                subtotal, applied_discount, charges_minor, tax_minor, round_off, grand_total,
                Value::Array(tax_breakdown).to_string(), Value::Array(lines).to_string(),
                tax_regime, seller_snapshot.to_string(),
                customer_id, actor_name, now_ts,
            ],
        )?;

        for line in &chosen {
            tx.execute(
                "UPDATE order_items SET invoiced_quantity_thousandths = invoiced_quantity_thousandths + ?2, updated_at = ?3 WHERE id = ?1",
                params![line.id, line.quantity_thousandths, now_ts],
            )?;
        }
        let still_unbilled: i64 = tx.query_row(
            "SELECT COUNT(*) FROM order_items WHERE order_id = ?1 AND kitchen_status != 'VOID' AND quantity_thousandths > invoiced_quantity_thousandths",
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
                    "INSERT INTO customer_ledger_entries (id, customer_id, entry_type, amount_minor, reference_id, notes, created_by_name, created_at) VALUES (?1, ?2, 'DEBIT_SALE', ?3, ?4, ?5, ?6, ?7)",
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
            "UPDATE invoices SET paid_minor = ?2, status = ?3, supply_type = ?4, buyer_gstin = COALESCE(?5, buyer_gstin), customer_id = COALESCE(?6, customer_id) WHERE id = ?1",
            params![input.invoice_id, new_paid, next_status, input.supply_type, input.buyer_gstin, input.customer_id],
        )?;
        // Petpooja model: auto-deduct mapped recipes ONCE when the invoice is finalized/PAID.
        if next_status == "PAID" {
            let _ = crate::db::inventory::deduct_recipes_for_invoice_tx(
                &tx, input.invoice_id, input.actor_name, input.now_ts,
            );
        }

        let unpaid_invs: i64 = tx.query_row(
            "SELECT COUNT(*) FROM invoices WHERE order_id = ?1 AND status NOT IN ('PAID', 'CANCELLED')",
            params![order_id],
            |r| r.get(0),
        )?;
        let unbilled_items: i64 = tx.query_row(
            "SELECT COUNT(*) FROM order_items WHERE order_id = ?1 AND kitchen_status != 'VOID' AND quantity_thousandths > invoiced_quantity_thousandths",
            params![order_id],
            |r| r.get(0),
        )?;
        if unpaid_invs == 0 && unbilled_items == 0 {
            tx.execute("UPDATE orders SET status = 'CLOSED', updated_at = ?2 WHERE id = ?1", params![order_id, input.now_ts])?;
            tx.execute("DELETE FROM table_sessions WHERE active_order_id = ?1", params![order_id])?;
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

    /// Cancels an invoice, releases ONLY that invoice's `line_items` quantities and `charges_minor`,
    /// and automatically reverses any `CREDIT` (Khata) payments so sibling split bills and ledger balances stay exact.
    pub fn cancel_invoice(&self, invoice_id: &str, reason: &str, actor: &str, approver: Option<&str>, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let (order_id, inv_no, lines_raw, inv_charges, inv_refunded, inv_status): (String, String, String, i64, i64, String) = tx.query_row(
            "SELECT order_id, invoice_number, line_items, charges_minor, refunded_minor, status FROM invoices WHERE id = ?1",
            params![invoice_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )?;
        if inv_status == "CANCELLED" {
            return Err(anyhow!("Invoice is already cancelled"));
        }

        // Reverse any CREDIT / Khata payments tied to this invoice atomically.
        let mut credit_stmt = tx.prepare(
            "SELECT amount_minor, customer_id FROM payments WHERE invoice_id = ?1 AND payment_type = 'PAYMENT' AND tender_type = 'CREDIT' AND amount_minor > 0",
        )?;
        let credit_rows: Vec<(i64, Option<String>)> = credit_stmt
            .query_map(params![invoice_id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .filter_map(|r| r.ok())
            .collect();
        drop(credit_stmt);

        let mut total_credit_reversed = 0i64;
        for (amt, cust_opt) in credit_rows {
            if let Some(cid) = cust_opt.as_deref() {
                tx.execute(
                    "UPDATE customers SET credit_balance_minor = credit_balance_minor - ?2, updated_at = ?3 WHERE id = ?1",
                    params![cid, amt, now_ts],
                )?;
                let ledger_id = new_uuid();
                let note = format!("Credit note reversal for cancelled {inv_no}");
                tx.execute(
                    "INSERT INTO customer_ledger_entries (id, customer_id, entry_type, amount_minor, reference_id, notes, created_by_name, created_at) VALUES (?1, ?2, 'CREDIT_PAYMENT', ?3, ?4, ?5, ?6, ?7)",
                    params![ledger_id, cid, amt, invoice_id, note, actor, now_ts],
                )?;
                let cust_snap = load_customer_snapshot_tx(&tx, cid)?;
                enqueue_outbox_tx(&tx, "CUSTOMER_UPSERT", &cust_snap, now_ts)?;
                enqueue_outbox_tx(
                    &tx,
                    "CUSTOMER_LEDGER_ENTRY",
                    &json!({
                        "id": ledger_id, "customer_id": cid, "entry_type": "CREDIT_PAYMENT",
                        "amount_minor": amt, "reference_id": invoice_id,
                        "notes": note, "created_by_name": actor, "created_at": now_ts,
                    }),
                    now_ts,
                )?;
            }
            let refund_id = new_uuid();
            tx.execute(
                "INSERT INTO payments (id, invoice_id, order_id, payment_type, tender_type, amount_minor, tendered_minor, tip_minor, psp_ref, customer_id, created_by_name, created_at) VALUES (?1, ?2, ?3, 'REFUND', 'CREDIT', ?4, NULL, 0, NULL, ?5, ?6, ?7)",
                params![refund_id, invoice_id, order_id, amt, cust_opt, actor, now_ts],
            )?;
            enqueue_outbox_tx(
                &tx,
                "PAYMENT_RECORD",
                &json!({
                    "id": refund_id, "invoice_id": invoice_id, "order_id": order_id,
                    "payment_type": "REFUND", "tender_type": "CREDIT",
                    "amount_minor": amt, "tendered_minor": Value::Null, "tip_minor": 0,
                    "psp_ref": Value::Null, "customer_id": cust_opt,
                    "created_by_name": actor, "created_at": now_ts,
                }),
                now_ts,
            )?;
            total_credit_reversed += amt;
        }

        tx.execute(
            "UPDATE invoices SET status = 'CANCELLED', refunded_minor = ?2 WHERE id = ?1",
            params![invoice_id, inv_refunded + total_credit_reversed],
        )?;
        let _ = crate::db::inventory::reverse_inventory_for_invoice_tx(
            &tx, invoice_id, reason, actor, now_ts,
        );

        if let Ok(lines) = serde_json::from_str::<Vec<Value>>(&lines_raw) {
            for ln in &lines {
                if let Some(oid) = ln.get("order_item_id").and_then(|v| v.as_str()) {
                    let qty_th = ln.get("quantity_thousandths").and_then(|v| v.as_i64()).unwrap_or(0);
                    if qty_th > 0 {
                        tx.execute(
                            "UPDATE order_items SET invoiced_quantity_thousandths = MAX(0, invoiced_quantity_thousandths - ?2), updated_at = ?3 WHERE id = ?1",
                            params![oid, qty_th, now_ts],
                        )?;
                    }
                }
            }
        }
        tx.execute(
            "UPDATE orders SET status = 'OPEN', charges_minor = MAX(0, charges_minor - ?2), updated_at = ?3 WHERE id = ?1",
            params![order_id, inv_charges, now_ts],
        )?;

        record_pos_audit_tx(
            &tx,
            AuditEventInput {
                action: "CREDIT_NOTE",
                entity_type: "invoice",
                entity_id: Some(invoice_id),
                actor_name: actor,
                approved_by_name: approver,
                reason,
                metadata: json!({
                    "invoice_number": inv_no,
                    "order_id": order_id,
                    "charges_reversed_minor": inv_charges,
                    "credit_reversed_minor": total_credit_reversed,
                }),
                now_ts,
            },
        )?;
        let inv_snap = load_invoice_snapshot_tx(&tx, invoice_id)?;
        enqueue_outbox_tx(&tx, "INVOICE_RECORD", &inv_snap, now_ts)?;
        snapshot_order_to_outbox(&tx, &order_id, now_ts)?;
        tx.commit()?;
        Ok(json!({ "ok": true, "invoice_id": invoice_id, "credit_reversed_minor": total_credit_reversed }))
    }

    /// Issues a formal partial or full CREDIT_NOTE linked to `original_invoice_id`,
    /// proportionally reversing tax breakdown, creating a `REFUND` payment entry, and
    /// crediting Khata ledger balance when refunded to `CREDIT`.
    pub fn issue_credit_note_refund(
        &self,
        invoice_id: &str,
        refund_amount_minor: i64,
        refund_items: Option<&[Value]>,
        tender_type: &str,
        reason: &str,
        actor: &str,
        approver: Option<&str>,
        now_ts: i64,
    ) -> Result<Value> {
        if refund_amount_minor <= 0 {
            return Err(anyhow!("Refund amount must be greater than zero."));
        }
        if reason.trim().is_empty() {
            return Err(anyhow!("Refund reason is required."));
        }
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        let (order_id, orig_no, inv_type, grand_total, paid_minor, prev_refunded, tax_minor, tax_raw, tax_regime, seller_snap_raw, supply_type, buyer_gstin, customer_id, status): (
            String, String, String, i64, i64, i64, i64, String, String, String, String, Option<String>, Option<String>, String,
        ) = tx
            .query_row(
                "SELECT order_id, invoice_number, invoice_type, grand_total_minor, paid_minor, refunded_minor, tax_minor, tax_breakdown, tax_regime, seller_tax_snapshot, supply_type, buyer_gstin, customer_id, status FROM invoices WHERE id = ?1",
                params![invoice_id],
                |r| Ok((
                    r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?,
                    r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?, r.get(11)?,
                    r.get(12)?, r.get(13)?,
                )),
            )
            .map_err(|_| anyhow!("Invoice not found."))?;

        if inv_type == "CREDIT_NOTE" {
            return Err(anyhow!("Cannot issue a credit note against another credit note."));
        }
        if status == "CANCELLED" {
            return Err(anyhow!("Invoice is already cancelled."));
        }
        let refundable = (paid_minor - prev_refunded).max(0);
        if refund_amount_minor > refundable {
            return Err(anyhow!("Refund exceeds remaining paid balance."));
        }

        // Proportionally reverse tax components using exact integer rounding.
        let cn_tax_minor = if grand_total > 0 {
            (tax_minor as i128 * refund_amount_minor as i128 / grand_total as i128) as i64
        } else {
            0
        };
        let cn_subtotal = (refund_amount_minor - cn_tax_minor).max(0);
        let orig_tbs: Vec<Value> = serde_json::from_str(&tax_raw).unwrap_or_default();
        let cn_tbs: Vec<Value> = orig_tbs
            .into_iter()
            .map(|tb| {
                let amt = tb.get("amount_minor").and_then(|v| v.as_i64()).unwrap_or(0);
                let tax_base = tb.get("taxable_minor").and_then(|v| v.as_i64()).unwrap_or(0);
                let ratio_amt = if grand_total > 0 {
                    (amt as i128 * refund_amount_minor as i128 / grand_total as i128) as i64
                } else {
                    0
                };
                let ratio_base = if grand_total > 0 {
                    (tax_base as i128 * refund_amount_minor as i128 / grand_total as i128) as i64
                } else {
                    0
                };
                json!({
                    "name": tb.get("name").cloned().unwrap_or_else(|| json!("GST")),
                    "rate_bps": tb.get("rate_bps").cloned().unwrap_or_else(|| json!(0)),
                    "taxable_minor": ratio_base,
                    "amount_minor": ratio_amt,
                })
            })
            .collect();

        let fy = india_fy_code(now_ts);
        let cn_seq = next_seq(&tx, &format!("cn_{fy}"))?;
        let cn_id = new_uuid();
        let cn_number = format!("CN/{fy}/{cn_seq:05}");
        let tender_up = tender_type.trim().to_ascii_uppercase();
        let line_items_val = refund_items
            .map(|s| Value::Array(s.to_vec()))
            .unwrap_or_else(|| json!([{ "item_name": format!("Refund against {orig_no}"), "quantity_thousandths": 1000, "amount_minor": refund_amount_minor }]));

        tx.execute(
            r#"
            INSERT INTO invoices (
              id, order_id, invoice_number, invoice_type, subtotal_minor, discount_minor, charges_minor,
              tax_minor, round_off_minor, grand_total_minor, paid_minor, refunded_minor,
              tax_breakdown, line_items, status, tax_regime, seller_tax_snapshot, supply_type, buyer_gstin, customer_id,
              original_invoice_id, refund_reason, created_by_name, created_at
            ) VALUES (?1, ?2, ?3, 'CREDIT_NOTE', ?4, 0, 0, ?5, 0, ?6, ?6, 0, ?7, ?8, 'PAID', ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
            "#,
            params![
                cn_id, order_id, cn_number, cn_subtotal, cn_tax_minor, refund_amount_minor,
                Value::Array(cn_tbs).to_string(), line_items_val.to_string(),
                tax_regime, seller_snap_raw,
                supply_type, buyer_gstin, customer_id, invoice_id, reason.trim(), actor, now_ts
            ],
        )?;

        tx.execute(
            "UPDATE invoices SET refunded_minor = ?2 WHERE id = ?1",
            params![invoice_id, prev_refunded + refund_amount_minor],
        )?;

        let pay_id = new_uuid();
        tx.execute(
            "INSERT INTO payments (id, invoice_id, order_id, payment_type, tender_type, amount_minor, tendered_minor, tip_minor, psp_ref, customer_id, created_by_name, created_at) VALUES (?1, ?2, ?3, 'REFUND', ?4, ?5, NULL, 0, ?6, ?7, ?8, ?9)",
            params![pay_id, invoice_id, order_id, tender_up, refund_amount_minor, cn_number, customer_id, actor, now_ts],
        )?;

        if tender_up == "CREDIT"
            && let Some(cid) = customer_id.as_deref()
        {
            tx.execute(
                "UPDATE customers SET credit_balance_minor = credit_balance_minor - ?2, updated_at = ?3 WHERE id = ?1",
                params![cid, refund_amount_minor, now_ts],
            )?;
            let ledger_id = new_uuid();
            let note = format!("Credit note {cn_number} for {orig_no}: {}", reason.trim());
            tx.execute(
                "INSERT INTO customer_ledger_entries (id, customer_id, entry_type, amount_minor, reference_id, notes, created_by_name, created_at) VALUES (?1, ?2, 'CREDIT_PAYMENT', ?3, ?4, ?5, ?6, ?7)",
                params![ledger_id, cid, refund_amount_minor, cn_id, note, actor, now_ts],
            )?;
            let cust_snap = load_customer_snapshot_tx(&tx, cid)?;
            enqueue_outbox_tx(&tx, "CUSTOMER_UPSERT", &cust_snap, now_ts)?;
            enqueue_outbox_tx(
                &tx,
                "CUSTOMER_LEDGER_ENTRY",
                &json!({
                    "id": ledger_id, "customer_id": cid, "entry_type": "CREDIT_PAYMENT",
                    "amount_minor": refund_amount_minor, "reference_id": cn_id,
                    "notes": note, "created_by_name": actor, "created_at": now_ts,
                }),
                now_ts,
            )?;
        }

        record_pos_audit_tx(
            &tx,
            AuditEventInput {
                action: "INVOICE_REFUNDED",
                entity_type: "invoice",
                entity_id: Some(invoice_id),
                actor_name: actor,
                approved_by_name: approver,
                reason: reason.trim(),
                metadata: json!({
                    "original_invoice_number": orig_no,
                    "credit_note_number": cn_number,
                    "refund_amount_minor": refund_amount_minor,
                    "tender_type": tender_up,
                }),
                now_ts,
            },
        )?;

        let orig_snap = load_invoice_snapshot_tx(&tx, invoice_id)?;
        let cn_snap = load_invoice_snapshot_tx(&tx, &cn_id)?;
        enqueue_outbox_tx(&tx, "INVOICE_RECORD", &orig_snap, now_ts)?;
        enqueue_outbox_tx(&tx, "INVOICE_RECORD", &cn_snap, now_ts)?;
        enqueue_outbox_tx(
            &tx,
            "PAYMENT_RECORD",
            &json!({
                "id": pay_id, "invoice_id": invoice_id, "order_id": order_id,
                "payment_type": "REFUND", "tender_type": tender_up,
                "amount_minor": refund_amount_minor, "tendered_minor": Value::Null, "tip_minor": 0,
                "psp_ref": cn_number, "customer_id": customer_id,
                "created_by_name": actor, "created_at": now_ts,
            }),
            now_ts,
        )?;
        tx.commit()?;
        Ok(cn_snap)
    }

    /// Formats an invoice/credit-note into ESC/POS bytes with UPI QR and enqueues to RECEIPT printer(s).
    pub fn print_invoice_thermal(&self, invoice_id: &str, open_drawer: bool, now_ts: i64) -> Result<Value> {
        let conn = self.conn();
        let inv = load_invoice_snapshot_tx(&conn, invoice_id)?;
        let (table_code, channel): (Option<String>, String) = conn
            .query_row(
                "SELECT table_code, order_channel_code FROM orders WHERE id = ?1",
                params![inv["order_id"].as_str().unwrap_or("")],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap_or((None, "DINE_IN".into()));
        let mut enriched = inv.clone();
        enriched["table_code"] = json!(table_code);
        enriched["order_channel_code"] = json!(channel);

        let outlet = conn
            .query_row(
                "SELECT trade_name, legal_name, address_line1, city, gstin, fssai_number, phone FROM outlet_snapshot LIMIT 1",
                [],
                |r| Ok((
                    r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?, r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?, r.get::<_, String>(6)?,
                )),
            )
            .unwrap_or_else(|_| ("Rasava Outlet".into(), "".into(), "".into(), "".into(), None, None, "".into()));
        let settings = crate::db::ops::load_outlet_settings_json_tx(&conn);
        let printers = crate::db::ops::resolve_printers_for_role_tx(&conn, "RECEIPT");
        if printers.is_empty() {
            return Err(anyhow!("No active receipt printer configured in Settings."));
        }
        use base64::Engine;
        let mut job_ids = Vec::new();
        for pr in printers {
            let (txt, raw) = crate::escpos::format_invoice_escpos(&crate::escpos::InvoicePrintContext {
                invoice: &enriched,
                trade_name: &outlet.0,
                legal_name: &outlet.1,
                address_line1: &outlet.2,
                city: &outlet.3,
                gstin: outlet.4.as_deref(),
                fssai: outlet.5.as_deref(),
                phone: &outlet.6,
                header: settings.get("receipt_header").and_then(|v| v.as_str()).unwrap_or(""),
                footer: settings.get("receipt_footer").and_then(|v| v.as_str()).unwrap_or("Thank you! Visit again."),
                upi_vpa: settings.get("upi_vpa").and_then(|v| v.as_str()),
                upi_payee_name: settings.get("upi_payee_name").and_then(|v| v.as_str()),
                print_upi_qr: settings.get("print_upi_qr").and_then(|v| v.as_bool()).unwrap_or(true),
                paper_width_mm: pr.paper_width_mm,
                open_drawer: open_drawer || pr.opens_cash_drawer,
            });
            let b64 = base64::engine::general_purpose::STANDARD.encode(&raw);
            let res = crate::db::ops::enqueue_print_job_raw_tx(
                &conn, "RECEIPT", Some(&pr.id), Some(invoice_id), &txt, Some(&b64), now_ts,
            )?;
            job_ids.push(res);
        }
        Ok(json!({ "ok": true, "jobs": job_ids }))
    }

    pub fn list_invoices(&self) -> Vec<Value> {
        let conn = self.conn();
        conn.prepare(
            "SELECT i.id, i.order_id, o.order_number, o.table_code, o.order_channel_code, i.invoice_number, i.invoice_type, i.split_label, i.subtotal_minor, i.discount_minor, i.charges_minor, i.tax_minor, i.round_off_minor, i.grand_total_minor, i.paid_minor, i.refunded_minor, i.tax_breakdown, i.line_items, i.status, i.supply_type, i.buyer_gstin, i.original_invoice_id, i.refund_reason, i.reprint_count, i.original_printed_at, i.created_by_name, i.created_at FROM invoices i JOIN orders o ON o.id = i.order_id ORDER BY i.created_at DESC LIMIT 200",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| {
                let tb: String = r.get(16)?;
                let ln: String = r.get(17)?;
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "order_id": r.get::<_, String>(1)?,
                    "order_number": r.get::<_, String>(2)?,
                    "table_code": r.get::<_, Option<String>>(3)?,
                    "order_channel_code": r.get::<_, String>(4)?,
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
                    "refunded_minor": r.get::<_, i64>(15)?,
                    "tax_breakdown": serde_json::from_str::<Value>(&tb).unwrap_or_else(|_| json!([])),
                    "line_items": serde_json::from_str::<Value>(&ln).unwrap_or_else(|_| json!([])),
                    "status": r.get::<_, String>(18)?,
                    "supply_type": r.get::<_, String>(19)?,
                    "buyer_gstin": r.get::<_, Option<String>>(20)?,
                    "original_invoice_id": r.get::<_, Option<String>>(21)?,
                    "refund_reason": r.get::<_, Option<String>>(22)?,
                    "reprint_count": r.get::<_, i64>(23)?,
                    "original_printed_at": r.get::<_, Option<i64>>(24)?,
                    "created_by_name": r.get::<_, String>(25)?,
                    "created_at": r.get::<_, i64>(26)?,
                }))
            })
            .ok()
            .map(|rows| rows.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default()
    }
}
