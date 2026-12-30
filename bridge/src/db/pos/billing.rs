use anyhow::{anyhow, Result};
use rusqlite::params;
use serde_json::{json, Value};

use super::{
    build_seller_tax_snapshot_tx, calc_line_minor, india_fy_code, ist_date_string,
    load_customer_snapshot_tx, load_invoice_snapshot_tx, load_order_detail_tx,
    load_synced_tax_and_rules, next_seq, reclassify_tax_breakdown_for_supply,
    record_pos_audit_tx, resolve_outlet_tax_config, resolve_registration_rule,
    resolve_rounding_step_minor, round_grand_total_step, snapshot_order_to_outbox,
    split_tax_with_slabs, validate_indian_gstin, AuditEventInput, SettleInvoiceInput,
};
use crate::db::{enqueue_outbox_tx, new_uuid, LocalDb};

struct BillLineRow {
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

/// Shared canonical helper for cancelling an unpaid invoice (GST Rule 46(b): preserves sequential number)
/// and reopening its order. Enforces Day-End Z-Report lock and records `was_printed` & `approved_by_name`.
pub(super) fn void_unpaid_invoice_and_reopen_tx(
    tx: &rusqlite::Connection,
    invoice_id: &str,
    reason: &str,
    actor: &str,
    approver: Option<&str>,
    action: &str,
    now_ts: i64,
) -> Result<()> {
    let trimmed_reason = reason.trim();
    if trimmed_reason.len() < 2 {
        return Err(anyhow!("Enter a reason before cancelling or reopening this bill."));
    }
    let (order_id, inv_no, inv_type, inv_status, paid_minor, grand_total, orig_printed, created_at): (
        String, String, String, String, i64, i64, Option<i64>, i64
    ) = tx
        .query_row(
            "SELECT order_id, invoice_number, invoice_type, status, paid_minor, grand_total_minor, original_printed_at, created_at FROM invoices WHERE id = ?1",
            params![invoice_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)),
        )
        .map_err(|_| anyhow!("Invoice not found."))?;
    if inv_type == "CREDIT_NOTE" {
        return Err(anyhow!("Credit notes cannot be cancelled."));
    }
    if inv_status == "CANCELLED" {
        return Err(anyhow!("Invoice is already cancelled."));
    }
    if inv_status != "UNPAID" || paid_minor > 0 {
        return Err(anyhow!(
            "Paid or partially paid invoices cannot be cancelled or reopened. Issue a Credit Note refund instead."
        ));
    }
    let last_z_ts: i64 = tx
        .query_row("SELECT COALESCE(MAX(created_at), 0) FROM day_end_reports", [], |r| r.get(0))
        .unwrap_or(0);
    if created_at <= last_z_ts {
        return Err(anyhow!(
            "This tax invoice belongs to a sealed Fiscal Day-Close (Z-Close) and cannot be reopened or cancelled."
        ));
    }

    tx.execute(
        "UPDATE invoices SET status = 'CANCELLED', refund_reason = ?2 WHERE id = ?1",
        params![invoice_id, trimmed_reason],
    )?;
    tx.execute(
        "UPDATE orders SET status = 'OPEN', updated_at = ?2 WHERE id = ?1",
        params![order_id, now_ts],
    )?;

    let was_printed = orig_printed.is_some();
    record_pos_audit_tx(
        tx,
        AuditEventInput {
            action,
            entity_type: "invoice",
            entity_id: Some(invoice_id),
            actor_name: actor,
            approved_by_name: approver,
            reason: trimmed_reason,
            metadata: json!({
                "invoice_number": inv_no,
                "order_id": order_id,
                "cancelled_amount_minor": grand_total,
                "was_printed": was_printed,
            }),
            now_ts,
        },
    )?;
    let inv_snap = load_invoice_snapshot_tx(tx, invoice_id)?;
    enqueue_outbox_tx(tx, "INVOICE_RECORD", &inv_snap, now_ts)?;
    snapshot_order_to_outbox(tx, &order_id, now_ts)?;
    Ok(())
}

struct ComputedCheckTotals {
    order_number: String,
    order_channel_code: String,
    table_code: Option<String>,
    customer_id: Option<String>,
    estimate_print_count: i64,
    subtotal_minor: i64,
    discount_minor: i64,
    charges_minor: i64,
    charges_breakdown: Vec<Value>,
    available_charges: Vec<Value>,
    tax_minor: i64,
    round_off_minor: i64,
    grand_total_minor: i64,
    tax_breakdown: Vec<Value>,
    line_items: Vec<Value>,
    tax_regime: String,
    gst_type: String,
}

fn json_str_vec(val: Option<&Value>) -> Vec<String> {
    val.and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn compute_check_totals_tx(
    tx: &rusqlite::Connection,
    order_id: &str,
    include_staged: bool,
    now_ts: i64,
) -> Result<ComputedCheckTotals> {
    let (
        order_number,
        order_status,
        discount_total,
        applied_raw,
        packing_waived_i,
        estimate_print_count,
        customer_id,
        table_id,
        table_code,
        order_channel_code,
    ): (String, String, i64, String, i64, i64, Option<String>, Option<String>, Option<String>, String) = tx
        .query_row(
            "SELECT order_number, status, discount_minor, applied_charges, packing_waived, estimate_print_count, customer_id, table_id, table_code, order_channel_code FROM orders WHERE id = ?1",
            params![order_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?)),
        )
        .map_err(|_| anyhow!("Order not found"))?;

    if !matches!(order_status.as_str(), "OPEN" | "HOLD") {
        return Err(anyhow!("Order cannot be billed or estimated in status {order_status}."));
    }

    let (gst_type, pricing_mode, round_mode) = resolve_outlet_tax_config(tx);
    let (tax_slabs, platform_rules) = load_synced_tax_and_rules(tx);
    let (is_gst, _, _) = resolve_registration_rule(&platform_rules, &gst_type);
    let settings = crate::db::ops::load_outlet_settings_json_tx(tx);
    let table_section_id: Option<String> = table_id
        .as_deref()
        .and_then(|tid| {
            tx.query_row(
                "SELECT section_id FROM dining_tables WHERE id = ?1",
                params![tid],
                |r| r.get::<_, Option<String>>(0),
            )
            .ok()
            .flatten()
        });

    let items_sql = if include_staged {
        "SELECT id, item_name, variation_name, unit_price_minor, packing_charge_minor, packing_charge_mode, quantity_thousandths, tax_rate_bps, is_tax_inclusive, is_discountable, is_complimentary, selected_modifiers FROM order_items WHERE order_id = ?1 AND kitchen_status != 'VOID' AND quantity_thousandths > 0 ORDER BY created_at ASC"
    } else {
        "SELECT id, item_name, variation_name, unit_price_minor, packing_charge_minor, packing_charge_mode, quantity_thousandths, tax_rate_bps, is_tax_inclusive, is_discountable, is_complimentary, selected_modifiers FROM order_items WHERE order_id = ?1 AND kitchen_status NOT IN ('VOID', 'STAGED') AND quantity_thousandths > 0 ORDER BY created_at ASC"
    };
    let mut stmt = tx.prepare(items_sql)?;
    let chosen: Vec<BillLineRow> = stmt
        .query_map(params![order_id], |r| {
            let tax_inc: Option<i64> = r.get(8)?;
            Ok(BillLineRow {
                id: r.get(0)?,
                item_name: r.get(1)?,
                variation_name: r.get(2)?,
                unit_price_minor: r.get(3)?,
                packing_charge_minor: r.get(4)?,
                packing_charge_mode: r.get(5)?,
                quantity_thousandths: r.get(6)?,
                tax_rate_bps: r.get(7)?,
                is_tax_inclusive: tax_inc.map(|v| v != 0),
                is_discountable: r.get::<_, i64>(9)? != 0,
                is_complimentary: r.get::<_, i64>(10)? != 0,
                selected_modifiers: r.get(11)?,
            })
        })?
        .filter_map(|r| r.ok())
        .collect();
    drop(stmt);

    if chosen.is_empty() {
        return Err(anyhow!("Order has no active items to bill."));
    }

    let mut subtotal = 0i64;
    let mut discountable_subtotal = 0i64;
    let mut packing_total = 0i64;
    let mut lines = Vec::new();
    let mut taxable_lines: Vec<(bool, bool, i64, i64)> = Vec::new();
    let mut slab_weights: std::collections::BTreeMap<i64, i64> = std::collections::BTreeMap::new();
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
            *slab_weights.entry(bps).or_insert(0) += line_amt;
        }
    }

    // Principal food supply GST rate (CGST Sec 8(a) composite supply for packing & ancillary charges).
    let principal_bps: i64 = slab_weights
        .iter()
        .max_by_key(|(_, wt)| *wt)
        .map(|(bps, _)| *bps)
        .unwrap_or(0);

    let applied_discount = discount_total.min(discountable_subtotal).max(0);
    let after_disc = (subtotal - applied_discount).max(0);
    let packing_waived = packing_waived_i != 0;

    let applied_entries: Vec<Value> = serde_json::from_str::<Value>(&applied_raw)
        .ok()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();

    let mut charges_breakdown: Vec<Value> = Vec::new();
    let mut available_charges: Vec<Value> = Vec::new();
    let mut charges_minor = 0i64;
    // (index in charges_breakdown, amount_minor) for taxable charges
    let mut taxable_charge_idxs: Vec<(usize, i64)> = Vec::new();

    if packing_total > 0 {
        let idx = charges_breakdown.len();
        charges_breakdown.push(json!({
            "charge_id": "chg_packing",
            "kind": "PACKING",
            "label": "Packing Charge",
            "rate_type": "FLAT_MINOR",
            "rate_value": packing_total,
            "amount_minor": packing_total,
            "is_taxable": true,
            "is_voluntary": false,
            "tax_minor": 0,
            "waived": packing_waived,
            "waived_reason": if packing_waived { json!("Waived") } else { Value::Null },
        }));
        if !packing_waived {
            charges_minor += packing_total;
            if is_gst && principal_bps > 0 {
                taxable_charge_idxs.push((idx, packing_total));
            }
        }
    }

    if let Some(templates) = settings.get("custom_charges").and_then(|v| v.as_array()) {
        for tpl in templates {
            if !tpl.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true) {
                continue;
            }
            let id = tpl.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let label = tpl.get("label").and_then(|v| v.as_str()).unwrap_or("").trim();
            if id.is_empty() || label.is_empty() {
                continue;
            }
            let channels = json_str_vec(tpl.get("channels"));
            if !channels.is_empty()
                && !channels.iter().any(|c| c.eq_ignore_ascii_case(&order_channel_code))
            {
                continue;
            }
            let section_ids = json_str_vec(tpl.get("section_ids"));
            if !section_ids.is_empty() {
                let Some(sid) = table_section_id.as_deref() else {
                    continue;
                };
                if !section_ids.iter().any(|s| s == sid) {
                    continue;
                }
            }
            let rate_type = tpl
                .get("rate_type")
                .and_then(|v| v.as_str())
                .unwrap_or("FLAT_MINOR")
                .to_ascii_uppercase();
            let rate_value = tpl.get("rate_value").and_then(|v| v.as_i64()).unwrap_or(0).max(0);
            let is_voluntary = tpl.get("is_voluntary").and_then(|v| v.as_bool()).unwrap_or(false);
            let is_taxable = !is_voluntary && tpl.get("is_taxable").and_then(|v| v.as_bool()).unwrap_or(false);
            // Guardrail: voluntary charges can never auto-apply even if tampered.
            let default_applied = !is_voluntary && tpl.get("default_applied").and_then(|v| v.as_bool()).unwrap_or(false);

            let amount = if rate_type == "PERCENT_BPS" {
                (after_disc * rate_value + 5_000) / 10_000
            } else {
                rate_value
            };

            let state_entry = applied_entries
                .iter()
                .find(|e| e.get("charge_id").and_then(|v| v.as_str()) == Some(id));
            let explicit_applied = state_entry
                .and_then(|e| e.get("applied").and_then(|v| v.as_bool()))
                .unwrap_or(false);
            let explicit_waived = state_entry
                .and_then(|e| e.get("waived").and_then(|v| v.as_bool()))
                .unwrap_or(false);
            let waived_reason = state_entry
                .and_then(|e| e.get("waived_reason").and_then(|v| v.as_str()))
                .map(|s| s.to_string());

            let active = if is_voluntary {
                explicit_applied && !explicit_waived
            } else {
                (default_applied && !explicit_waived) || explicit_applied
            };

            available_charges.push(json!({
                "id": id,
                "label": label,
                "rate_type": rate_type,
                "rate_value": rate_value,
                "computed_amount_minor": amount,
                "is_voluntary": is_voluntary,
                "is_taxable": is_taxable,
                "default_applied": default_applied,
                "applied": active,
                "waived": explicit_waived,
            }));

            if (active || explicit_waived) && amount > 0 {
                let idx = charges_breakdown.len();
                charges_breakdown.push(json!({
                    "charge_id": id,
                    "kind": "OUTLET_CHARGE",
                    "label": label,
                    "rate_type": rate_type,
                    "rate_value": rate_value,
                    "amount_minor": amount,
                    "is_taxable": is_taxable,
                    "is_voluntary": is_voluntary,
                    "tax_minor": 0,
                    "waived": !active && explicit_waived,
                    "waived_reason": waived_reason,
                }));
                if active {
                    charges_minor += amount;
                    if is_taxable && is_gst && principal_bps > 0 {
                        taxable_charge_idxs.push((idx, amount));
                    }
                }
            }
        }
    }

    for entry in &applied_entries {
        if entry.get("kind").and_then(|v| v.as_str()) != Some("MANUAL") {
            continue;
        }
        let label = entry.get("label").and_then(|v| v.as_str()).unwrap_or("").trim();
        let amount = entry.get("rate_value").and_then(|v| v.as_i64()).unwrap_or(0).max(0);
        if label.is_empty() || amount <= 0 {
            continue;
        }
        let is_voluntary = entry.get("is_voluntary").and_then(|v| v.as_bool()).unwrap_or(false);
        let is_taxable = !is_voluntary && entry.get("is_taxable").and_then(|v| v.as_bool()).unwrap_or(false);
        let waived = entry.get("waived").and_then(|v| v.as_bool()).unwrap_or(false);
        let idx = charges_breakdown.len();
        charges_breakdown.push(json!({
            "charge_id": entry.get("charge_id").cloned().unwrap_or(Value::Null),
            "kind": "MANUAL",
            "label": label,
            "rate_type": "FLAT_MINOR",
            "rate_value": amount,
            "amount_minor": amount,
            "is_taxable": is_taxable,
            "is_voluntary": is_voluntary,
            "tax_minor": 0,
            "waived": waived,
            "waived_reason": entry.get("waived_reason").cloned().unwrap_or(Value::Null),
        }));
        if !waived {
            charges_minor += amount;
            if is_taxable && is_gst && principal_bps > 0 {
                taxable_charge_idxs.push((idx, amount));
            }
        }
    }

    // Compute per-line tax after discount allocation using effective-dated synced slabs.
    // Assign rounding remainder to the final discountable line so line discounts sum exactly to applied_discount.
    let bill_date_ist = ist_date_string(now_ts);
    let mut tax_regime = "GST".to_string();
    let mut tax_buckets: std::collections::BTreeMap<(String, String, i64), (i64, i64)> = std::collections::BTreeMap::new();
    let mut excl_tax_total = 0i64;
    let mut tax_minor = 0i64;
    let last_disc_idx = taxable_lines.iter().rposition(|(_, is_disc, _, _)| *is_disc);
    let mut disc_allocated = 0i64;

    for (idx, (line_inclusive, is_disc, line_amt, bps)) in taxable_lines.into_iter().enumerate() {
        let taxable_base = if is_disc && applied_discount > 0 && discountable_subtotal > 0 {
            let line_disc = if Some(idx) == last_disc_idx {
                (applied_discount - disc_allocated).clamp(0, line_amt)
            } else {
                let d = ((applied_discount as i128 * line_amt as i128 + discountable_subtotal as i128 / 2)
                    / discountable_subtotal as i128) as i64;
                d.clamp(0, (applied_discount - disc_allocated).max(0))
            };
            disc_allocated += line_disc;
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
        let net_taxable = if line_inclusive { (taxable_base - line_tax).max(0) } else { taxable_base };
        tax_minor += line_tax;
        let (slab_regime, splits) = split_tax_with_slabs(&tax_slabs, bps, line_tax, &bill_date_ist);
        tax_regime = slab_regime;
        for (code, cname, cbps, share) in splits {
            let entry = tax_buckets.entry((code, cname, cbps)).or_insert((0, 0));
            entry.0 += share;
            entry.1 += net_taxable;
        }
    }

    // Tax ancillary taxable charges (e.g. PACKING) at the principal food GST rate.
    let charge_inclusive = pricing_mode == "INCLUSIVE";
    for (idx, amt) in taxable_charge_idxs {
        if amt <= 0 || principal_bps <= 0 {
            continue;
        }
        let c_tax = if charge_inclusive {
            amt - ((amt * 10_000) / (10_000 + principal_bps))
        } else {
            let t = (amt * principal_bps + 5_000) / 10_000;
            excl_tax_total += t;
            t
        };
        let net_charge_taxable = if charge_inclusive { (amt - c_tax).max(0) } else { amt };
        tax_minor += c_tax;
        if let Some(obj) = charges_breakdown.get_mut(idx).and_then(|v| v.as_object_mut()) {
            obj.insert("tax_minor".into(), json!(c_tax));
        }
        let (slab_regime, splits) = split_tax_with_slabs(&tax_slabs, principal_bps, c_tax, &bill_date_ist);
        tax_regime = slab_regime;
        for (code, cname, cbps, share) in splits {
            let entry = tax_buckets.entry((code, cname, cbps)).or_insert((0, 0));
            entry.0 += share;
            entry.1 += net_charge_taxable;
        }
    }

    let pre_round = after_disc + charges_minor + excl_tax_total;
    let round_step = resolve_rounding_step_minor(&platform_rules, &round_mode);
    let grand_total = round_grand_total_step(pre_round, round_step);
    let round_off = grand_total - pre_round;
    let tax_breakdown: Vec<Value> = tax_buckets
        .into_iter()
        .map(|((code, name, rate_bps), (amount_minor, taxable_minor))| json!({
            "code": code,
            "name": name,
            "rate_bps": rate_bps,
            "taxable_minor": taxable_minor,
            "amount_minor": amount_minor,
        }))
        .collect();

    Ok(ComputedCheckTotals {
        order_number,
        order_channel_code,
        table_code,
        customer_id,
        estimate_print_count,
        subtotal_minor: subtotal,
        discount_minor: applied_discount,
        charges_minor,
        charges_breakdown,
        available_charges,
        tax_minor,
        round_off_minor: round_off,
        grand_total_minor: grand_total,
        tax_breakdown,
        line_items: lines,
        tax_regime,
        gst_type,
    })
}

fn estimate_to_json(totals: &ComputedCheckTotals, order_id: &str, now_ts: i64) -> Value {
    json!({
        "is_estimate": true,
        "order_id": order_id,
        "order_number": totals.order_number,
        "order_channel_code": totals.order_channel_code,
        "table_code": totals.table_code,
        "estimate_print_count": totals.estimate_print_count,
        "subtotal_minor": totals.subtotal_minor,
        "discount_minor": totals.discount_minor,
        "charges_minor": totals.charges_minor,
        "charges_breakdown": totals.charges_breakdown,
        "available_charges": totals.available_charges,
        "tax_minor": totals.tax_minor,
        "round_off_minor": totals.round_off_minor,
        "grand_total_minor": totals.grand_total_minor,
        "tax_breakdown": totals.tax_breakdown,
        "line_items": totals.line_items,
        "generated_at": now_ts,
    })
}

pub enum CheckChargeMutation<'a> {
    ToggleOutletCharge {
        charge_id: &'a str,
        applied: bool,
        reason: &'a str,
    },
    SetPackingWaived {
        waived: bool,
        reason: &'a str,
    },
    AddManualCharge {
        label: &'a str,
        amount_minor: i64,
        is_taxable: bool,
        is_voluntary: bool,
    },
    RemoveManualCharge {
        charge_id: &'a str,
        reason: &'a str,
    },
}

impl LocalDb {
    /// Computes a live Guest Check / Estimate preview without consuming any FY invoice sequence.
    pub fn preview_estimate(&self, order_id: &str, now_ts: i64) -> Result<Value> {
        let conn = self.conn();
        let totals = compute_check_totals_tx(&conn, order_id, true, now_ts)?;
        Ok(estimate_to_json(&totals, order_id, now_ts))
    }

    /// Prints an ESTIMATE / GUEST CHECK thermal slip (no GST invoice number consumed; logs reprints).
    pub fn print_estimate_thermal(&self, order_id: &str, actor: &str, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let active_inv_exists: i64 = tx.query_row(
            "SELECT COUNT(*) FROM invoices WHERE order_id = ?1 AND status != 'CANCELLED' AND invoice_type != 'CREDIT_NOTE'",
            params![order_id],
            |r| r.get(0),
        )?;
        if active_inv_exists > 0 {
            return Err(anyhow!("A tax invoice already exists for this check. Print the invoice instead."));
        }
        let mut totals = compute_check_totals_tx(&tx, order_id, true, now_ts)?;
        let next_count = totals.estimate_print_count + 1;
        tx.execute(
            "UPDATE orders SET estimate_print_count = ?2, updated_at = ?3 WHERE id = ?1",
            params![order_id, next_count, now_ts],
        )?;
        totals.estimate_print_count = next_count;
        if next_count > 1 {
            record_pos_audit_tx(
                &tx,
                AuditEventInput {
                    action: "ESTIMATE_REPRINTED",
                    entity_type: "order",
                    entity_id: Some(order_id),
                    actor_name: actor,
                    approved_by_name: None,
                    reason: "Estimate copy reprinted",
                    metadata: json!({
                        "order_number": totals.order_number,
                        "estimate_print_count": next_count,
                        "estimated_total_minor": totals.grand_total_minor,
                    }),
                    now_ts,
                },
            )?;
        }
        snapshot_order_to_outbox(&tx, order_id, now_ts)?;
        let est = estimate_to_json(&totals, order_id, now_ts);

        let outlet = tx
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
        let settings = crate::db::ops::load_outlet_settings_json_tx(&tx);
        let show_hsn = settings.get("receipt_show_hsn").and_then(|v| v.as_bool()).unwrap_or(false);
        let printers = crate::db::ops::resolve_printers_for_role_tx(&tx, "RECEIPT");
        use base64::Engine;
        let mut job_ids = Vec::new();
        for pr in printers {
            let (txt, raw) = crate::escpos::format_estimate_escpos(&crate::escpos::EstimatePrintContext {
                estimate: &est,
                trade_name: &outlet.0,
                legal_name: &outlet.1,
                address_line1: &outlet.2,
                city: &outlet.3,
                gstin: outlet.4.as_deref(),
                fssai: outlet.5.as_deref(),
                phone: &outlet.6,
                header: settings.get("receipt_header").and_then(|v| v.as_str()).unwrap_or(""),
                footer: settings.get("receipt_footer").and_then(|v| v.as_str()).unwrap_or(""),
                show_hsn,
                paper_width_mm: pr.paper_width_mm,
            });
            let b64 = base64::engine::general_purpose::STANDARD.encode(&raw);
            let res = crate::db::ops::enqueue_print_job_raw_tx(
                &tx, "RECEIPT", Some(&pr.id), None, &txt, Some(&b64), now_ts,
            )?;
            job_ids.push(res);
        }
        tx.commit()?;
        Ok(json!({ "ok": true, "estimate": est, "jobs": job_ids }))
    }

    /// Updates opt-in/waived/manual charges on an open Guest Check (blocked once a Tax Invoice exists).
    pub fn update_check_charges(
        &self,
        order_id: &str,
        mutation: CheckChargeMutation<'_>,
        actor: &str,
        approver: Option<&str>,
        now_ts: i64,
    ) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        let active_inv_exists: i64 = tx.query_row(
            "SELECT COUNT(*) FROM invoices WHERE order_id = ?1 AND status != 'CANCELLED' AND invoice_type != 'CREDIT_NOTE'",
            params![order_id],
            |r| r.get(0),
        )?;
        if active_inv_exists > 0 {
            return Err(anyhow!("Cancel and reopen the unpaid invoice before changing charges."));
        }

        let (order_status, applied_raw): (String, String) = tx
            .query_row(
                "SELECT status, applied_charges FROM orders WHERE id = ?1",
                params![order_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|_| anyhow!("Order not found"))?;
        if !matches!(order_status.as_str(), "OPEN" | "HOLD") {
            return Err(anyhow!("Charges cannot be changed in status {order_status}."));
        }

        let mut applied_entries: Vec<Value> = serde_json::from_str::<Value>(&applied_raw)
            .ok()
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default();

        match mutation {
            CheckChargeMutation::ToggleOutletCharge { charge_id, applied, reason } => {
                let settings = crate::db::ops::load_outlet_settings_json_tx(&tx);
                let tpl = settings
                    .get("custom_charges")
                    .and_then(|v| v.as_array())
                    .and_then(|arr| arr.iter().find(|t| t.get("id").and_then(|v| v.as_str()) == Some(charge_id)))
                    .cloned()
                    .ok_or_else(|| anyhow!("Charge template not found."))?;
                let label = tpl.get("label").and_then(|v| v.as_str()).unwrap_or("Charge");
                let prev_totals = compute_check_totals_tx(&tx, order_id, true, now_ts)?;
                let orig_amt = prev_totals
                    .available_charges
                    .iter()
                    .find(|c| c.get("id").and_then(|v| v.as_str()) == Some(charge_id))
                    .and_then(|c| c.get("computed_amount_minor").and_then(|v| v.as_i64()))
                    .unwrap_or(0);

                applied_entries.retain(|e| e.get("charge_id").and_then(|v| v.as_str()) != Some(charge_id));
                if applied {
                    applied_entries.push(json!({
                        "charge_id": charge_id,
                        "kind": "OUTLET_CHARGE",
                        "applied": true,
                        "waived": false,
                    }));
                } else {
                    let trimmed = reason.trim();
                    if trimmed.len() < 2 {
                        return Err(anyhow!("Enter a reason before removing or waiving {label}."));
                    }
                    applied_entries.push(json!({
                        "charge_id": charge_id,
                        "kind": "OUTLET_CHARGE",
                        "applied": false,
                        "waived": true,
                        "waived_reason": trimmed,
                    }));
                    record_pos_audit_tx(
                        &tx,
                        AuditEventInput {
                            action: "CHARGE_WAIVED",
                            entity_type: "order",
                            entity_id: Some(order_id),
                            actor_name: actor,
                            approved_by_name: approver,
                            reason: trimmed,
                            metadata: json!({
                                "charge_id": charge_id,
                                "charge_label": label,
                                "kind": "OUTLET_CHARGE",
                                "original_amount_minor": orig_amt,
                            }),
                            now_ts,
                        },
                    )?;
                }
                tx.execute(
                    "UPDATE orders SET applied_charges = ?2, updated_at = ?3 WHERE id = ?1",
                    params![order_id, Value::Array(applied_entries).to_string(), now_ts],
                )?;
            }
            CheckChargeMutation::SetPackingWaived { waived, reason } => {
                let prev_totals = compute_check_totals_tx(&tx, order_id, true, now_ts)?;
                let orig_amt = prev_totals
                    .charges_breakdown
                    .iter()
                    .find(|c| c.get("kind").and_then(|v| v.as_str()) == Some("PACKING"))
                    .and_then(|c| c.get("amount_minor").and_then(|v| v.as_i64()))
                    .unwrap_or(0);
                if waived {
                    let trimmed = reason.trim();
                    if trimmed.len() < 2 {
                        return Err(anyhow!("Enter a reason before waiving packing charge."));
                    }
                    record_pos_audit_tx(
                        &tx,
                        AuditEventInput {
                            action: "CHARGE_WAIVED",
                            entity_type: "order",
                            entity_id: Some(order_id),
                            actor_name: actor,
                            approved_by_name: approver,
                            reason: trimmed,
                            metadata: json!({
                                "charge_id": "chg_packing",
                                "charge_label": "Packing Charge",
                                "kind": "PACKING",
                                "original_amount_minor": orig_amt,
                            }),
                            now_ts,
                        },
                    )?;
                }
                tx.execute(
                    "UPDATE orders SET packing_waived = ?2, updated_at = ?3 WHERE id = ?1",
                    params![order_id, i64::from(waived), now_ts],
                )?;
            }
            CheckChargeMutation::AddManualCharge { label, amount_minor, is_taxable, is_voluntary } => {
                let clean = label.trim();
                if clean.is_empty() || clean.len() > 48 {
                    return Err(anyhow!("Charge label must be 1–48 characters."));
                }
                if amount_minor <= 0 {
                    return Err(anyhow!("Charge amount must be greater than zero."));
                }
                applied_entries.push(json!({
                    "charge_id": new_uuid(),
                    "kind": "MANUAL",
                    "label": clean,
                    "rate_type": "FLAT_MINOR",
                    "rate_value": amount_minor,
                    "is_taxable": !is_voluntary && is_taxable,
                    "is_voluntary": is_voluntary,
                    "waived": false,
                }));
                tx.execute(
                    "UPDATE orders SET applied_charges = ?2, updated_at = ?3 WHERE id = ?1",
                    params![order_id, Value::Array(applied_entries).to_string(), now_ts],
                )?;
            }
            CheckChargeMutation::RemoveManualCharge { charge_id, reason } => {
                let trimmed = reason.trim();
                if trimmed.len() < 2 {
                    return Err(anyhow!("Enter a reason before removing this charge."));
                }
                let mut found: Option<(String, i64)> = None;
                applied_entries.retain(|e| {
                    if e.get("kind").and_then(|v| v.as_str()) == Some("MANUAL")
                        && e.get("charge_id").and_then(|v| v.as_str()) == Some(charge_id)
                    {
                        found = Some((
                            e.get("label").and_then(|v| v.as_str()).unwrap_or("Manual Charge").to_string(),
                            e.get("rate_value").and_then(|v| v.as_i64()).unwrap_or(0),
                        ));
                        return false;
                    }
                    true
                });
                let Some((lbl, amt)) = found else {
                    return Err(anyhow!("Manual charge not found."));
                };
                record_pos_audit_tx(
                    &tx,
                    AuditEventInput {
                        action: "CHARGE_WAIVED",
                        entity_type: "order",
                        entity_id: Some(order_id),
                        actor_name: actor,
                        approved_by_name: approver,
                        reason: trimmed,
                        metadata: json!({
                            "charge_id": charge_id,
                            "charge_label": lbl,
                            "kind": "MANUAL",
                            "original_amount_minor": amt,
                        }),
                        now_ts,
                    },
                )?;
                tx.execute(
                    "UPDATE orders SET applied_charges = ?2, updated_at = ?3 WHERE id = ?1",
                    params![order_id, Value::Array(applied_entries).to_string(), now_ts],
                )?;
            }
        }

        let updated_totals = compute_check_totals_tx(&tx, order_id, true, now_ts)?;
        tx.execute(
            "UPDATE orders SET charges_minor = ?2, updated_at = ?3 WHERE id = ?1",
            params![order_id, updated_totals.charges_minor, now_ts],
        )?;
        snapshot_order_to_outbox(&tx, order_id, now_ts)?;
        let detail = load_order_detail_tx(&tx, order_id)?;
        let est = estimate_to_json(&updated_totals, order_id, now_ts);
        tx.commit()?;
        Ok(json!({ "order": detail, "estimate": est }))
    }

    /// Generates the single active tax invoice / bill of supply for an entire order.
    /// Strict invariants:
    /// - Order must be `OPEN` or `HOLD` (no active invoice allowed; enforced by partial UNIQUE index).
    /// - All active items must be fired to the kitchen (blocks `STAGED` items).
    /// - Shares `compute_check_totals_tx` with Estimate so totals, taxes, and charges match exactly.
    pub fn generate_bill(
        &self,
        order_id: &str,
        actor_name: &str,
        now_ts: i64,
    ) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        let active_inv_exists: i64 = tx.query_row(
            "SELECT COUNT(*) FROM invoices WHERE order_id = ?1 AND status != 'CANCELLED' AND invoice_type != 'CREDIT_NOTE'",
            params![order_id],
            |r| r.get(0),
        )?;
        if active_inv_exists > 0 {
            return Err(anyhow!("An active bill already exists for this order. Cancel it before regenerating."));
        }

        let staged_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM order_items WHERE order_id = ?1 AND kitchen_status = 'STAGED' AND quantity_thousandths > 0",
            params![order_id],
            |r| r.get(0),
        )?;
        if staged_count > 0 {
            return Err(anyhow!("Fire all staged items to the kitchen (or remove them) before generating a bill."));
        }

        let totals = compute_check_totals_tx(&tx, order_id, false, now_ts)?;
        let (_, platform_rules) = load_synced_tax_and_rules(&tx);
        let (_, inv_type_s, prefix_s) = resolve_registration_rule(&platform_rules, &totals.gst_type);
        let inv_type = inv_type_s.as_str();
        let prefix = prefix_s.as_str();

        let fy = india_fy_code(now_ts);
        let seq = next_seq(&tx, &format!("inv:{prefix}:{fy}"))?;
        let inv_number = format!("{prefix}-{fy}-{seq:04}");
        let inv_id = new_uuid();

        let seller_snapshot = build_seller_tax_snapshot_tx(&tx, &totals.tax_regime, &totals.gst_type);
        tx.execute(
            "INSERT INTO invoices (id, order_id, invoice_number, invoice_type, subtotal_minor, discount_minor, charges_minor, charges_breakdown, tax_minor, round_off_minor, grand_total_minor, paid_minor, refunded_minor, tax_breakdown, line_items, status, tax_regime, seller_tax_snapshot, supply_type, customer_id, reprint_count, original_printed_at, created_by_name, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 0, 0, ?12, ?13, 'UNPAID', ?14, ?15, 'B2C', ?16, 0, NULL, ?17, ?18)",
            params![
                inv_id, order_id, inv_number, inv_type,
                totals.subtotal_minor, totals.discount_minor, totals.charges_minor,
                Value::Array(totals.charges_breakdown).to_string(),
                totals.tax_minor, totals.round_off_minor, totals.grand_total_minor,
                Value::Array(totals.tax_breakdown).to_string(),
                Value::Array(totals.line_items).to_string(),
                totals.tax_regime, seller_snapshot.to_string(),
                totals.customer_id, actor_name, now_ts,
            ],
        )?;

        tx.execute(
            "UPDATE orders SET status = 'BILLED', charges_minor = ?2, updated_at = ?3 WHERE id = ?1",
            params![order_id, totals.charges_minor, now_ts],
        )?;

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

        let (order_id, grand_total, already_paid, inv_status, inv_type, existing_tax_raw): (String, i64, i64, String, String, String) = tx
            .query_row(
                "SELECT order_id, grand_total_minor, paid_minor, status, invoice_type, tax_breakdown FROM invoices WHERE id = ?1",
                params![input.invoice_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .map_err(|_| anyhow!("Invoice not found"))?;
        let validated_gstin: Option<String> = match input.buyer_gstin.map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => Some(validate_indian_gstin(raw)?),
            None => None,
        };
        if input.supply_type.eq_ignore_ascii_case("B2B") && validated_gstin.is_none() {
            return Err(anyhow!("Buyer GSTIN is required for B2B tax invoices."));
        }
        let seller_state_code: Option<String> = tx
            .query_row("SELECT gst_state_code FROM outlet_snapshot LIMIT 1", [], |r| r.get(0))
            .ok()
            .flatten();
        let final_tax_breakdown = reclassify_tax_breakdown_for_supply(
            &existing_tax_raw,
            seller_state_code.as_deref(),
            validated_gstin.as_deref(),
            input.supply_type,
        );
        if inv_status == "CANCELLED" {
            return Err(anyhow!("Cannot settle a cancelled invoice"));
        }
        if inv_status == "PAID" {
            return Err(anyhow!("Invoice is already fully settled"));
        }
        if inv_type == "CREDIT_NOTE" {
            return Err(anyhow!("Cannot settle a credit note"));
        }
        let remaining_due = (grand_total - already_paid).max(0);
        let requested_total: i64 = input.tenders.iter().filter(|t| t.amount_minor > 0).map(|t| t.amount_minor).sum();
        if requested_total <= 0 {
            return Err(anyhow!("Enter a payment amount greater than zero"));
        }
        if requested_total > remaining_due {
            return Err(anyhow!("Total tender amount exceeds remaining balance due"));
        }
        for t in input.tenders {
            if t.amount_minor < 0 {
                return Err(anyhow!("Tender amount cannot be negative"));
            }
            if t.amount_minor > 0 && t.tender_type.trim().is_empty() {
                return Err(anyhow!("Select a valid payment mode"));
            }
            if t.amount_minor > 0
                && t.tender_type.eq_ignore_ascii_case("CASH")
                && let Some(tendered) = t.tendered_minor
                && tendered < t.amount_minor
            {
                return Err(anyhow!("Cash tendered cannot be less than cash amount due"));
            }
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
            "UPDATE invoices SET paid_minor = ?2, status = ?3, supply_type = ?4, buyer_gstin = COALESCE(?5, buyer_gstin), customer_id = COALESCE(?6, customer_id), tax_breakdown = ?7 WHERE id = ?1",
            params![input.invoice_id, new_paid, next_status, input.supply_type, validated_gstin.as_deref(), input.customer_id, final_tax_breakdown],
        )?;
        if next_status == "PAID" {
            if let Err(e) = crate::db::inventory::on_invoice_settled_inventory_hook(
                &tx, input.invoice_id, input.actor_name, input.now_ts,
            ) {
                tracing::warn!("inventory deduction skipped for invoice {}: {e}", input.invoice_id);
            }
            tx.execute("UPDATE orders SET status = 'CLOSED', updated_at = ?2 WHERE id = ?1", params![order_id, input.now_ts])?;
            let table_id: Option<String> = tx
                .query_row("SELECT table_id FROM orders WHERE id = ?1", params![order_id], |r| r.get(0))
                .ok()
                .flatten();
            if let Some(tid) = table_id {
                let remaining_active: i64 = tx.query_row(
                    "SELECT COUNT(*) FROM orders WHERE table_id = ?1 AND status IN ('HOLD', 'OPEN', 'BILLED')",
                    params![tid],
                    |r| r.get(0),
                )?;
                if remaining_active == 0 {
                    tx.execute("DELETE FROM table_sessions WHERE table_id = ?1", params![tid])?;
                }
            } else {
                tx.execute("DELETE FROM table_sessions WHERE active_order_id = ?1", params![order_id])?;
            }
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

    /// Cancels an UNPAID invoice (preserving its sequential number for GST Rule 46(b)) and reopens its order.
    /// Paid or partially paid invoices cannot be cancelled — issue a formal Credit Note refund instead.
    pub fn cancel_invoice(&self, invoice_id: &str, reason: &str, actor: &str, approver: Option<&str>, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let order_id: String = tx
            .query_row("SELECT order_id FROM invoices WHERE id = ?1", params![invoice_id], |r| r.get(0))
            .map_err(|_| anyhow!("Invoice not found"))?;
        void_unpaid_invoice_and_reopen_tx(&tx, invoice_id, reason, actor, approver, "CANCEL_INVOICE", now_ts)?;
        let out = load_order_detail_tx(&tx, &order_id)?;
        tx.commit()?;
        Ok(out)
    }

    /// Changes the tender mode (e.g. CASH <-> UPI) on a settled payment BEFORE Day-End Z-Report.
    /// GST invoice number, items, tax, and grand total remain 100% immutable.
    /// Blocked for CREDIT/Khata to avoid silently rewriting customer ledgers.
    #[allow(clippy::too_many_arguments)]
    pub fn change_invoice_tender(
        &self,
        invoice_id: &str,
        payment_id: &str,
        new_tender_type: &str,
        psp_ref: Option<&str>,
        reason: &str,
        actor: &str,
        approver: Option<&str>,
        now_ts: i64,
    ) -> Result<Value> {
        let new_tender = new_tender_type.trim().to_ascii_uppercase();
        if new_tender.is_empty() {
            return Err(anyhow!("Select a new payment mode."));
        }
        if new_tender == "CREDIT" {
            return Err(anyhow!("Cannot switch a settled payment to Credit / Khata."));
        }
        if reason.trim().len() < 2 {
            return Err(anyhow!("Enter a reason for changing the payment mode."));
        }
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let (order_id, inv_no, inv_created_at, inv_status, refunded_minor): (String, String, i64, String, i64) = tx
            .query_row(
                "SELECT order_id, invoice_number, created_at, status, refunded_minor FROM invoices WHERE id = ?1",
                params![invoice_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .map_err(|_| anyhow!("Invoice not found."))?;
        if inv_status == "CANCELLED" {
            return Err(anyhow!("Cannot change payment mode on a cancelled invoice."));
        }
        if refunded_minor > 0 {
            return Err(anyhow!("Cannot change payment mode after a refund / credit note has been issued."));
        }
        let last_z_ts: i64 = tx
            .query_row("SELECT COALESCE(MAX(created_at), 0) FROM day_end_reports", [], |r| r.get(0))
            .unwrap_or(0);
        if inv_created_at <= last_z_ts {
            return Err(anyhow!("This tax invoice belongs to a sealed Fiscal Day-Close (Z-Close) and cannot be modified."));
        }

        let (old_tender, amount_minor, tendered_minor, tip_minor, customer_id, created_by, created_at, pay_type): (
            String, i64, Option<i64>, i64, Option<String>, String, i64, String
        ) = tx
            .query_row(
                "SELECT tender_type, amount_minor, tendered_minor, tip_minor, customer_id, created_by_name, created_at, payment_type FROM payments WHERE id = ?1 AND invoice_id = ?2",
                params![payment_id, invoice_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)),
            )
            .map_err(|_| anyhow!("Payment entry not found on this invoice."))?;
        if pay_type != "PAYMENT" {
            return Err(anyhow!("Only regular payments can have their mode changed."));
        }
        if old_tender == "CREDIT" {
            return Err(anyhow!("Credit / Khata payments cannot be changed via mode correction."));
        }
        if old_tender == new_tender {
            return Err(anyhow!("New payment mode is the same as the current mode ({old_tender})."));
        }

        let next_ref = psp_ref.map(str::trim).filter(|s| !s.is_empty());
        tx.execute(
            "UPDATE payments SET tender_type = ?2, psp_ref = COALESCE(?3, psp_ref) WHERE id = ?1",
            params![payment_id, new_tender, next_ref],
        )?;
        record_pos_audit_tx(
            &tx,
            AuditEventInput {
                action: "CHANGE_TENDER",
                entity_type: "invoice",
                entity_id: Some(invoice_id),
                actor_name: actor,
                approved_by_name: approver,
                reason: reason.trim(),
                metadata: json!({
                    "invoice_number": inv_no,
                    "payment_id": payment_id,
                    "old_tender": old_tender,
                    "new_tender": new_tender,
                    "amount_minor": amount_minor,
                }),
                now_ts,
            },
        )?;
        enqueue_outbox_tx(
            &tx,
            "PAYMENT_RECORD",
            &json!({
                "id": payment_id, "invoice_id": invoice_id, "order_id": order_id,
                "payment_type": "PAYMENT", "tender_type": new_tender,
                "amount_minor": amount_minor, "tendered_minor": tendered_minor, "tip_minor": tip_minor,
                "psp_ref": next_ref, "customer_id": customer_id,
                "created_by_name": created_by, "created_at": created_at,
            }),
            now_ts,
        )?;
        let out = load_order_detail_tx(&tx, &order_id)?;
        tx.commit()?;
        Ok(out)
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
        restock_order_item_ids: &[String],
        waste_order_item_ids: &[String],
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

        // Proportionally reverse tax components using exact half-up rounding.
        let cn_tax_minor = if grand_total > 0 {
            ((tax_minor as i128 * refund_amount_minor as i128 + grand_total as i128 / 2) / grand_total as i128) as i64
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
                    ((amt as i128 * refund_amount_minor as i128 + grand_total as i128 / 2) / grand_total as i128) as i64
                } else {
                    0
                };
                let ratio_base = if grand_total > 0 {
                    ((tax_base as i128 * refund_amount_minor as i128 + grand_total as i128 / 2) / grand_total as i128) as i64
                } else {
                    0
                };
                json!({
                    "code": tb.get("code").cloned().unwrap_or_else(|| json!("GST")),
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
        if tender_up == "CREDIT" && customer_id.is_none() {
            return Err(anyhow!("Cannot issue a Khata CREDIT refund on an invoice with no customer linked."));
        }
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

        let new_refunded = prev_refunded + refund_amount_minor;
        let next_inv_status = if new_refunded >= grand_total { "REFUNDED" } else { "PARTIAL" };
        tx.execute(
            "UPDATE invoices SET refunded_minor = ?2, status = CASE WHEN status = 'PAID' THEN ?3 ELSE status END WHERE id = ?1",
            params![invoice_id, new_refunded, next_inv_status],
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

        let _ = crate::db::inventory::on_credit_note_inventory_hook(
            &tx,
            &cn_id,
            &cn_number,
            restock_order_item_ids,
            waste_order_item_ids,
            reason.trim(),
            actor,
            now_ts,
        );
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
        let show_hsn = settings.get("receipt_show_hsn").and_then(|v| v.as_bool()).unwrap_or(false);
        let show_breakup = settings.get("receipt_show_breakup").and_then(|v| v.as_bool()).unwrap_or(true);
        let bill_copies = settings
            .get("bill_copies")
            .and_then(|v| v.as_i64())
            .unwrap_or(1)
            .clamp(1, 3);
        if show_hsn
            && let Some(lines) = enriched.get_mut("line_items").and_then(|v| v.as_array_mut())
        {
            for ln in lines.iter_mut() {
                let already_has = ln
                    .get("hsn_sac_code")
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| !s.trim().is_empty());
                if already_has {
                    continue;
                }
                if let Some(oi_id) = ln.get("order_item_id").and_then(|v| v.as_str()) {
                    let hsn: Option<String> = conn
                        .query_row(
                            "SELECT m.hsn_sac_code FROM order_items oi JOIN menu_items m ON m.id = oi.menu_item_id WHERE oi.id = ?1",
                            params![oi_id],
                            |r| r.get(0),
                        )
                        .ok()
                        .flatten();
                    if let Some(code) = hsn.filter(|s| !s.trim().is_empty()) {
                        ln["hsn_sac_code"] = json!(code);
                    }
                }
            }
        }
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
                show_hsn,
                show_breakup,
                paper_width_mm: pr.paper_width_mm,
                open_drawer,
            });
            let b64 = base64::engine::general_purpose::STANDARD.encode(&raw);
            for _ in 0..bill_copies {
                let res = crate::db::ops::enqueue_print_job_raw_tx(
                    &conn, "RECEIPT", Some(&pr.id), Some(invoice_id), &txt, Some(&b64), now_ts,
                )?;
                job_ids.push(res);
            }
        }
        Ok(json!({ "ok": true, "jobs": job_ids }))
    }

    pub fn list_invoices(&self) -> Vec<Value> {
        let conn = self.conn();
        conn.prepare(
            "SELECT i.id, i.order_id, o.order_number, o.table_code, o.order_channel_code, i.invoice_number, i.invoice_type, i.subtotal_minor, i.discount_minor, i.charges_minor, i.charges_breakdown, i.tax_minor, i.round_off_minor, i.grand_total_minor, i.paid_minor, i.refunded_minor, i.tax_breakdown, i.line_items, i.status, i.supply_type, i.buyer_gstin, i.original_invoice_id, i.refund_reason, i.reprint_count, i.original_printed_at, i.created_by_name, i.created_at FROM invoices i JOIN orders o ON o.id = i.order_id ORDER BY i.created_at DESC LIMIT 200",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| {
                let cb: String = r.get(10)?;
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
                    "subtotal_minor": r.get::<_, i64>(7)?,
                    "discount_minor": r.get::<_, i64>(8)?,
                    "charges_minor": r.get::<_, i64>(9)?,
                    "charges_breakdown": serde_json::from_str::<Value>(&cb).unwrap_or_else(|_| json!([])),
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
