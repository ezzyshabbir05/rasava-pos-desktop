use anyhow::{anyhow, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::{enqueue_outbox_tx, new_uuid, LocalDb};

/// Effective gross consumption in base-unit thousandths accounting for prep/trim wastage %.
pub(crate) fn effective_ingredient_qty_th(qty_th: i64, wastage_pct_bps: i64) -> i64 {
    let bps = wastage_pct_bps.clamp(0, 9000) as i128;
    let denom = 10_000 - bps;
    ((qty_th as i128 * 10_000 + denom / 2) / denom) as i64
}

pub(crate) fn cost_minor_from_milli_paise(qty_th: i64, avg_mp: i64) -> i64 {
    if qty_th <= 0 || avg_mp <= 0 {
        return 0;
    }
    ((qty_th as i128 * avg_mp as i128 + 500_000) / 1_000_000) as i64
}

/// Deducts raw materials for a newly settled invoice (Petpooja model: triggered on PAID/close,
/// NEVER on KOT fire). Never blocks billing even if stock dips negative — negative stock surfaces
/// in Cloud variance reports. Idempotent via `invoices.inventory_deducted`.
pub(crate) fn deduct_recipes_for_invoice_tx(
    tx: &Connection,
    invoice_id: &str,
    actor_name: &str,
    now_ts: i64,
) -> Result<usize> {
    let row: Option<(i64, String, String)> = tx
        .query_row(
            "SELECT inventory_deducted, line_items, invoice_number FROM invoices WHERE id = ?1",
            params![invoice_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((already, lines_raw, inv_no)) = row else {
        return Ok(0);
    };
    if already != 0 {
        return Ok(0);
    }

    let lines: Vec<Value> = serde_json::from_str(&lines_raw).unwrap_or_default();
    let mut movements_count = 0usize;

    for ln in &lines {
        let Some(order_item_id) = ln.get("order_item_id").and_then(|v| v.as_str()) else {
            continue;
        };
        let qty_th = ln.get("quantity_thousandths").and_then(|v| v.as_i64()).unwrap_or(0);
        if qty_th <= 0 {
            continue;
        }
        let item_meta: Option<(Option<String>, Option<String>, String)> = tx
            .query_row(
                "SELECT menu_item_id, menu_item_variation_id, selected_modifiers FROM order_items WHERE id = ?1",
                params![order_item_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((menu_item_id, variation_id, mods_raw)) = item_meta else {
            continue;
        };

        // Resolve recipe: prefer variation override, else fall back to item recipe.
        let recipe_row: Option<(String, i64)> = if let Some(vid) = variation_id.as_deref() {
            tx.query_row(
                "SELECT id, yield_quantity_thousandths FROM recipes WHERE menu_item_variation_id = ?1 LIMIT 1",
                params![vid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
        } else {
            None
        }
        .or_else(|| {
            menu_item_id.as_deref().and_then(|mid| {
                tx.query_row(
                    "SELECT id, yield_quantity_thousandths FROM recipes WHERE menu_item_id = ?1 LIMIT 1",
                    params![mid],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .ok()
                .flatten()
            })
        });

        let mut recipe_batches: Vec<(String, i64, i64)> = Vec::new(); // (recipe_id, yield_th, sold_qty_th)
        if let Some((rid, yield_th)) = recipe_row {
            recipe_batches.push((rid, yield_th.max(1), qty_th));
        }

        // Also deduct recipes attached to selected add-ons and chosen combo components.
        if let Ok(mods) = serde_json::from_str::<Vec<Value>>(&mods_raw) {
            for m in mods {
                if let Some(addon_id) = m.get("addon_id").and_then(|v| v.as_str()) {
                    let mod_qty = m.get("qty").and_then(|v| v.as_i64()).unwrap_or(1).max(1);
                    if let Ok(Some((arid, ayield))) = tx
                        .query_row(
                            "SELECT id, yield_quantity_thousandths FROM recipes WHERE addon_item_id = ?1 LIMIT 1",
                            params![addon_id],
                            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
                        )
                        .optional()
                    {
                        recipe_batches.push((arid, ayield.max(1), qty_th * mod_qty));
                    }
                } else if let Some(cgi_id) = m.get("combo_group_item_id").and_then(|v| v.as_str()) {
                    let mod_qty = m.get("qty").and_then(|v| v.as_i64()).unwrap_or(1).max(1);
                    if let Ok(Some((comp_item_id, comp_var_id))) = tx
                        .query_row(
                            "SELECT menu_item_id, menu_item_variation_id FROM menu_item_combo_options WHERE id = ?1 LIMIT 1",
                            params![cgi_id],
                            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
                        )
                        .optional()
                    {
                        let comp_recipe: Option<(String, i64)> = if let Some(cvid) = comp_var_id.as_deref() {
                            tx.query_row(
                                "SELECT id, yield_quantity_thousandths FROM recipes WHERE menu_item_variation_id = ?1 LIMIT 1",
                                params![cvid],
                                |r| Ok((r.get(0)?, r.get(1)?)),
                            )
                            .optional()
                            .ok()
                            .flatten()
                        } else {
                            None
                        }
                        .or_else(|| {
                            tx.query_row(
                                "SELECT id, yield_quantity_thousandths FROM recipes WHERE menu_item_id = ?1 LIMIT 1",
                                params![comp_item_id],
                                |r| Ok((r.get(0)?, r.get(1)?)),
                            )
                            .optional()
                            .ok()
                            .flatten()
                        });
                        if let Some((crid, cyield)) = comp_recipe {
                            recipe_batches.push((crid, cyield.max(1), qty_th * mod_qty));
                        }
                    }
                }
            }
        }

        for (rid, yield_th, sold_th) in recipe_batches {
            let mut stmt = tx.prepare(
                "SELECT ri.raw_material_id, ri.quantity_thousandths, ri.wastage_pct_bps, rm.avg_unit_cost_milli_paise FROM recipe_ingredients ri JOIN raw_materials rm ON rm.id = ri.raw_material_id WHERE ri.recipe_id = ?1",
            )?;
            let ings: Vec<(String, i64, i64, i64)> = stmt
                .query_map(params![rid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .filter_map(|r| r.ok())
                .collect();
            drop(stmt);

            for (mid, ing_qty_th, waste_bps, avg_mp) in ings {
                let eff_qty_th = effective_ingredient_qty_th(ing_qty_th, waste_bps);
                let deduct_th = ((eff_qty_th as i128 * sold_th as i128 + (yield_th as i128 / 2)) / yield_th as i128) as i64;
                if deduct_th <= 0 {
                    continue;
                }
                let cost = cost_minor_from_milli_paise(deduct_th, avg_mp);
                let mv_id = new_uuid();
                tx.execute(
                    "UPDATE raw_materials SET current_stock_thousandths = current_stock_thousandths - ?2 WHERE id = ?1",
                    params![mid, deduct_th],
                )?;
                tx.execute(
                    "INSERT INTO local_stock_movements (id, raw_material_id, movement_type, quantity_delta_thousandths, cost_minor, reference_id, notes, created_at) VALUES (?1, ?2, 'SALE_DEDUCTION', ?3, ?4, ?5, ?6, ?7)",
                    params![mv_id, mid, -deduct_th, cost, invoice_id, inv_no, now_ts],
                )?;
                enqueue_outbox_tx(
                    tx,
                    "STOCK_MOVEMENT",
                    &json!({
                        "id": mv_id,
                        "raw_material_id": mid,
                        "movement_type": "SALE_DEDUCTION",
                        "quantity_delta_thousandths": -deduct_th,
                        "cost_minor": cost,
                        "reference_type": "INVOICE",
                        "reference_id": invoice_id,
                        "notes": format!("Bill {inv_no}"),
                        "actor_name": actor_name,
                        "created_at": now_ts,
                    }),
                    now_ts,
                )?;
                movements_count += 1;
            }
        }
    }

    tx.execute("UPDATE invoices SET inventory_deducted = 1 WHERE id = ?1", params![invoice_id])?;
    Ok(movements_count)
}

/// Reverses all prior `SALE_DEDUCTION` movements for a cancelled invoice (`REFUND_REVERSAL`).
pub(crate) fn reverse_inventory_for_invoice_tx(
    tx: &Connection,
    invoice_id: &str,
    reason: &str,
    actor_name: &str,
    now_ts: i64,
) -> Result<usize> {
    let mut stmt = tx.prepare(
        "SELECT raw_material_id, quantity_delta_thousandths, cost_minor FROM local_stock_movements WHERE reference_id = ?1 AND movement_type = 'SALE_DEDUCTION'",
    )?;
    let rows: Vec<(String, i64, i64)> = stmt
        .query_map(params![invoice_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .filter_map(|r| r.ok())
        .collect();
    drop(stmt);

    let mut count = 0usize;
    for (mid, delta_neg, cost) in rows {
        let restore = -delta_neg;
        if restore <= 0 {
            continue;
        }
        let mv_id = new_uuid();
        tx.execute(
            "UPDATE raw_materials SET current_stock_thousandths = current_stock_thousandths + ?2 WHERE id = ?1",
            params![mid, restore],
        )?;
        tx.execute(
            "INSERT INTO local_stock_movements (id, raw_material_id, movement_type, quantity_delta_thousandths, cost_minor, reference_id, notes, created_at) VALUES (?1, ?2, 'REFUND_REVERSAL', ?3, ?4, ?5, ?6, ?7)",
            params![mv_id, mid, restore, cost, invoice_id, reason, now_ts],
        )?;
        enqueue_outbox_tx(
            tx,
            "STOCK_MOVEMENT",
            &json!({
                "id": mv_id,
                "raw_material_id": mid,
                "movement_type": "REFUND_REVERSAL",
                "quantity_delta_thousandths": restore,
                "cost_minor": cost,
                "reference_type": "INVOICE_CANCEL",
                "reference_id": invoice_id,
                "notes": reason,
                "actor_name": actor_name,
                "created_at": now_ts,
            }),
            now_ts,
        )?;
        count += 1;
    }
    tx.execute("UPDATE invoices SET inventory_deducted = 0 WHERE id = ?1", params![invoice_id])?;
    Ok(count)
}

impl LocalDb {
    pub fn get_inventory_cursor(&self) -> i64 {
        let conn = self.conn();
        conn.query_row("SELECT inventory_version FROM sync_cursors WHERE id = 1", [], |r| r.get(0))
            .unwrap_or(0)
    }

    pub fn save_inventory_cursor(&self, version: i64) {
        let conn = self.conn();
        let _ = conn.execute(
            "UPDATE sync_cursors SET inventory_version = ?1 WHERE id = 1",
            params![version],
        );
    }

    pub fn save_inventory_bundle(&self, bundle: &Value) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        tx.execute("DELETE FROM recipe_ingredients", [])?;
        tx.execute("DELETE FROM recipes", [])?;
        tx.execute("DELETE FROM raw_materials", [])?;

        if let Some(mats) = bundle.get("raw_materials").and_then(|v| v.as_array()) {
            for m in mats {
                let Some(id) = m.get("id").and_then(|v| v.as_str()) else { continue };
                tx.execute(
                    "INSERT INTO raw_materials (id, name, category, base_unit_code, current_stock_thousandths, reorder_level_thousandths, avg_unit_cost_milli_paise, version) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        id,
                        m.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                        m.get("category").and_then(|v| v.as_str()).unwrap_or("General"),
                        m.get("base_unit_code").and_then(|v| v.as_str()).unwrap_or("g"),
                        m.get("current_stock_thousandths").and_then(|v| v.as_i64()).unwrap_or(0),
                        m.get("reorder_level_thousandths").and_then(|v| v.as_i64()).unwrap_or(0),
                        m.get("avg_unit_cost_milli_paise").and_then(|v| v.as_i64()).unwrap_or(0),
                        m.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }
        if let Some(recs) = bundle.get("recipes").and_then(|v| v.as_array()) {
            for r in recs {
                let Some(id) = r.get("id").and_then(|v| v.as_str()) else { continue };
                tx.execute(
                    "INSERT INTO recipes (id, menu_item_id, menu_item_variation_id, addon_item_id, yield_quantity_thousandths, version) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        id,
                        r.get("menu_item_id").and_then(|v| v.as_str()),
                        r.get("menu_item_variation_id").and_then(|v| v.as_str()),
                        r.get("addon_item_id").and_then(|v| v.as_str()),
                        r.get("yield_quantity_thousandths").and_then(|v| v.as_i64()).unwrap_or(1000).max(1),
                        r.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }
        if let Some(ings) = bundle.get("recipe_ingredients").and_then(|v| v.as_array()) {
            for i in ings {
                let (Some(rid), Some(mid)) = (
                    i.get("recipe_id").and_then(|v| v.as_str()),
                    i.get("raw_material_id").and_then(|v| v.as_str()),
                ) else {
                    continue;
                };
                tx.execute(
                    "INSERT INTO recipe_ingredients (recipe_id, raw_material_id, quantity_thousandths, wastage_pct_bps) VALUES (?1, ?2, ?3, ?4)",
                    params![
                        rid,
                        mid,
                        i.get("quantity_thousandths").and_then(|v| v.as_i64()).unwrap_or(0).max(1),
                        i.get("wastage_pct_bps").and_then(|v| v.as_i64()).unwrap_or(0).clamp(0, 9000),
                    ],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn list_low_stock_materials(&self) -> Vec<Value> {
        let conn = self.conn();
        conn.prepare(
            "SELECT id, name, category, base_unit_code, current_stock_thousandths, reorder_level_thousandths FROM raw_materials WHERE current_stock_thousandths <= reorder_level_thousandths ORDER BY name ASC",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "category": r.get::<_, String>(2)?,
                    "base_unit_code": r.get::<_, String>(3)?,
                    "current_stock_thousandths": r.get::<_, i64>(4)?,
                    "reorder_level_thousandths": r.get::<_, i64>(5)?,
                }))
            })
            .ok()
            .map(|rs| rs.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default()
    }

    pub fn list_all_materials(&self) -> Vec<Value> {
        let conn = self.conn();
        conn.prepare(
            "SELECT id, name, category, base_unit_code, current_stock_thousandths, reorder_level_thousandths FROM raw_materials ORDER BY category ASC, name ASC",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "category": r.get::<_, String>(2)?,
                    "base_unit_code": r.get::<_, String>(3)?,
                    "current_stock_thousandths": r.get::<_, i64>(4)?,
                    "reorder_level_thousandths": r.get::<_, i64>(5)?,
                }))
            })
            .ok()
            .map(|rs| rs.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default()
    }

    pub fn log_local_wastage(
        &self,
        raw_material_id: &str,
        qty_th: i64,
        reason: &str,
        notes: &str,
        actor_name: &str,
        now_ts: i64,
    ) -> Result<Value> {
        if qty_th <= 0 {
            return Err(anyhow!("Wastage quantity must be positive."));
        }
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let avg_mp: i64 = tx
            .query_row(
                "SELECT avg_unit_cost_milli_paise FROM raw_materials WHERE id = ?1",
                params![raw_material_id],
                |r| r.get(0),
            )
            .map_err(|_| anyhow!("Raw material not found locally."))?;
        let cost = cost_minor_from_milli_paise(qty_th, avg_mp);
        let wid = new_uuid();
        let mv_id = new_uuid();

        tx.execute(
            "UPDATE raw_materials SET current_stock_thousandths = current_stock_thousandths - ?2 WHERE id = ?1",
            params![raw_material_id, qty_th],
        )?;
        tx.execute(
            "INSERT INTO local_stock_movements (id, raw_material_id, movement_type, quantity_delta_thousandths, cost_minor, reference_id, notes, created_at) VALUES (?1, ?2, 'WASTAGE', ?3, ?4, ?5, ?6, ?7)",
            params![mv_id, raw_material_id, -qty_th, cost, wid, notes, now_ts],
        )?;
        enqueue_outbox_tx(
            &tx,
            "WASTAGE_LOG",
            &json!({
                "id": wid,
                "raw_material_id": raw_material_id,
                "quantity_thousandths": qty_th,
                "reason": reason.trim().to_ascii_uppercase(),
                "cost_minor": cost,
                "notes": notes,
                "actor_name": actor_name,
                "created_at": now_ts,
            }),
            now_ts,
        )?;
        enqueue_outbox_tx(
            &tx,
            "STOCK_MOVEMENT",
            &json!({
                "id": mv_id,
                "raw_material_id": raw_material_id,
                "movement_type": "WASTAGE",
                "quantity_delta_thousandths": -qty_th,
                "cost_minor": cost,
                "reference_type": "WASTAGE",
                "reference_id": wid,
                "notes": notes,
                "actor_name": actor_name,
                "created_at": now_ts,
            }),
            now_ts,
        )?;
        tx.commit()?;
        Ok(json!({ "id": wid, "cost_minor": cost }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::pos::{AddOrderItemInput, CreateOrderInput, SettleInvoiceInput, TenderInput};

    #[test]
    fn petpooja_bill_settle_deduction_and_cancel_reversal() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-inv-test-{}", uuid::Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();
        let now = 1_800_000_000;

        db.save_catalog_bundle(&json!({
            "categories": [{ "id": "c1", "name": "Curries", "display_order": 1, "is_active": true, "version": 1 }],
            "items": [{ "id": "i1", "category_id": "c1", "category_name": "Curries", "name": "Paneer Butter Masala", "dietary_type": "VEG", "base_price_minor": 30_000, "kitchen_station": "KITCHEN", "is_available": true, "is_active": true, "version": 1 }],
            "price_overrides": []
        })).unwrap();

        // 1 kg Paneer @ ₹400/kg (40_000 paise -> 40_000_000 mp/kg)
        db.save_inventory_bundle(&json!({
            "raw_materials": [{
                "id": "rm_pan", "name": "Paneer", "category": "Dairy", "base_unit_code": "kg",
                "current_stock_thousandths": 1000, "reorder_level_thousandths": 500,
                "avg_unit_cost_milli_paise": 40_000_000, "version": 1
            }],
            "recipes": [{ "id": "rec1", "menu_item_id": "i1", "yield_quantity_thousandths": 1000, "version": 1 }],
            "recipe_ingredients": [{ "recipe_id": "rec1", "raw_material_id": "rm_pan", "quantity_thousandths": 200, "wastage_pct_bps": 2000 }]
        })).unwrap();

        // Order 2 portions, fire KOT -> stock MUST remain 1000 (Petpooja rule: no KOT deduction!)
        let ord = db.create_or_get_order(&CreateOrderInput {
            order_channel_code: "TAKEAWAY", table_id: None, customer_id: None, guest_name: "", guest_phone: "",
            delivery_address: "", hold: false, actor_name: "Staff", now_ts: now,
        }).unwrap();
        let oid = ord["id"].as_str().unwrap();
        db.add_order_item(&AddOrderItemInput { order_id: oid, item_id: "i1", variation_id: None, open_price_minor: None, quantity_thousandths: 2000, modifiers: &json!([]), note: "", now_ts: now }).unwrap();
        db.fire_kot(oid, "Staff", now + 1).unwrap();
        assert_eq!(db.list_all_materials()[0]["current_stock_thousandths"], 1000);

        // Generate & Settle bill -> stock MUST deduct 2 * (200 / 0.8) = 500g -> remaining 500g (triggers low stock alert!)
        let bill = db.generate_bill(oid, None, None, "Manager", now + 2).unwrap();
        let inv_id = bill["invoice_id"].as_str().unwrap();
        db.settle_invoice(&SettleInvoiceInput {
            invoice_id: inv_id, customer_id: None, supply_type: "B2C", buyer_tax_id: None,
            tenders: &[TenderInput { tender_type: "CASH".into(), amount_minor: 60_000, tendered_minor: Some(60_000), tip_minor: 0, psp_ref: None, customer_id: None }],
            actor_name: "Manager", now_ts: now + 3,
        }).unwrap();
        assert_eq!(db.list_all_materials()[0]["current_stock_thousandths"], 500);
        assert_eq!(db.list_low_stock_materials().len(), 1);

        // Cancel invoice -> stock restores to 1000g
        db.cancel_invoice(inv_id, "Guest cancelled", "Manager", None, now + 4).unwrap();
        assert_eq!(db.list_all_materials()[0]["current_stock_thousandths"], 1000);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn combo_inventory_deduction_and_inline_addon_rules() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-combo-inv-test-{}", uuid::Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();
        let now = 1_800_000_000;

        db.save_catalog_bundle(&json!({
            "categories": [{ "id": "c1", "name": "Menu", "display_order": 1, "is_active": true, "version": 1 }],
            "items": [
                { "id": "pizza", "category_id": "c1", "category_name": "Menu", "name": "Margherita", "dietary_type": "VEG", "base_price_minor": 20_000, "packing_charge_minor": 2_000, "has_variations": true, "has_variation_addons": true, "is_available": true, "is_active": true, "version": 1 },
                { "id": "drink", "category_id": "c1", "category_name": "Menu", "name": "Cola", "dietary_type": "VEG", "base_price_minor": 5_000, "is_available": true, "is_active": true, "version": 1 },
                { "id": "combo", "category_id": "c1", "category_name": "Menu", "name": "Meal Combo", "item_type": "COMBO", "dietary_type": "VEG", "base_price_minor": 24_000, "is_available": true, "is_active": true, "version": 1 }
            ],
            "menu_item_variations": [
                { "id": "v_mini", "menu_item_id": "pizza", "name": "Mini", "price_minor": 12_000, "packing_charge_minor": 0, "is_default": false, "is_available": true, "is_active": true, "display_order": 1, "version": 1 },
                { "id": "v_med", "menu_item_id": "pizza", "name": "Medium", "price_minor": 22_000, "packing_charge_minor": null, "is_default": true, "is_available": true, "is_active": true, "display_order": 2, "version": 1 }
            ],
            "addon_groups": [
                { "id": "ag_med", "menu_item_id": "pizza", "menu_item_variation_id": "v_med", "name": "Medium Toppings", "min_select": 0, "max_select": 2, "display_order": 1, "is_active": true, "version": 1 },
                { "id": "ag_drink", "menu_item_id": "drink", "menu_item_variation_id": null, "name": "Ice Level", "min_select": 0, "max_select": 1, "display_order": 1, "is_active": true, "version": 1 }
            ],
            "addon_items": [
                { "id": "ai_olive", "addon_group_id": "ag_med", "name": "Olives", "dietary_type": "VEG", "price_minor": 3_000, "is_available": true, "is_active": true, "display_order": 1, "version": 1 },
                { "id": "ai_ice", "addon_group_id": "ag_drink", "name": "Extra Ice", "dietary_type": "VEG", "price_minor": 0, "is_available": true, "is_active": true, "display_order": 1, "version": 1 }
            ],
            "menu_item_combo_groups": [
                { "id": "cg1", "combo_menu_item_id": "combo", "name": "Choose Drink", "min_select": 1, "max_select": 1, "display_order": 1 }
            ],
            "menu_item_combo_options": [
                { "id": "co1", "combo_group_id": "cg1", "menu_item_id": "drink", "menu_item_variation_id": null, "price_delta_minor": 0, "is_default": true, "display_order": 1 }
            ],
            "price_overrides": []
        })).unwrap();

        db.save_inventory_bundle(&json!({
            "raw_materials": [{
                "id": "rm_syrup", "name": "Cola Syrup", "category": "Beverage", "base_unit_code": "l",
                "current_stock_thousandths": 5000, "reorder_level_thousandths": 500,
                "avg_unit_cost_milli_paise": 10_000_000, "version": 1
            }],
            "recipes": [{ "id": "rec_drink", "menu_item_id": "drink", "yield_quantity_thousandths": 1000, "version": 1 }],
            "recipe_ingredients": [{ "recipe_id": "rec_drink", "raw_material_id": "rm_syrup", "quantity_thousandths": 250, "wastage_pct_bps": 0 }]
        })).unwrap();

        let ord = db.create_or_get_order(&CreateOrderInput {
            order_channel_code: "TAKEAWAY", table_id: None, customer_id: None, guest_name: "", guest_phone: "",
            delivery_address: "", hold: false, actor_name: "Staff", now_ts: now,
        }).unwrap();
        let oid = ord["id"].as_str().unwrap();

        // 1. Mini (packing=0 overrides dish 2000; has_variation_addons=true & empty Mini groups rejects Medium & foreign add-ons)
        assert!(db.add_order_item(&AddOrderItemInput {
            order_id: oid, item_id: "pizza", variation_id: Some("v_mini"), open_price_minor: None,
            quantity_thousandths: 1000, modifiers: &json!([{ "addon_id": "ai_olive", "qty": 1 }]), note: "", now_ts: now,
        }).is_err());
        assert!(db.add_order_item(&AddOrderItemInput {
            order_id: oid, item_id: "pizza", variation_id: Some("v_mini"), open_price_minor: None,
            quantity_thousandths: 1000, modifiers: &json!([{ "addon_id": "ai_ice", "qty": 1 }]), note: "", now_ts: now,
        }).is_err());
        let after_mini = db.add_order_item(&AddOrderItemInput {
            order_id: oid, item_id: "pizza", variation_id: Some("v_mini"), open_price_minor: None,
            quantity_thousandths: 1000, modifiers: &json!([]), note: "", now_ts: now,
        }).unwrap();
        assert_eq!(after_mini["items"][0]["packing_charge_minor"], 0);

        // 2. Medium (packing=NULL inherits 2000; Medium-owned add-on allowed & persists group_name)
        let after_med = db.add_order_item(&AddOrderItemInput {
            order_id: oid, item_id: "pizza", variation_id: Some("v_med"), open_price_minor: None,
            quantity_thousandths: 1000, modifiers: &json!([{ "addon_id": "ai_olive", "qty": 1 }]), note: "", now_ts: now,
        }).unwrap();
        assert_eq!(after_med["items"][1]["packing_charge_minor"], 2_000);
        assert_eq!(after_med["items"][1]["selected_modifiers"][0]["group_name"], "Medium Toppings");

        // 4. Combo sale deducts chosen component dish recipe (Cola: 2 * 250 = 500)
        db.add_order_item(&AddOrderItemInput {
            order_id: oid, item_id: "combo", variation_id: None, open_price_minor: None,
            quantity_thousandths: 2000, modifiers: &json!([{ "combo_group_item_id": "co1" }]), note: "", now_ts: now,
        }).unwrap();
        let bill = db.generate_bill(oid, None, None, "Manager", now + 1).unwrap();
        let inv_id = bill["invoice_id"].as_str().unwrap();
        let due = bill["order"]["invoices"][0]["grand_total_minor"].as_i64().unwrap();
        db.settle_invoice(&SettleInvoiceInput {
            invoice_id: inv_id, customer_id: None, supply_type: "B2C", buyer_tax_id: None,
            tenders: &[TenderInput { tender_type: "CASH".into(), amount_minor: due, tendered_minor: Some(due), tip_minor: 0, psp_ref: None, customer_id: None }],
            actor_name: "Manager", now_ts: now + 2,
        }).unwrap();
        assert_eq!(db.list_all_materials()[0]["current_stock_thousandths"], 4500);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
