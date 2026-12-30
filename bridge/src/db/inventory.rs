use anyhow::{anyhow, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};

use super::{enqueue_outbox_tx, new_uuid, LocalDb};

const MAX_RECIPE_DEPTH: usize = 5;

pub(crate) fn apply_yield_loss_th(net_base_th: i64, yield_loss_bps: i64) -> i64 {
    if net_base_th <= 0 {
        return 0;
    }
    let bps = yield_loss_bps.clamp(0, 9000) as i128;
    let denom = 10_000 - bps;
    ((net_base_th as i128 * 10_000 + denom / 2) / denom) as i64
}

pub(crate) fn convert_to_base_th(input_qty_th: i64, factor_to_base_th: i64) -> i64 {
    if input_qty_th <= 0 || factor_to_base_th <= 0 {
        return 0;
    }
    ((input_qty_th as i128 * factor_to_base_th as i128 + 500) / 1000) as i64
}

pub(crate) fn cost_minor_from_mp(base_qty_th: i64, avg_mp: i64) -> i64 {
    if base_qty_th <= 0 || avg_mp <= 0 {
        return 0;
    }
    ((base_qty_th as i128 * avg_mp as i128 + 500_000) / 1_000_000) as i64
}

pub(crate) fn is_inventory_tracked_tx(conn: &Connection) -> bool {
    let settings = crate::db::ops::load_outlet_settings_json_tx(conn);
    settings
        .get("inventory_mode")
        .and_then(|v| v.as_str())
        .unwrap_or("DISABLED")
        .eq_ignore_ascii_case("TRACKED")
}

fn deduction_mode_tx(conn: &Connection) -> String {
    let settings = crate::db::ops::load_outlet_settings_json_tx(conn);
    settings
        .get("inventory_deduction_mode")
        .and_then(|v| v.as_str())
        .unwrap_or("ON_SALE_ASYNC")
        .to_ascii_uppercase()
}

fn auto_unavailable_enabled_tx(conn: &Connection) -> bool {
    let settings = crate::db::ops::load_outlet_settings_json_tx(conn);
    settings
        .get("auto_unavailable_on_zero_stock")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

fn expand_recipe_recursive_tx(
    tx: &Connection,
    recipe_id: &str,
    yield_qty_th: i64,
    needed_qty_th: i64,
    depth: usize,
    out: &mut BTreeMap<String, i64>,
) -> Result<()> {
    if needed_qty_th <= 0 || yield_qty_th <= 0 {
        return Ok(());
    }
    let mut stmt = tx.prepare(
        "SELECT inventory_item_id, base_qty_th, yield_loss_bps FROM recipe_lines WHERE recipe_id = ?1",
    )?;
    let lines: Vec<(String, i64, i64)> = stmt
        .query_map(params![recipe_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .filter_map(|r| r.ok())
        .collect();
    drop(stmt);

    let y = yield_qty_th as i128;
    for (iid, base_qty_th, loss_bps) in lines {
        let gross = apply_yield_loss_th(base_qty_th, loss_bps);
        let req_th = ((gross as i128 * needed_qty_th as i128 + y / 2) / y) as i64;
        if req_th <= 0 {
            continue;
        }
        // Only expand recursively if SEMI_FINISHED sub-recipe exists AND depth allows
        let sub: Option<(String, i64)> = if depth < MAX_RECIPE_DEPTH {
            tx.query_row(
                "SELECT id, yield_qty_th FROM recipes WHERE target_type = 'INVENTORY_ITEM' AND target_id = ?1 LIMIT 1",
                params![iid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
        } else {
            None
        };
        if let Some((sub_rid, sub_yield)) = sub {
            expand_recipe_recursive_tx(tx, &sub_rid, sub_yield.max(1), req_th, depth + 1, out)?;
        } else {
            *out.entry(iid).or_insert(0) += req_th;
        }
    }
    Ok(())
}

/// Decoupled post-settlement inventory hook.
/// - Pure O(1) NO-OP when `inventory_mode != 'TRACKED'` or `deduction_mode != 'ON_SALE_ASYNC'`.
/// - Never blocks billing if stock goes negative.
/// - Uses append-only `local_stock_ledger` with `idempotency_key` so offline sync never clobbers deltas.
pub(crate) fn on_invoice_settled_inventory_hook(
    tx: &Connection,
    invoice_id: &str,
    actor_name: &str,
    now_ts: i64,
) -> Result<usize> {
    if !is_inventory_tracked_tx(tx) {
        return Ok(0);
    }
    if deduction_mode_tx(tx) != "ON_SALE_ASYNC" {
        return Ok(0);
    }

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
    let mut totals: BTreeMap<String, i64> = BTreeMap::new();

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

        // 1. Direct PACKAGED link on menu item (zero boilerplate recipe!)
        let direct_item: Option<String> = menu_item_id
            .as_deref()
            .and_then(|mid| {
                tx.query_row(
                    "SELECT direct_inventory_item_id FROM menu_items WHERE id = ?1",
                    params![mid],
                    |r| r.get::<_, Option<String>>(0),
                )
                .ok()
                .flatten()
            })
            .filter(|s| !s.is_empty());

        if let Some(diid) = direct_item {
            *totals.entry(diid).or_insert(0) += qty_th;
        } else {
            // 2. Variation override recipe -> Menu Item fallback recipe
            let recipe_row: Option<(String, i64)> = variation_id
                .as_deref()
                .and_then(|vid| {
                    tx.query_row(
                        "SELECT id, yield_qty_th FROM recipes WHERE target_type = 'VARIATION' AND target_id = ?1 LIMIT 1",
                        params![vid],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()
                    .ok()
                    .flatten()
                })
                .or_else(|| {
                    menu_item_id.as_deref().and_then(|mid| {
                        tx.query_row(
                            "SELECT id, yield_qty_th FROM recipes WHERE target_type = 'MENU_ITEM' AND target_id = ?1 LIMIT 1",
                            params![mid],
                            |r| Ok((r.get(0)?, r.get(1)?)),
                        )
                        .optional()
                        .ok()
                        .flatten()
                    })
                });
            if let Some((rid, yq)) = recipe_row {
                expand_recipe_recursive_tx(tx, &rid, yq.max(1), qty_th, 0, &mut totals)?;
            }
        }

        // 3. Add-on option recipes
        if let Ok(mods) = serde_json::from_str::<Vec<Value>>(&mods_raw) {
            for m in mods {
                let mod_qty = m.get("qty").and_then(|v| v.as_i64()).unwrap_or(1).max(1);
                if let Some(option_id) = m
                    .get("addon_option_id")
                    .or_else(|| m.get("addon_id"))
                    .and_then(|v| v.as_str())
                    && let Some((arid, ayield)) = tx
                        .query_row(
                            "SELECT id, yield_qty_th FROM recipes WHERE target_type = 'ADDON_OPTION' AND target_id = ?1 LIMIT 1",
                            params![option_id],
                            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
                        )
                        .optional()?
                {
                    expand_recipe_recursive_tx(tx, &arid, ayield.max(1), qty_th * mod_qty, 0, &mut totals)?;
                }
            }
        }
    }

    let auto_unavailable = auto_unavailable_enabled_tx(tx);
    let mut written = 0usize;
    for (iid, deduct_th) in totals {
        if deduct_th <= 0 {
            continue;
        }
        let meta: Option<(String, i64, i64)> = tx
            .query_row(
                "SELECT base_unit_code, avg_unit_cost_mp, cloud_stock_th FROM inventory_items WHERE id = ?1",
                params![iid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((base_unit, avg_mp, cloud_stock)) = meta else {
            continue;
        };
        let cost = cost_minor_from_mp(deduct_th, avg_mp);
        let idemp_key = format!("sale:{invoice_id}:{iid}");
        let mv_id = new_uuid();

        let inserted = tx.execute(
            "INSERT OR IGNORE INTO local_stock_ledger (id, idempotency_key, inventory_item_id, movement_type, unit_code, input_qty_th, base_delta_th, unit_cost_mp, total_cost_minor, reference_type, reference_id, notes, actor_name, synced, created_at) VALUES (?1,?2,?3,'SALE_DEPLETION',?4,?5,?5,?6,?7,'INVOICE',?8,?9,?10,0,?11)",
            params![mv_id, idemp_key, iid, base_unit, -deduct_th, avg_mp, cost, invoice_id, format!("Bill {inv_no}"), actor_name, now_ts],
        )?;
        if inserted > 0 {
            enqueue_outbox_tx(
                tx,
                "STOCK_LEDGER_ENTRY",
                &json!({
                    "id": mv_id,
                    "idempotency_key": idemp_key,
                    "inventory_item_id": iid,
                    "movement_type": "SALE_DEPLETION",
                    "unit_code": base_unit,
                    "input_qty_th": -deduct_th,
                    "base_delta_th": -deduct_th,
                    "unit_cost_mp": avg_mp,
                    "total_cost_minor": cost,
                    "reference_type": "INVOICE",
                    "reference_id": invoice_id,
                    "notes": format!("Bill {inv_no}"),
                    "actor_name": actor_name,
                    "created_at": now_ts,
                }),
                now_ts,
            )?;
            written += 1;

            if auto_unavailable {
                let pending_delta: i64 = tx
                    .query_row(
                        "SELECT COALESCE(SUM(base_delta_th), 0) FROM local_stock_ledger WHERE inventory_item_id = ?1 AND synced = 0",
                        params![iid],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
                if cloud_stock + pending_delta <= 0 {
                    let _ = tx.execute(
                        "UPDATE menu_items SET is_available = 0 WHERE direct_inventory_item_id = ?1 AND is_available = 1",
                        params![iid],
                    );
                }
            }
        }
    }

    tx.execute("UPDATE invoices SET inventory_deducted = 1 WHERE id = ?1", params![invoice_id])?;
    Ok(written)
}

/// Decoupled Credit Note inventory hook.
/// Never blindly restocks cooked food — only processes explicit `restock_order_item_ids` (REFUND_RESTOCK)
/// and `waste_order_item_ids` (WASTAGE_LOG). Pure O(1) no-op when `inventory_mode != 'TRACKED'`.
pub(crate) fn on_credit_note_inventory_hook(
    tx: &Connection,
    cn_id: &str,
    cn_number: &str,
    restock_order_item_ids: &[String],
    waste_order_item_ids: &[String],
    reason: &str,
    actor_name: &str,
    now_ts: i64,
) -> Result<()> {
    if !is_inventory_tracked_tx(tx) {
        return Ok(());
    }
    if restock_order_item_ids.is_empty() && waste_order_item_ids.is_empty() {
        return Ok(());
    }

    let resolve_items = |ids: &[String]| -> Result<BTreeMap<String, i64>> {
        let mut totals: BTreeMap<String, i64> = BTreeMap::new();
        for oid in ids {
            let row: Option<(Option<String>, Option<String>, i64, String)> = tx
                .query_row(
                    "SELECT menu_item_id, menu_item_variation_id, quantity_thousandths, selected_modifiers FROM order_items WHERE id = ?1",
                    params![oid],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            let Some((mid, vid, qty_th, mods_raw)) = row else { continue };
            if qty_th <= 0 { continue; }
            let direct: Option<String> = mid
                .as_deref()
                .and_then(|m| {
                    tx.query_row("SELECT direct_inventory_item_id FROM menu_items WHERE id = ?1", params![m], |r| r.get::<_, Option<String>>(0))
                        .ok()
                        .flatten()
                })
                .filter(|s| !s.is_empty());
            if let Some(diid) = direct {
                *totals.entry(diid).or_insert(0) += qty_th;
            } else {
                let rec: Option<(String, i64)> = vid
                    .as_deref()
                    .and_then(|v| {
                        tx.query_row("SELECT id, yield_qty_th FROM recipes WHERE target_type = 'VARIATION' AND target_id = ?1 LIMIT 1", params![v], |r| Ok((r.get(0)?, r.get(1)?)))
                            .optional().ok().flatten()
                    })
                    .or_else(|| {
                        mid.as_deref().and_then(|m| {
                            tx.query_row("SELECT id, yield_qty_th FROM recipes WHERE target_type = 'MENU_ITEM' AND target_id = ?1 LIMIT 1", params![m], |r| Ok((r.get(0)?, r.get(1)?)))
                                .optional().ok().flatten()
                        })
                    });
                if let Some((rid, yq)) = rec {
                    expand_recipe_recursive_tx(tx, &rid, yq.max(1), qty_th, 0, &mut totals)?;
                }
            }
            if let Ok(mods) = serde_json::from_str::<Vec<Value>>(&mods_raw) {
                for m in mods {
                    let mod_qty = m.get("qty").and_then(|v| v.as_i64()).unwrap_or(1).max(1);
                    if let Some(option_id) = m
                        .get("addon_option_id")
                        .or_else(|| m.get("addon_id"))
                        .and_then(|v| v.as_str())
                        && let Some((arid, ayield)) = tx
                            .query_row(
                                "SELECT id, yield_qty_th FROM recipes WHERE target_type = 'ADDON_OPTION' AND target_id = ?1 LIMIT 1",
                                params![option_id],
                                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
                            )
                            .optional()?
                    {
                        expand_recipe_recursive_tx(tx, &arid, ayield.max(1), qty_th * mod_qty, 0, &mut totals)?;
                    }
                }
            }
        }
        Ok(totals)
    };

    // 1. Explicit restock (e.g. unopened packaged items) -> positive REFUND_RESTOCK delta
    for (iid, qty_th) in resolve_items(restock_order_item_ids)? {
        if qty_th <= 0 { continue; }
        let meta: Option<(String, i64)> = tx
            .query_row("SELECT base_unit_code, avg_unit_cost_mp FROM inventory_items WHERE id = ?1", params![iid], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        let Some((base_u, avg_mp)) = meta else { continue };
        let cost = cost_minor_from_mp(qty_th, avg_mp);
        let idemp = format!("cn_restock:{cn_id}:{iid}");
        let mv_id = new_uuid();
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO local_stock_ledger (id, idempotency_key, inventory_item_id, movement_type, unit_code, input_qty_th, base_delta_th, unit_cost_mp, total_cost_minor, reference_type, reference_id, notes, actor_name, synced, created_at) VALUES (?1,?2,?3,'REFUND_RESTOCK',?4,?5,?5,?6,?7,'CREDIT_NOTE',?8,?9,?10,0,?11)",
            params![mv_id, idemp, iid, base_u, qty_th, avg_mp, cost, cn_id, format!("Restock {cn_number}: {reason}"), actor_name, now_ts],
        )?;
        if inserted > 0 {
            enqueue_outbox_tx(
                tx,
                "STOCK_LEDGER_ENTRY",
                &json!({
                    "id": mv_id, "idempotency_key": idemp, "inventory_item_id": iid,
                    "movement_type": "REFUND_RESTOCK", "unit_code": base_u,
                    "input_qty_th": qty_th, "base_delta_th": qty_th,
                    "unit_cost_mp": avg_mp, "total_cost_minor": cost,
                    "reference_type": "CREDIT_NOTE", "reference_id": cn_id,
                    "notes": format!("Restock {cn_number}: {reason}"),
                    "actor_name": actor_name, "created_at": now_ts,
                }),
                now_ts,
            )?;
        }
    }

    // 2. Explicit waste (e.g. returned cooked food -> logged as WASTAGE audit without double-deducting!)
    for (iid, qty_th) in resolve_items(waste_order_item_ids)? {
        if qty_th <= 0 { continue; }
        let meta: Option<(String, i64)> = tx
            .query_row("SELECT base_unit_code, avg_unit_cost_mp FROM inventory_items WHERE id = ?1", params![iid], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        let Some((base_u, avg_mp)) = meta else { continue };
        let cost = cost_minor_from_mp(qty_th, avg_mp);
        let wid = new_uuid();
        enqueue_outbox_tx(
            tx,
            "WASTAGE_LOG",
            &json!({
                "id": wid, "inventory_item_id": iid, "unit_code": base_u,
                "input_qty_th": qty_th, "base_qty_th": qty_th,
                "reason": "GUEST_RETURN", "cost_minor": cost,
                "notes": format!("{cn_number}: {reason}"),
                "actor_name": actor_name, "created_at": now_ts,
            }),
            now_ts,
        )?;
    }

    Ok(())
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
            "INSERT INTO sync_cursors (id, inventory_version) VALUES (1, ?1) ON CONFLICT(id) DO UPDATE SET inventory_version = excluded.inventory_version",
            params![version],
        );
    }

    pub fn is_inventory_tracked(&self) -> bool {
        let conn = self.conn();
        is_inventory_tracked_tx(&conn)
    }

    /// Delta-preserving inventory bundle sync:
    /// Refreshes definitions & `cloud_stock_th`, while keeping unsynced `local_stock_ledger` rows intact!
    pub fn save_inventory_bundle(&self, bundle: &Value) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        tx.execute("DELETE FROM recipe_lines", [])?;
        tx.execute("DELETE FROM recipes", [])?;
        tx.execute("DELETE FROM inventory_item_units", [])?;
        tx.execute("DELETE FROM inventory_items", [])?;

        if let Some(items) = bundle.get("inventory_items").and_then(|v| v.as_array()) {
            for m in items {
                let Some(id) = m.get("id").and_then(|v| v.as_str()) else { continue };
                tx.execute(
                    "INSERT INTO inventory_items (id, name, category, item_class, base_unit_code, cloud_stock_th, reorder_level_th, avg_unit_cost_mp, track_expiry, version) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
                    params![
                        id,
                        m.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                        m.get("category").and_then(|v| v.as_str()).unwrap_or("General"),
                        m.get("item_class").and_then(|v| v.as_str()).unwrap_or("RAW"),
                        m.get("base_unit_code").and_then(|v| v.as_str()).unwrap_or("g"),
                        m.get("cloud_stock_th").and_then(|v| v.as_i64()).unwrap_or(0),
                        m.get("reorder_level_th").and_then(|v| v.as_i64()).unwrap_or(0),
                        m.get("avg_unit_cost_mp").and_then(|v| v.as_i64()).unwrap_or(0),
                        i64::from(m.get("track_expiry").and_then(|v| v.as_bool()).unwrap_or(false)),
                        m.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }
        if let Some(units) = bundle.get("inventory_item_units").and_then(|v| v.as_array()) {
            for u in units {
                let (Some(iid), Some(uc)) = (
                    u.get("inventory_item_id").and_then(|v| v.as_str()),
                    u.get("unit_code").and_then(|v| v.as_str()),
                ) else { continue };
                tx.execute(
                    "INSERT INTO inventory_item_units (inventory_item_id, unit_code, factor_to_base_th) VALUES (?1,?2,?3)",
                    params![iid, uc, u.get("factor_to_base_th").and_then(|v| v.as_i64()).unwrap_or(1000).max(1)],
                )?;
            }
        }
        if let Some(recs) = bundle.get("recipes").and_then(|v| v.as_array()) {
            for r in recs {
                let (Some(id), Some(tt), Some(tid)) = (
                    r.get("id").and_then(|v| v.as_str()),
                    r.get("target_type").and_then(|v| v.as_str()),
                    r.get("target_id").and_then(|v| v.as_str()),
                ) else { continue };
                tx.execute(
                    "INSERT INTO recipes (id, target_type, target_id, yield_qty_th, yield_unit_code, version) VALUES (?1,?2,?3,?4,?5,?6)",
                    params![
                        id, tt, tid,
                        r.get("yield_qty_th").and_then(|v| v.as_i64()).unwrap_or(1000).max(1),
                        r.get("yield_unit_code").and_then(|v| v.as_str()).unwrap_or("pcs"),
                        r.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }
        if let Some(lines) = bundle.get("recipe_lines").and_then(|v| v.as_array()) {
            for l in lines {
                let (Some(rid), Some(iid)) = (
                    l.get("recipe_id").and_then(|v| v.as_str()),
                    l.get("inventory_item_id").and_then(|v| v.as_str()),
                ) else { continue };
                tx.execute(
                    "INSERT INTO recipe_lines (recipe_id, inventory_item_id, unit_code, input_qty_th, base_qty_th, yield_loss_bps) VALUES (?1,?2,?3,?4,?5,?6)",
                    params![
                        rid, iid,
                        l.get("unit_code").and_then(|v| v.as_str()).unwrap_or("g"),
                        l.get("input_qty_th").and_then(|v| v.as_i64()).unwrap_or(0).max(1),
                        l.get("base_qty_th").and_then(|v| v.as_i64()).unwrap_or(0).max(1),
                        l.get("yield_loss_bps").and_then(|v| v.as_i64()).unwrap_or(0).clamp(0, 9000),
                    ],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Computes live stock = `cloud_stock_th + SUM(unsynced local_stock_ledger.base_delta_th)`.
    pub fn list_all_items(&self) -> Vec<Value> {
        let conn = self.conn();
        if !is_inventory_tracked_tx(&conn) {
            return Vec::new();
        }
        let mut units_map: HashMap<String, Vec<Value>> = HashMap::new();
        if let Ok(mut ust) = conn.prepare("SELECT inventory_item_id, unit_code, factor_to_base_th FROM inventory_item_units ORDER BY factor_to_base_th ASC") {
            if let Ok(rows) = ust.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))) {
                for row in rows.flatten() {
                    units_map.entry(row.0).or_default().push(json!({ "unit_code": row.1, "factor_to_base_th": row.2 }));
                }
            }
        }
        conn.prepare(
            r#"
            SELECT ii.id, ii.name, ii.category, ii.item_class, ii.base_unit_code,
                   ii.cloud_stock_th + COALESCE((SELECT SUM(l.base_delta_th) FROM local_stock_ledger l WHERE l.inventory_item_id = ii.id AND l.synced = 0), 0) AS live_stock_th,
                   ii.reorder_level_th
            FROM inventory_items ii
            ORDER BY ii.category ASC, ii.name ASC
            "#,
        )
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| {
                let id: String = r.get(0)?;
                Ok(json!({
                    "id": id,
                    "name": r.get::<_, String>(1)?,
                    "category": r.get::<_, String>(2)?,
                    "item_class": r.get::<_, String>(3)?,
                    "base_unit_code": r.get::<_, String>(4)?,
                    "current_stock_th": r.get::<_, i64>(5)?,
                    "reorder_level_th": r.get::<_, i64>(6)?,
                    "units": units_map.remove(&id).unwrap_or_default(),
                }))
            })
            .ok()
            .map(|rs| rs.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default()
    }

    pub fn list_low_stock_items(&self) -> Vec<Value> {
        self.list_all_items()
            .into_iter()
            .filter(|it| {
                it["current_stock_th"].as_i64().unwrap_or(0)
                    <= it["reorder_level_th"].as_i64().unwrap_or(0)
            })
            .collect()
    }

    pub fn log_local_wastage(
        &self,
        inventory_item_id: &str,
        unit_code: &str,
        input_qty_th: i64,
        reason: &str,
        notes: &str,
        actor_name: &str,
        now_ts: i64,
    ) -> Result<Value> {
        if input_qty_th <= 0 {
            return Err(anyhow!("Wastage quantity must be positive."));
        }
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        if !is_inventory_tracked_tx(&tx) {
            return Err(anyhow!("Inventory tracking is disabled for this outlet."));
        }
        let (base_unit, avg_mp): (String, i64) = tx
            .query_row(
                "SELECT base_unit_code, avg_unit_cost_mp FROM inventory_items WHERE id = ?1",
                params![inventory_item_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|_| anyhow!("Inventory item not found locally."))?;
        let clean_uc = unit_code.trim().to_ascii_lowercase();
        let factor = if clean_uc.is_empty() || clean_uc == base_unit.to_ascii_lowercase() {
            1000
        } else {
            tx.query_row(
                "SELECT factor_to_base_th FROM inventory_item_units WHERE inventory_item_id = ?1 AND lower(unit_code) = ?2",
                params![inventory_item_id, clean_uc],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(1000)
        };
        let used_uc = if clean_uc.is_empty() { base_unit } else { clean_uc };
        let base_qty = convert_to_base_th(input_qty_th, factor).max(1);
        let cost = cost_minor_from_mp(base_qty, avg_mp);
        let wid = new_uuid();
        let mv_id = new_uuid();
        let idemp = format!("waste:{wid}");

        tx.execute(
            "INSERT INTO local_stock_ledger (id, idempotency_key, inventory_item_id, movement_type, unit_code, input_qty_th, base_delta_th, unit_cost_mp, total_cost_minor, reference_type, reference_id, notes, actor_name, synced, created_at) VALUES (?1,?2,?3,'WASTAGE',?4,?5,?6,?7,?8,'WASTAGE',?9,?10,?11,0,?12)",
            params![mv_id, idemp, inventory_item_id, used_uc, -input_qty_th, -base_qty, avg_mp, cost, wid, notes, actor_name, now_ts],
        )?;
        enqueue_outbox_tx(
            &tx,
            "WASTAGE_LOG",
            &json!({
                "id": wid,
                "inventory_item_id": inventory_item_id,
                "unit_code": used_uc,
                "input_qty_th": input_qty_th,
                "base_qty_th": base_qty,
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
            "STOCK_LEDGER_ENTRY",
            &json!({
                "id": mv_id,
                "idempotency_key": idemp,
                "inventory_item_id": inventory_item_id,
                "movement_type": "WASTAGE",
                "unit_code": used_uc,
                "input_qty_th": -input_qty_th,
                "base_delta_th": -base_qty,
                "unit_cost_mp": avg_mp,
                "total_cost_minor": cost,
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
    use uuid::Uuid;

    #[test]
    fn disabled_mode_is_pure_noop_and_tracked_preserves_unsynced_deltas() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-inv-v2-{}", Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();
        let now = 1_800_000_000;

        // Default is DISABLED -> zero inventory writes on settle!
        db.save_catalog_bundle(&json!({
            "categories": [{ "id": "c1", "name": "Mains", "display_order": 1, "is_active": true, "version": 1 }],
            "items": [{
                "id": "i1", "category_id": "c1", "category_name": "Mains", "name": "Paneer Makhani",
                "short_code": "10", "dietary_type": "VEG", "base_price_minor": 30000,
                "kitchen_station": "KITCHEN", "has_variations": false, "is_available": true,
                "is_active": true, "version": 1
            }],
            "menu_item_variations": [], "menu_item_addon_groups": [], "menu_item_addon_options": []
        })).unwrap();

        let o0 = db.create_or_get_order(&CreateOrderInput {
            order_channel_code: "TAKEAWAY", table_id: None, customer_id: None,
            guest_name: "", guest_phone: "", delivery_address: "", hold: false,
            actor_name: "Cashier", now_ts: now,
        }).unwrap();
        let o0_id = o0["id"].as_str().unwrap();
        db.add_order_item(&AddOrderItemInput {
            order_id: o0_id, item_id: "i1", variation_id: None, open_price_minor: None,
            quantity_thousandths: 1000, modifiers: &json!([]), note: "", now_ts: now + 1,
        }).unwrap();
        db.fire_kot(o0_id, "Cashier", now + 2).unwrap();
        let b0 = db.generate_bill(o0_id, "Cashier", now + 3).unwrap();
        db.settle_invoice(&SettleInvoiceInput {
            invoice_id: b0["invoice_id"].as_str().unwrap(), customer_id: None, supply_type: "B2C", buyer_gstin: None,
            tenders: &[TenderInput { tender_type: "CASH".into(), amount_minor: 50000, tendered_minor: Some(50000), tip_minor: 0, psp_ref: None, customer_id: None }],
            actor_name: "Cashier", now_ts: now + 4,
        }).unwrap();
        assert!(db.list_all_items().is_empty());

        // Enable TRACKED mode + DAG sub-recipe (Raw Tomato -> Semi-Finished Gravy -> Dish)
        db.save_settings_bundle(&json!({
            "outlet_settings": { "inventory_mode": "TRACKED", "inventory_deduction_mode": "ON_SALE_ASYNC", "auto_unavailable_on_zero_stock": false }
        }), now + 5).unwrap();
        db.save_inventory_bundle(&json!({
            "inventory_items": [
                { "id": "raw_tom", "name": "Tomato", "category": "Veg", "item_class": "RAW", "base_unit_code": "g", "cloud_stock_th": 10000, "reorder_level_th": 2000, "avg_unit_cost_mp": 50000, "track_expiry": false, "version": 1 },
                { "id": "semi_gravy", "name": "Makhani Gravy", "category": "Prep", "item_class": "SEMI_FINISHED", "base_unit_code": "ml", "cloud_stock_th": 0, "reorder_level_th": 0, "avg_unit_cost_mp": 0, "track_expiry": false, "version": 1 }
            ],
            "inventory_item_units": [{ "inventory_item_id": "raw_tom", "unit_code": "kg", "factor_to_base_th": 1000000 }],
            "recipes": [
                { "id": "r_gravy", "target_type": "INVENTORY_ITEM", "target_id": "semi_gravy", "yield_qty_th": 1000, "yield_unit_code": "ml", "version": 1 },
                { "id": "r_dish", "target_type": "MENU_ITEM", "target_id": "i1", "yield_qty_th": 1000, "yield_unit_code": "pcs", "version": 1 }
            ],
            "recipe_lines": [
                { "recipe_id": "r_gravy", "inventory_item_id": "raw_tom", "unit_code": "g", "input_qty_th": 500, "base_qty_th": 500, "yield_loss_bps": 0 },
                { "recipe_id": "r_dish", "inventory_item_id": "semi_gravy", "unit_code": "ml", "input_qty_th": 200, "base_qty_th": 200, "yield_loss_bps": 0 }
            ]
        })).unwrap();

        let o1 = db.create_or_get_order(&CreateOrderInput {
            order_channel_code: "TAKEAWAY", table_id: None, customer_id: None,
            guest_name: "", guest_phone: "", delivery_address: "", hold: false,
            actor_name: "Cashier", now_ts: now + 10,
        }).unwrap();
        let o1_id = o1["id"].as_str().unwrap();
        db.add_order_item(&AddOrderItemInput {
            order_id: o1_id, item_id: "i1", variation_id: None, open_price_minor: None,
            quantity_thousandths: 5000, modifiers: &json!([]), note: "", now_ts: now + 11,
        }).unwrap();
        db.fire_kot(o1_id, "Cashier", now + 12).unwrap();
        let b1 = db.generate_bill(o1_id, "Cashier", now + 13).unwrap();
        db.settle_invoice(&SettleInvoiceInput {
            invoice_id: b1["invoice_id"].as_str().unwrap(), customer_id: None, supply_type: "B2C", buyer_gstin: None,
            tenders: &[TenderInput { tender_type: "CASH".into(), amount_minor: 200000, tendered_minor: Some(200000), tip_minor: 0, psp_ref: None, customer_id: None }],
            actor_name: "Cashier", now_ts: now + 14,
        }).unwrap();

        // 5 dishes * 200ml = 1000ml gravy -> 500g tomato deducted -> 9500 live stock!
        let tom = db.list_all_items().into_iter().find(|x| x["id"] == "raw_tom").unwrap();
        assert_eq!(tom["current_stock_th"], 9500);

        // Re-syncing bundle from Cloud MUST preserve unsynced offline delta (-500)!
        db.save_inventory_bundle(&json!({
            "inventory_items": [
                { "id": "raw_tom", "name": "Tomato", "category": "Veg", "item_class": "RAW", "base_unit_code": "g", "cloud_stock_th": 10000, "reorder_level_th": 2000, "avg_unit_cost_mp": 50000, "track_expiry": false, "version": 2 }
            ],
            "inventory_item_units": [], "recipes": [], "recipe_lines": []
        })).unwrap();
        let tom_after = db.list_all_items().into_iter().find(|x| x["id"] == "raw_tom").unwrap();
        assert_eq!(tom_after["current_stock_th"], 9500);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
