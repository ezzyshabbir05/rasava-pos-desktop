use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use super::{
    load_kot_snapshot_tx, load_order_detail_tx, modifier_delta_sum, next_seq, record_pos_audit_tx,
    resolve_item_price, snapshot_order_to_outbox,
    AddOrderItemInput, AuditEventInput, CompItemInput, CreateOrderInput, OrderGuestInput,
    SeatTableInput, VoidItemInput,
};
use crate::db::{enqueue_outbox_tx, new_uuid, LocalDb};

pub(super) fn list_table_sessions_tx(conn: &rusqlite::Connection) -> Vec<Value> {
    conn.prepare(
        "SELECT table_id, customer_id, guest_name, guest_phone, party_size, waiter_name, notes, active_order_id, seated_at, updated_at FROM table_sessions ORDER BY seated_at ASC",
    )
    .ok()
    .and_then(|mut s| {
        s.query_map([], |r| {
            Ok(json!({
                "table_id": r.get::<_, String>(0)?,
                "customer_id": r.get::<_, Option<String>>(1)?,
                "guest_name": r.get::<_, String>(2)?,
                "guest_phone": r.get::<_, String>(3)?,
                "party_size": r.get::<_, i64>(4)?,
                "waiter_name": r.get::<_, String>(5)?,
                "notes": r.get::<_, String>(6)?,
                "active_order_id": r.get::<_, Option<String>>(7)?,
                "seated_at": r.get::<_, i64>(8)?,
                "updated_at": r.get::<_, i64>(9)?,
            }))
        })
        .ok()
        .map(|rows| rows.filter_map(|x| x.ok()).collect())
    })
    .unwrap_or_default()
}

struct MovableOrderItem {
    menu_item_id: Option<String>,
    menu_item_variation_id: Option<String>,
    variation_name: Option<String>,
    item_name: String,
    category_name: String,
    dietary_type: String,
    kitchen_station: String,
    unit_price_minor: i64,
    packing_charge_minor: i64,
    packing_charge_mode: String,
    quantity_thousandths: i64,
    tax_rate_bps: i64,
    is_tax_inclusive: Option<i64>,
    is_discountable: i64,
    selected_modifiers: String,
    note: String,
    is_complimentary: i64,
    kitchen_status: String,
    kot_id: Option<String>,
}

fn load_movable_item_tx(
    tx: &rusqlite::Connection,
    item_id: &str,
    order_id: &str,
) -> Result<MovableOrderItem> {
    tx.query_row(
        "SELECT menu_item_id, menu_item_variation_id, variation_name, item_name, category_name, dietary_type, kitchen_station, unit_price_minor, packing_charge_minor, packing_charge_mode, quantity_thousandths, tax_rate_bps, is_tax_inclusive, is_discountable, selected_modifiers, note, is_complimentary, kitchen_status, kot_id FROM order_items WHERE id = ?1 AND order_id = ?2",
        params![item_id, order_id],
        |r| {
            Ok(MovableOrderItem {
                menu_item_id: r.get(0)?,
                menu_item_variation_id: r.get(1)?,
                variation_name: r.get(2)?,
                item_name: r.get(3)?,
                category_name: r.get(4)?,
                dietary_type: r.get(5)?,
                kitchen_station: r.get(6)?,
                unit_price_minor: r.get(7)?,
                packing_charge_minor: r.get(8)?,
                packing_charge_mode: r.get(9)?,
                quantity_thousandths: r.get(10)?,
                tax_rate_bps: r.get(11)?,
                is_tax_inclusive: r.get(12)?,
                is_discountable: r.get(13)?,
                selected_modifiers: r.get(14)?,
                note: r.get(15)?,
                is_complimentary: r.get(16)?,
                kitchen_status: r.get(17)?,
                kot_id: r.get(18)?,
            })
        },
    )
    .map_err(|_| anyhow!("Order item not found on source order."))
}

fn move_or_split_item_tx(
    tx: &rusqlite::Connection,
    item_id: &str,
    row: &MovableOrderItem,
    target_order_id: &str,
    move_qty_th: i64,
    now_ts: i64,
) -> Result<()> {
    if move_qty_th == row.quantity_thousandths {
        tx.execute(
            "UPDATE order_items SET order_id = ?2, updated_at = ?3 WHERE id = ?1",
            params![item_id, target_order_id, now_ts],
        )?;
    } else {
        tx.execute(
            "UPDATE order_items SET quantity_thousandths = quantity_thousandths - ?2, updated_at = ?3 WHERE id = ?1",
            params![item_id, move_qty_th, now_ts],
        )?;
        let split_item_id = new_uuid();
        tx.execute(
            r#"
            INSERT INTO order_items (
              id, order_id, menu_item_id, menu_item_variation_id, variation_name, item_name,
              category_name, dietary_type, kitchen_station, unit_price_minor, packing_charge_minor,
              packing_charge_mode, quantity_thousandths, tax_rate_bps, is_tax_inclusive,
              is_discountable, selected_modifiers, note, is_complimentary, kitchen_status,
              kot_id, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?22)
            "#,
            params![
                split_item_id, target_order_id, row.menu_item_id, row.menu_item_variation_id,
                row.variation_name, row.item_name, row.category_name, row.dietary_type,
                row.kitchen_station, row.unit_price_minor, row.packing_charge_minor,
                row.packing_charge_mode, move_qty_th, row.tax_rate_bps, row.is_tax_inclusive,
                row.is_discountable, row.selected_modifiers, row.note, row.is_complimentary,
                row.kitchen_status, row.kot_id, now_ts
            ],
        )?;
    }
    Ok(())
}

impl LocalDb {
    pub fn list_table_sessions(&self) -> Vec<Value> {
        let conn = self.conn();
        list_table_sessions_tx(&conn)
    }

    pub fn seat_table(&self, input: &SeatTableInput<'_>) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let _exists: String = tx
            .query_row(
                "SELECT id FROM dining_tables WHERE id = ?1 AND is_active = 1",
                params![input.table_id],
                |r| r.get(0),
            )
            .map_err(|_| anyhow!("Table not found"))?;

        let active_order_id: Option<String> = tx
            .query_row(
                "SELECT id FROM orders WHERE table_id = ?1 AND status IN ('OPEN', 'BILLED', 'HOLD') ORDER BY updated_at DESC LIMIT 1",
                params![input.table_id],
                |r| r.get(0),
            )
            .optional()?;

        let party_size = input.party_size.clamp(1, 50);
        let guest_name = input.guest_name.trim();
        let guest_phone = input.guest_phone.trim();
        let waiter_name = input.waiter_name.trim();
        let notes = input.notes.trim();

        tx.execute(
            r#"
            INSERT INTO table_sessions (table_id, customer_id, guest_name, guest_phone, party_size, waiter_name, notes, active_order_id, seated_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
            ON CONFLICT(table_id) DO UPDATE SET
              customer_id = excluded.customer_id,
              guest_name = excluded.guest_name,
              guest_phone = excluded.guest_phone,
              party_size = excluded.party_size,
              waiter_name = excluded.waiter_name,
              notes = excluded.notes,
              active_order_id = COALESCE(excluded.active_order_id, table_sessions.active_order_id),
              updated_at = excluded.updated_at
            "#,
            params![
                input.table_id, input.customer_id, guest_name, guest_phone,
                party_size, waiter_name, notes, active_order_id, input.now_ts,
            ],
        )?;

        if let Some(ref oid) = active_order_id {
            tx.execute(
                "UPDATE orders SET customer_id = ?2, guest_name = ?3, guest_phone = ?4, notes = ?5, updated_at = ?6 WHERE id = ?1",
                params![oid, input.customer_id, guest_name, guest_phone, notes, input.now_ts],
            )?;
            snapshot_order_to_outbox(&tx, oid, input.now_ts)?;
        }

        let out = tx.query_row(
            "SELECT table_id, customer_id, guest_name, guest_phone, party_size, waiter_name, notes, active_order_id, seated_at, updated_at FROM table_sessions WHERE table_id = ?1",
            params![input.table_id],
            |r| {
                Ok(json!({
                    "table_id": r.get::<_, String>(0)?,
                    "customer_id": r.get::<_, Option<String>>(1)?,
                    "guest_name": r.get::<_, String>(2)?,
                    "guest_phone": r.get::<_, String>(3)?,
                    "party_size": r.get::<_, i64>(4)?,
                    "waiter_name": r.get::<_, String>(5)?,
                    "notes": r.get::<_, String>(6)?,
                    "active_order_id": r.get::<_, Option<String>>(7)?,
                    "seated_at": r.get::<_, i64>(8)?,
                    "updated_at": r.get::<_, i64>(9)?,
                }))
            },
        )?;
        tx.commit()?;
        Ok(out)
    }

    pub fn release_table(&self, table_id: &str) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let active_order: Option<String> = tx
            .query_row(
                "SELECT id FROM orders WHERE table_id = ?1 AND status IN ('OPEN', 'BILLED', 'HOLD') LIMIT 1",
                params![table_id],
                |r| r.get(0),
            )
            .optional()?;
        if active_order.is_some() {
            return Err(anyhow!("Cannot release a table with an active order. Cancel or settle the order first."));
        }
        tx.execute("DELETE FROM table_sessions WHERE table_id = ?1", params![table_id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn move_table_session(&self, from_table_id: &str, to_table_id: &str, now_ts: i64) -> Result<()> {
        if from_table_id == to_table_id {
            return Ok(());
        }
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let target_exists: Option<String> = tx
            .query_row("SELECT id FROM dining_tables WHERE id = ?1 AND is_active = 1", params![to_table_id], |r| r.get(0))
            .optional()?;
        if target_exists.is_none() {
            return Err(anyhow!("Target table not found"));
        }
        let target_order: Option<String> = tx
            .query_row("SELECT id FROM orders WHERE table_id = ?1 AND status IN ('OPEN', 'BILLED', 'HOLD') LIMIT 1", params![to_table_id], |r| r.get(0))
            .optional()?;
        let target_session: Option<String> = tx
            .query_row("SELECT table_id FROM table_sessions WHERE table_id = ?1", params![to_table_id], |r| r.get(0))
            .optional()?;
        if target_order.is_some() || target_session.is_some() {
            return Err(anyhow!("Target table is already occupied"));
        }
        let src_order: Option<String> = tx
            .query_row("SELECT active_order_id FROM table_sessions WHERE table_id = ?1", params![from_table_id], |r| r.get(0))
            .optional()?
            .flatten();
        if src_order.is_some() {
            return Err(anyhow!("Table has an active order. Move the order instead."));
        }
        let changed = tx.execute(
            "UPDATE table_sessions SET table_id = ?2, updated_at = ?3 WHERE table_id = ?1",
            params![from_table_id, to_table_id, now_ts],
        )?;
        if changed == 0 {
            return Err(anyhow!("No seated session on source table"));
        }
        tx.commit()?;
        Ok(())
    }

    pub fn create_or_get_order(&self, input: &CreateOrderInput<'_>) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        if let Some(tid) = input.table_id
            && !input.hold
            && let Some(existing_id) = tx
                .query_row(
                    "SELECT id FROM orders WHERE table_id = ?1 AND status IN ('OPEN', 'BILLED', 'HOLD') ORDER BY updated_at DESC LIMIT 1",
                    params![tid],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
        {
            return load_order_detail_tx(&tx, &existing_id);
        }

        let table_code: Option<String> = if let Some(tid) = input.table_id {
            tx.query_row("SELECT table_code FROM dining_tables WHERE id = ?1", params![tid], |r| r.get(0))
                .optional()?
        } else {
            None
        };

        // Inherit guest details from table_sessions when opening an order on a seated table.
        let mut eff_customer_id: Option<String> = input.customer_id.map(str::to_string);
        let mut eff_guest_name = input.guest_name.trim().to_string();
        let mut eff_guest_phone = input.guest_phone.trim().to_string();
        let mut eff_notes = String::new();
        if let Some(tid) = input.table_id
            && let Some((scid, sname, sphone, snotes)) = tx
                .query_row(
                    "SELECT customer_id, guest_name, guest_phone, notes FROM table_sessions WHERE table_id = ?1",
                    params![tid],
                    |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?)),
                )
                .optional()?
        {
            if eff_customer_id.is_none() {
                eff_customer_id = scid;
            }
            if eff_guest_name.is_empty() {
                eff_guest_name = sname;
            }
            if eff_guest_phone.is_empty() {
                eff_guest_phone = sphone;
            }
            eff_notes = snotes;
        }

        let seq = next_seq(&tx, "order")?;
        let order_id = new_uuid();
        let order_number = format!("ORD-{seq:04}");
        let status = if input.hold { "HOLD" } else { "OPEN" };
        tx.execute(
            "INSERT INTO orders (id, order_number, order_channel_code, table_id, table_code, customer_id, guest_name, guest_phone, delivery_address, notes, status, created_by_name, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)",
            params![
                order_id, order_number, input.order_channel_code.to_ascii_uppercase(), input.table_id,
                table_code, eff_customer_id, eff_guest_name, eff_guest_phone,
                input.delivery_address.trim(), eff_notes, status, input.actor_name, input.now_ts,
            ],
        )?;
        if let Some(tid) = input.table_id {
            tx.execute(
                r#"
                INSERT INTO table_sessions (table_id, customer_id, guest_name, guest_phone, party_size, waiter_name, notes, active_order_id, seated_at, updated_at)
                VALUES (?1, ?2, ?3, ?4, 2, ?5, ?6, ?7, ?8, ?8)
                ON CONFLICT(table_id) DO UPDATE SET
                  active_order_id = excluded.active_order_id,
                  customer_id = COALESCE(excluded.customer_id, table_sessions.customer_id),
                  guest_name = CASE WHEN excluded.guest_name != '' THEN excluded.guest_name ELSE table_sessions.guest_name END,
                  guest_phone = CASE WHEN excluded.guest_phone != '' THEN excluded.guest_phone ELSE table_sessions.guest_phone END,
                  updated_at = excluded.updated_at
                "#,
                params![tid, eff_customer_id, eff_guest_name, eff_guest_phone, input.actor_name, eff_notes, order_id, input.now_ts],
            )?;
        }
        snapshot_order_to_outbox(&tx, &order_id, input.now_ts)?;
        let out = load_order_detail_tx(&tx, &order_id)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn get_order_detail(&self, order_id: &str) -> Result<Value> {
        let conn = self.conn();
        load_order_detail_tx(&conn, order_id)
    }

    pub fn add_order_item(&self, input: &AddOrderItemInput<'_>) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        let (order_channel_code, table_id, status): (String, Option<String>, String) = tx
            .query_row("SELECT order_channel_code, table_id, status FROM orders WHERE id = ?1", params![input.order_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .map_err(|_| anyhow!("Order not found"))?;
        if matches!(status.as_str(), "CLOSED" | "CANCELLED") {
            return Err(anyhow!("Order is already closed"));
        }

        let section_id: Option<String> = if let Some(tid) = table_id.as_deref() {
            tx.query_row("SELECT section_id FROM dining_tables WHERE id = ?1", params![tid], |r| r.get::<_, Option<String>>(0))
                .optional()?
                .flatten()
        } else {
            None
        };

        struct MenuItemRow {
            name: String,
            category_name: String,
            dietary_type: String,
            kitchen_station: String,
            base_price_minor: i64,
            packing_charge_minor: i64,
            packing_charge_mode: String,
            gst_rate_bps: i64,
            is_tax_inclusive: Option<i64>,
            has_variations: i64,
            is_discountable: i64,
            is_open_price: i64,
            is_available: i64,
        }

        let item = tx
            .query_row(
                r#"
                SELECT name, category_name, dietary_type, kitchen_station, base_price_minor,
                       packing_charge_minor, packing_charge_mode, gst_rate_bps,
                       is_tax_inclusive, has_variations, is_discountable, is_open_price,
                       is_available
                FROM menu_items WHERE id = ?1
                "#,
                params![input.item_id],
                |r| {
                    Ok(MenuItemRow {
                        name: r.get(0)?,
                        category_name: r.get(1)?,
                        dietary_type: r.get(2)?,
                        kitchen_station: r.get(3)?,
                        base_price_minor: r.get(4)?,
                        packing_charge_minor: r.get(5)?,
                        packing_charge_mode: r.get(6)?,
                        gst_rate_bps: r.get(7)?,
                        is_tax_inclusive: r.get(8)?,
                        has_variations: r.get(9)?,
                        is_discountable: r.get(10)?,
                        is_open_price: r.get(11)?,
                        is_available: r.get(12)?,
                    })
                },
            )
            .map_err(|_| anyhow!("Menu item not found"))?;
        if item.is_available == 0 {
            return Err(anyhow!("{} is currently unavailable.", item.name));
        }

        let mut variation_id: Option<String> = None;
        let mut variation_name: Option<String> = None;
        let mut default_price = item.base_price_minor;
        let mut packing_charge = item.packing_charge_minor;
        let mut eff_gst_rate_bps = item.gst_rate_bps;
        let mut eff_station = item.kitchen_station.clone();

        if item.has_variations != 0 {
            let chosen_vid = if let Some(vid) = input.variation_id {
                Some(vid.to_string())
            } else {
                tx.query_row(
                    "SELECT id FROM menu_item_variations WHERE menu_item_id = ?1 AND is_active = 1 ORDER BY is_default DESC, display_order ASC LIMIT 1",
                    params![input.item_id],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
            };
            let Some(vid) = chosen_vid else {
                return Err(anyhow!("Please select a variation for {}", item.name));
            };
            let vrow: (String, i64, Option<i64>, Option<i64>, Option<String>, i64) = tx
                .query_row(
                    "SELECT name, price_minor, packing_charge_minor, gst_rate_bps, kitchen_station, is_available FROM menu_item_variations WHERE id = ?1 AND menu_item_id = ?2 AND is_active = 1",
                    params![vid, input.item_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
                )
                .map_err(|_| anyhow!("Selected variation not found for {}", item.name))?;
            if vrow.5 == 0 {
                return Err(anyhow!("{} ({}) is currently unavailable.", item.name, vrow.0));
            }
            variation_id = Some(vid);
            variation_name = Some(vrow.0);
            default_price = vrow.1;
            if let Some(p) = vrow.2 {
                packing_charge = p;
            }
            if let Some(bps) = vrow.3 {
                eff_gst_rate_bps = bps;
            }
            if let Some(st) = vrow.4.filter(|s| !s.trim().is_empty()) {
                eff_station = st;
            }
        }

        // Load effective reusable add-on groups for (dish, optional variation):
        // dish-wide links (menu_item_variation_id IS NULL) UNION size-scoped links.
        let effective_groups: Vec<(String, String, i64, Option<i64>, i64)> = {
            let mut stmt = tx.prepare(
                r#"
                SELECT DISTINCT ag.id, ag.name, ag.is_required, ag.max_choices, ag.allow_repeat, l.display_order
                FROM menu_item_addon_groups l
                JOIN addon_groups ag ON ag.id = l.addon_group_id
                WHERE l.menu_item_id = ?1
                  AND ag.is_active = 1
                  AND (l.menu_item_variation_id IS NULL OR l.menu_item_variation_id = ?2)
                ORDER BY l.display_order ASC, ag.name ASC
                "#,
            )?;
            let rows = stmt
                .query_map(params![input.item_id, variation_id.as_deref()], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })?
                .filter_map(|r| r.ok())
                .collect();
            drop(stmt);
            rows
        };
        let effective_group_map: std::collections::HashMap<String, (String, bool)> = effective_groups
            .iter()
            .map(|(gid, gname, _, _, allow_rep)| (gid.clone(), (gname.clone(), *allow_rep != 0)))
            .collect();

        // Resolve authoritative add-on prices, linkage & availability.
        let mut normalized_mods: Vec<Value> = Vec::new();
        let mut addon_counts_by_group: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
        if let Some(arr) = input.modifiers.as_array() {
            for m in arr {
                let qty = m.get("qty").and_then(|v| v.as_i64()).unwrap_or(1).max(1);
                let Some(option_id) = m
                    .get("addon_option_id")
                    .or_else(|| m.get("addon_id"))
                    .and_then(|v| v.as_str())
                else {
                    continue;
                };
                let arow: (String, String, i64, i64) = tx
                    .query_row(
                        "SELECT addon_group_id, name, price_minor, is_available FROM addon_options WHERE id = ?1 AND is_active = 1",
                        params![option_id],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                    )
                    .map_err(|_| anyhow!("Selected add-on no longer exists"))?;
                let Some((group_name, allow_repeat)) = effective_group_map.get(&arow.0) else {
                    return Err(anyhow!("Add-on '{}' is not allowed for this dish or size.", arow.1));
                };
                if arow.3 == 0 {
                    return Err(anyhow!("Add-on '{}' is currently unavailable.", arow.1));
                }
                let eff_qty = if *allow_repeat { qty.min(10) } else { 1 };
                *addon_counts_by_group.entry(arow.0.clone()).or_insert(0) += eff_qty;
                normalized_mods.push(json!({
                    "addon_option_id": option_id,
                    "group_id": arow.0,
                    "group_name": group_name,
                    "name": arow.1,
                    "price_delta_minor": arow.2,
                    "qty": eff_qty,
                }));
            }
        }

        // Validate simple choice rules (is_required + max_choices).
        for (gid, gname, is_req, max_choices, _) in &effective_groups {
            let picked = addon_counts_by_group.get(gid).copied().unwrap_or(0);
            if *is_req != 0 && picked < 1 {
                return Err(anyhow!("Please choose at least 1 option in {}", gname));
            }
            if let Some(limit) = max_choices
                && picked > *limit
            {
                return Err(anyhow!("Select at most {} option(s) in {}", limit, gname));
            }
        }

        let mods_val = Value::Array(normalized_mods);
        let base_price = if item.is_open_price != 0 {
            match input.open_price_minor {
                Some(p) if p >= 0 => p,
                _ => return Err(anyhow!("Enter a valid non-negative price for {}", item.name)),
            }
        } else {
            resolve_item_price(&tx, input.item_id, variation_id.as_deref(), default_price, section_id.as_deref(), &order_channel_code)
        };
        let unit_price = (base_price + modifier_delta_sum(&mods_val)).max(0);
        let tax_bps = eff_gst_rate_bps;
        let qty_th = input.quantity_thousandths.max(1);
        let mods_str = mods_val.to_string();

        let existing_staged: Option<String> = if item.is_open_price != 0 {
            None
        } else {
            tx.query_row(
                "SELECT id FROM order_items WHERE order_id = ?1 AND menu_item_id = ?2 AND COALESCE(menu_item_variation_id, '') = COALESCE(?3, '') AND kitchen_status = 'STAGED' AND selected_modifiers = ?4 AND note = ?5 LIMIT 1",
                params![input.order_id, input.item_id, variation_id.as_deref(), mods_str, input.note.trim()],
                |r| r.get(0),
            )
            .optional()?
        };

        if let Some(eid) = existing_staged {
            tx.execute(
                "UPDATE order_items SET quantity_thousandths = quantity_thousandths + ?2, updated_at = ?3 WHERE id = ?1",
                params![eid, qty_th, input.now_ts],
            )?;
        } else {
            tx.execute(
                r#"
                INSERT INTO order_items
                  (id, order_id, menu_item_id, menu_item_variation_id, variation_name, item_name, category_name,
                   dietary_type, kitchen_station, unit_price_minor, packing_charge_minor,
                   packing_charge_mode, quantity_thousandths, tax_rate_bps,
                   is_tax_inclusive, is_discountable, selected_modifiers, note, kitchen_status,
                   created_at, updated_at)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, 'STAGED', ?19, ?19)
                "#,
                params![
                    new_uuid(), input.order_id, input.item_id, variation_id, variation_name,
                    item.name, item.category_name, item.dietary_type, eff_station, unit_price,
                    packing_charge, item.packing_charge_mode, qty_th, tax_bps,
                    item.is_tax_inclusive, item.is_discountable, mods_str, input.note.trim(),
                    input.now_ts,
                ],
            )?;
        }
        tx.execute("UPDATE orders SET updated_at = ?2 WHERE id = ?1", params![input.order_id, input.now_ts])?;
        let out = load_order_detail_tx(&tx, input.order_id)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn update_staged_item(&self, order_id: &str, order_item_id: &str, qty_th: i64, note: Option<&str>, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        if qty_th <= 0 {
            tx.execute(
                "DELETE FROM order_items WHERE id = ?1 AND order_id = ?2 AND kitchen_status = 'STAGED'",
                params![order_item_id, order_id],
            )?;
        } else if let Some(n) = note {
            tx.execute(
                "UPDATE order_items SET quantity_thousandths = ?3, note = ?4, updated_at = ?5 WHERE id = ?1 AND order_id = ?2 AND kitchen_status = 'STAGED'",
                params![order_item_id, order_id, qty_th, n.trim(), now_ts],
            )?;
        } else {
            tx.execute(
                "UPDATE order_items SET quantity_thousandths = ?3, updated_at = ?4 WHERE id = ?1 AND order_id = ?2 AND kitchen_status = 'STAGED'",
                params![order_item_id, order_id, qty_th, now_ts],
            )?;
        }
        tx.execute("UPDATE orders SET updated_at = ?2 WHERE id = ?1", params![order_id, now_ts])?;
        let out = load_order_detail_tx(&tx, order_id)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn fire_kot(&self, order_id: &str, actor_name: &str, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        let mut stmt = tx.prepare(
            "SELECT oi.id, COALESCE(NULLIF(TRIM(mi.kot_print_name), ''), oi.item_name), oi.variation_name, oi.kitchen_station, oi.quantity_thousandths, oi.note, oi.selected_modifiers FROM order_items oi LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id WHERE oi.order_id = ?1 AND oi.kitchen_status = 'STAGED' ORDER BY oi.created_at ASC",
        )?;
        let staged: Vec<(String, String, Option<String>, String, i64, String, String)> = stmt
            .query_map(params![order_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))?
            .filter_map(|r| r.ok())
            .collect();
        drop(stmt);
        if staged.is_empty() {
            return Err(anyhow!("No new items to send to kitchen"));
        }

        // Compute kot_type (NEW vs ADDON) once for this firing round.
        let prev_kots: i64 = tx.query_row(
            "SELECT COUNT(*) FROM kitchen_order_tickets WHERE order_id = ?1 AND kot_type != 'VOID'",
            params![order_id],
            |r| r.get(0),
        )?;
        let kot_type = if prev_kots == 0 { "NEW" } else { "ADDON" };

        // Group staged items by normalized kitchen station so each station gets its own
        // sequential KOT ticket, status, reprint count, and printer job.
        let mut by_station: std::collections::BTreeMap<String, Vec<(String, String, Option<String>, String, i64, String, String)>> =
            std::collections::BTreeMap::new();
        for row in staged {
            let st_key = normalize_station_code(&row.3);
            by_station.entry(st_key).or_default().push(row);
        }

        let mut created_kots: Vec<(String, String, String, Vec<(String, String, Option<String>, String, i64, String, String)>)> = Vec::new();
        for (station_code, st_items) in by_station {
            let kot_seq = next_seq(&tx, "kot")?;
            let kot_id = new_uuid();
            let kot_number = format!("KOT-{kot_seq:04}");
            let items_json: Vec<Value> = st_items
                .iter()
                .map(|(oid, name, vname, _station, qty, note, mods)| {
                    let display_name = match vname {
                        Some(v) if !v.is_empty() => format!("{name} ({v})"),
                        _ => name.clone(),
                    };
                    json!({
                        "order_item_id": oid,
                        "item_name": display_name,
                        "variation_name": vname,
                        "kitchen_station": station_code,
                        "qty_delta_th": qty,
                        "note": note,
                        "selected_modifiers": serde_json::from_str::<Value>(mods).unwrap_or_else(|_| json!([])),
                    })
                })
                .collect();

            tx.execute(
                "INSERT INTO kitchen_order_tickets (id, order_id, kot_number, station_code, kot_type, kitchen_status, items, created_by_name, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'PENDING', ?6, ?7, ?8)",
                params![kot_id, order_id, kot_number, station_code, kot_type, Value::Array(items_json).to_string(), actor_name, now_ts],
            )?;
            for (oid, ..) in &st_items {
                tx.execute(
                    "UPDATE order_items SET kitchen_status = 'PENDING', kot_id = ?2, updated_at = ?3 WHERE id = ?1 AND kitchen_status = 'STAGED'",
                    params![oid, kot_id, now_ts],
                )?;
            }
            let kot_snap = load_kot_snapshot_tx(&tx, &kot_id)?;
            enqueue_outbox_tx(&tx, "KOT_RECORD", &kot_snap, now_ts)?;
            created_kots.push((kot_id, kot_number, station_code, st_items));
        }

        tx.execute(
            "UPDATE orders SET status = CASE WHEN status = 'HOLD' THEN 'OPEN' ELSE status END, updated_at = ?2 WHERE id = ?1",
            params![order_id, now_ts],
        )?;

        snapshot_order_to_outbox(&tx, order_id, now_ts)?;
        let out = load_order_detail_tx(&tx, order_id)?;
        for (kot_id, kot_number, station_code, st_items) in &created_kots {
            enqueue_station_kot_prints_tx(&tx, kot_id, kot_number, kot_type, station_code, &out, actor_name, st_items, now_ts);
        }
        tx.commit()?;
        Ok(out)
    }

    pub fn void_fired_item(&self, input: &VoidItemInput<'_>) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        let settings = crate::db::ops::load_outlet_settings_json_tx(&tx);
        let require_reason = settings
            .get("require_void_reason")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        if require_reason && input.reason.trim().is_empty() {
            return Err(anyhow!("A void reason is required by outlet settings."));
        }

        let order_status: String = tx
            .query_row("SELECT status FROM orders WHERE id = ?1", params![input.order_id], |r| r.get(0))
            .map_err(|_| anyhow!("Order not found"))?;
        if !matches!(order_status.as_str(), "OPEN" | "HOLD") {
            return Err(anyhow!("Cancel the active bill before voiding items."));
        }

        let (item_name, variation_name, station, qty_th, mods_raw, k_status): (String, Option<String>, String, i64, String, String) = tx
            .query_row(
                "SELECT item_name, variation_name, kitchen_station, quantity_thousandths, selected_modifiers, kitchen_status FROM order_items WHERE id = ?1 AND order_id = ?2",
                params![input.order_item_id, input.order_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .map_err(|_| anyhow!("Order item not found"))?;
        if k_status == "STAGED" {
            return Err(anyhow!("Staged items have not been sent to the kitchen — remove them directly instead of issuing a VOID KOT."));
        }
        if k_status == "VOID" {
            return Err(anyhow!("This item is already voided."));
        }
        let station_code = normalize_station_code(&station);
        if input.cancel_qty_th <= 0 || input.cancel_qty_th > qty_th.max(0) {
            return Err(anyhow!("Cancel quantity exceeds active quantity"));
        }

        let remaining = qty_th - input.cancel_qty_th;
        if remaining == 0 {
            tx.execute(
                "UPDATE order_items SET quantity_thousandths = 0, kitchen_status = 'VOID', void_reason = ?3, approved_by_name = ?4, updated_at = ?5 WHERE id = ?1 AND order_id = ?2",
                params![input.order_item_id, input.order_id, input.reason, input.approved_by_name, input.now_ts],
            )?;
        } else {
            tx.execute(
                "UPDATE order_items SET quantity_thousandths = ?3, void_reason = ?4, approved_by_name = ?5, updated_at = ?6 WHERE id = ?1 AND order_id = ?2",
                params![input.order_item_id, input.order_id, remaining, input.reason, input.approved_by_name, input.now_ts],
            )?;
        }

        let kot_seq = next_seq(&tx, "kot")?;
        let kot_id = new_uuid();
        let kot_number = format!("KOT-{kot_seq:04}");
        let mods_val = serde_json::from_str::<Value>(&mods_raw).unwrap_or_else(|_| json!([]));
        let display_name = match &variation_name {
            Some(v) if !v.is_empty() => format!("{item_name} ({v})"),
            _ => item_name.clone(),
        };
        let void_items = json!([{
            "order_item_id": input.order_item_id,
            "item_name": display_name,
            "variation_name": variation_name,
            "kitchen_station": station_code,
            "qty_delta_th": input.cancel_qty_th,
            "note": input.reason,
            "selected_modifiers": mods_val,
        }]);
        tx.execute(
            "INSERT INTO kitchen_order_tickets (id, order_id, kot_number, station_code, kot_type, kitchen_status, items, created_by_name, created_at) VALUES (?1, ?2, ?3, ?4, 'VOID', 'VOID', ?5, ?6, ?7)",
            params![kot_id, input.order_id, kot_number, station_code, void_items.to_string(), input.actor_name, input.now_ts],
        )?;
        tx.execute("UPDATE orders SET updated_at = ?2 WHERE id = ?1", params![input.order_id, input.now_ts])?;

        record_pos_audit_tx(
            &tx,
            AuditEventInput {
                action: "VOID_ITEM",
                entity_type: "order_item",
                entity_id: Some(input.order_item_id),
                actor_name: input.actor_name,
                approved_by_name: input.approved_by_name,
                reason: input.reason,
                metadata: json!({ "order_id": input.order_id, "item_name": display_name, "station_code": station_code, "cancel_qty_th": input.cancel_qty_th }),
                now_ts: input.now_ts,
            },
        )?;
        snapshot_order_to_outbox(&tx, input.order_id, input.now_ts)?;
        let kot_snap = load_kot_snapshot_tx(&tx, &kot_id)?;
        enqueue_outbox_tx(&tx, "KOT_RECORD", &kot_snap, input.now_ts)?;
        let out = load_order_detail_tx(&tx, input.order_id)?;
        enqueue_void_kot_print_tx(&tx, &kot_id, &kot_number, &out, &station_code, &item_name, variation_name.as_deref(), &mods_val, input.cancel_qty_th, input.reason, input.actor_name, input.now_ts);
        tx.commit()?;
        Ok(out)
    }

    pub fn toggle_item_comp(&self, input: &CompItemInput<'_>) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let order_status: String = tx
            .query_row("SELECT status FROM orders WHERE id = ?1", params![input.order_id], |r| r.get(0))
            .map_err(|_| anyhow!("Order not found"))?;
        if !matches!(order_status.as_str(), "OPEN" | "HOLD") {
            return Err(anyhow!("Cancel the active bill before changing complimentary items."));
        }
        tx.execute(
            "UPDATE order_items SET is_complimentary = ?3, updated_at = ?4 WHERE id = ?1 AND order_id = ?2",
            params![input.order_item_id, input.order_id, i64::from(input.is_complimentary), input.now_ts],
        )?;
        tx.execute("UPDATE orders SET updated_at = ?2 WHERE id = ?1", params![input.order_id, input.now_ts])?;
        record_pos_audit_tx(
            &tx,
            AuditEventInput {
                action: "COMP_ITEM",
                entity_type: "order_item",
                entity_id: Some(input.order_item_id),
                actor_name: input.actor_name,
                approved_by_name: input.approved_by_name,
                reason: input.reason,
                metadata: json!({ "order_id": input.order_id, "is_complimentary": input.is_complimentary }),
                now_ts: input.now_ts,
            },
        )?;
        snapshot_order_to_outbox(&tx, input.order_id, input.now_ts)?;
        let out = load_order_detail_tx(&tx, input.order_id)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn apply_order_discount(&self, order_id: &str, discount_minor: i64, actor: &str, approver: Option<&str>, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let order_status: String = tx
            .query_row("SELECT status FROM orders WHERE id = ?1", params![order_id], |r| r.get(0))
            .map_err(|_| anyhow!("Order not found"))?;
        if !matches!(order_status.as_str(), "OPEN" | "HOLD") {
            return Err(anyhow!("Cancel the active bill before changing the discount."));
        }
        tx.execute(
            "UPDATE orders SET discount_minor = ?2, updated_at = ?3 WHERE id = ?1",
            params![order_id, discount_minor.max(0), now_ts],
        )?;
        record_pos_audit_tx(
            &tx,
            AuditEventInput {
                action: "ORDER_DISCOUNT",
                entity_type: "order",
                entity_id: Some(order_id),
                actor_name: actor,
                approved_by_name: approver,
                reason: "Applied order discount",
                metadata: json!({ "discount_minor": discount_minor.max(0) }),
                now_ts,
            },
        )?;
        snapshot_order_to_outbox(&tx, order_id, now_ts)?;
        let out = load_order_detail_tx(&tx, order_id)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn update_order_guest(&self, input: &OrderGuestInput<'_>) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE orders SET customer_id = ?2, guest_name = ?3, guest_phone = ?4, delivery_address = ?5, notes = ?6, updated_at = ?7 WHERE id = ?1",
            params![input.order_id, input.customer_id, input.guest_name.trim(), input.guest_phone.trim(), input.delivery_address.trim(), input.notes.trim(), input.now_ts],
        )?;
        let table_id: Option<String> = tx
            .query_row("SELECT table_id FROM orders WHERE id = ?1", params![input.order_id], |r| r.get(0))
            .optional()?
            .flatten();
        if let Some(tid) = table_id {
            tx.execute(
                "UPDATE table_sessions SET customer_id = ?2, guest_name = ?3, guest_phone = ?4, notes = ?5, updated_at = ?6 WHERE table_id = ?1",
                params![tid, input.customer_id, input.guest_name.trim(), input.guest_phone.trim(), input.notes.trim(), input.now_ts],
            )?;
        }
        snapshot_order_to_outbox(&tx, input.order_id, input.now_ts)?;
        let out = load_order_detail_tx(&tx, input.order_id)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn set_order_hold(&self, order_id: &str, hold: bool, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let next = if hold { "HOLD" } else { "OPEN" };
        tx.execute(
            "UPDATE orders SET status = ?2, updated_at = ?3 WHERE id = ?1 AND status IN ('OPEN', 'HOLD')",
            params![order_id, next, now_ts],
        )?;
        snapshot_order_to_outbox(&tx, order_id, now_ts)?;
        let out = load_order_detail_tx(&tx, order_id)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn move_order_table(&self, order_id: &str, target_table_id: &str, actor: &str, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        let (old_table_id, old_table, order_channel_code, order_status): (Option<String>, Option<String>, String, String) = tx
            .query_row("SELECT table_id, table_code, order_channel_code, status FROM orders WHERE id = ?1", params![order_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .map_err(|_| anyhow!("Order not found"))?;
        if !matches!(order_status.as_str(), "OPEN" | "HOLD") {
            return Err(anyhow!("Cancel the active bill before moving this order to another table."));
        }
        let occupied: Option<String> = tx
            .query_row(
                "SELECT id FROM orders WHERE table_id = ?1 AND id != ?2 AND status IN ('OPEN', 'BILLED', 'HOLD') LIMIT 1",
                params![target_table_id, order_id],
                |r| r.get(0),
            )
            .optional()?;
        let seated_target: Option<String> = tx
            .query_row(
                "SELECT table_id FROM table_sessions WHERE table_id = ?1 AND (active_order_id IS NULL OR active_order_id != ?2)",
                params![target_table_id, order_id],
                |r| r.get(0),
            )
            .optional()?;
        if occupied.is_some() || seated_target.is_some() {
            return Err(anyhow!("Target table is already occupied"));
        }
        let (target_code, target_section): (String, Option<String>) = tx
            .query_row("SELECT table_code, section_id FROM dining_tables WHERE id = ?1", params![target_table_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|_| anyhow!("Target table not found"))?;

        tx.execute(
            "UPDATE orders SET table_id = ?2, table_code = ?3, updated_at = ?4 WHERE id = ?1",
            params![order_id, target_table_id, target_code, now_ts],
        )?;
        if let Some(ref src_tid) = old_table_id {
            if src_tid != target_table_id {
                let remaining_sib: Option<String> = tx
                    .query_row(
                        "SELECT id FROM orders WHERE table_id = ?1 AND id != ?2 AND status IN ('HOLD', 'OPEN', 'BILLED') ORDER BY created_at ASC LIMIT 1",
                        params![src_tid, order_id],
                        |r| r.get(0),
                    )
                    .optional()?;
                if let Some(sib_id) = remaining_sib {
                    // Keep the source table's session for the remaining split sibling.
                    tx.execute(
                        "UPDATE table_sessions SET active_order_id = ?2, updated_at = ?3 WHERE table_id = ?1",
                        params![src_tid, sib_id, now_ts],
                    )?;
                    tx.execute(
                        "INSERT INTO table_sessions (table_id, guest_name, guest_phone, pax, waiter_name, active_order_id, seated_at, updated_at) SELECT ?2, guest_name, guest_phone, pax, waiter_name, ?3, seated_at, ?4 FROM orders o LEFT JOIN table_sessions ts ON ts.table_id = ?1 WHERE o.id = ?3 LIMIT 1",
                        params![src_tid, target_table_id, order_id, now_ts],
                    )?;
                } else {
                    let moved = tx.execute(
                        "UPDATE table_sessions SET table_id = ?2, active_order_id = ?3, updated_at = ?4 WHERE table_id = ?1",
                        params![src_tid, target_table_id, order_id, now_ts],
                    )?;
                    if moved == 0 {
                        tx.execute(
                            "DELETE FROM table_sessions WHERE active_order_id = ?1 AND table_id != ?2",
                            params![order_id, target_table_id],
                        )?;
                    }
                }
            }
        }

        let mut stmt = tx.prepare(
            "SELECT oi.id, oi.menu_item_id, oi.menu_item_variation_id, oi.selected_modifiers, COALESCE(iv.price_minor, mi.base_price_minor), mi.is_open_price FROM order_items oi JOIN menu_items mi ON mi.id = oi.menu_item_id LEFT JOIN menu_item_variations iv ON iv.id = oi.menu_item_variation_id WHERE oi.order_id = ?1 AND oi.kitchen_status != 'VOID'",
        )?;
        let rows: Vec<(String, String, Option<String>, String, i64, i64)> = stmt
            .query_map(params![order_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))?
            .filter_map(|r| r.ok())
            .collect();
        drop(stmt);
        for (oid, item_id, vid, mods_raw, base_eff, is_open_price) in rows {
            if is_open_price != 0 {
                continue;
            }
            let mods: Value = serde_json::from_str(&mods_raw).unwrap_or_else(|_| json!([]));
            let area_price = resolve_item_price(&tx, &item_id, vid.as_deref(), base_eff, target_section.as_deref(), &order_channel_code);
            let unit_price = (area_price + modifier_delta_sum(&mods)).max(0);
            tx.execute(
                "UPDATE order_items SET unit_price_minor = ?2, updated_at = ?3 WHERE id = ?1",
                params![oid, unit_price, now_ts],
            )?;
        }

        record_pos_audit_tx(
            &tx,
            AuditEventInput {
                action: "MOVE_TABLE",
                entity_type: "order",
                entity_id: Some(order_id),
                actor_name: actor,
                approved_by_name: None,
                reason: &format!("Moved {} -> {}", old_table.unwrap_or_default(), target_code),
                metadata: json!({ "target_table_id": target_table_id, "target_table_code": target_code }),
                now_ts,
            },
        )?;
        snapshot_order_to_outbox(&tx, order_id, now_ts)?;
        let out = load_order_detail_tx(&tx, order_id)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn reopen_order(
        &self,
        order_id: &str,
        reason: &str,
        actor: &str,
        approver: Option<&str>,
        now_ts: i64,
    ) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let status: String = tx
            .query_row("SELECT status FROM orders WHERE id = ?1", params![order_id], |r| r.get(0))
            .map_err(|_| anyhow!("Order not found"))?;
        if status == "OPEN" || status == "HOLD" {
            let out = load_order_detail_tx(&tx, order_id)?;
            return Ok(out);
        }
        if status != "BILLED" {
            return Err(anyhow!(
                "Only billed orders with an unpaid invoice can be reopened (use Refund / Credit Note for paid orders)."
            ));
        }

        let active_inv: Option<String> = tx
            .query_row(
                "SELECT id FROM invoices WHERE order_id = ?1 AND status != 'CANCELLED' AND invoice_type != 'CREDIT_NOTE' LIMIT 1",
                params![order_id],
                |r| r.get(0),
            )
            .optional()?;

        if let Some(inv_id) = active_inv {
            super::billing::void_unpaid_invoice_and_reopen_tx(
                &tx,
                &inv_id,
                reason,
                actor,
                approver,
                "REOPEN_ORDER",
                now_ts,
            )?;
        } else {
            tx.execute(
                "UPDATE orders SET status = 'OPEN', updated_at = ?2 WHERE id = ?1",
                params![order_id, now_ts],
            )?;
            record_pos_audit_tx(
                &tx,
                AuditEventInput {
                    action: "REOPEN_ORDER",
                    entity_type: "order",
                    entity_id: Some(order_id),
                    actor_name: actor,
                    approved_by_name: approver,
                    reason,
                    metadata: json!({ "was_printed": false }),
                    now_ts,
                },
            )?;
            snapshot_order_to_outbox(&tx, order_id, now_ts)?;
        }
        let out = load_order_detail_tx(&tx, order_id)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn list_kots(&self, station_filter: Option<&str>) -> Vec<Value> {
        let conn = self.conn();
        let st_norm = station_filter
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("ALL"))
            .map(normalize_station_code);
        conn.prepare(
            "SELECT k.id, k.order_id, o.order_number, o.table_code, o.order_channel_code, k.kot_number, k.station_code, k.kot_type, k.kitchen_status, k.reprint_count, k.items, k.created_by_name, k.created_at FROM kitchen_order_tickets k JOIN orders o ON o.id = k.order_id WHERE (?1 IS NULL OR k.station_code = ?1) ORDER BY k.created_at DESC LIMIT 150",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map(params![st_norm], |r| {
                let raw: String = r.get(10)?;
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "order_id": r.get::<_, String>(1)?,
                    "order_number": r.get::<_, String>(2)?,
                    "table_code": r.get::<_, Option<String>>(3)?,
                    "order_channel_code": r.get::<_, String>(4)?,
                    "kot_number": r.get::<_, String>(5)?,
                    "station_code": r.get::<_, String>(6)?,
                    "kot_type": r.get::<_, String>(7)?,
                    "kitchen_status": r.get::<_, String>(8)?,
                    "reprint_count": r.get::<_, i64>(9)?,
                    "items": serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!([])),
                    "created_by_name": r.get::<_, String>(11)?,
                    "created_at": r.get::<_, i64>(12)?,
                }))
            })
            .ok()
            .map(|rows| rows.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default()
    }

    pub fn update_kot_status(&self, kot_id: &str, status: &str, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let next = status.trim().to_ascii_uppercase();
        if !matches!(next.as_str(), "PENDING" | "PREPARING" | "READY" | "SERVED") {
            return Err(anyhow!("Invalid KOT status '{next}'."));
        }
        let (order_id, current, kot_type): (String, String, String) = tx
            .query_row(
                "SELECT order_id, kitchen_status, kot_type FROM kitchen_order_tickets WHERE id = ?1",
                params![kot_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(|_| anyhow!("KOT not found."))?;
        if kot_type == "VOID" {
            return Err(anyhow!("Void KOT tickets cannot change status."));
        }
        if current == "SERVED" && next != "SERVED" {
            return Err(anyhow!("Served KOT tickets cannot move backwards."));
        }
        if current == "READY" && next == "PENDING" {
            return Err(anyhow!("Ready KOT tickets cannot move back to PENDING."));
        }

        tx.execute("UPDATE kitchen_order_tickets SET kitchen_status = ?2 WHERE id = ?1", params![kot_id, next])?;
        tx.execute(
            "UPDATE order_items SET kitchen_status = ?2, updated_at = ?3 WHERE kot_id = ?1 AND order_id = ?4 AND kitchen_status NOT IN ('VOID', 'SERVED')",
            params![kot_id, next, now_ts, order_id],
        )?;
        let kot_snap = load_kot_snapshot_tx(&tx, kot_id)?;
        enqueue_outbox_tx(&tx, "KOT_RECORD", &kot_snap, now_ts)?;
        snapshot_order_to_outbox(&tx, &order_id, now_ts)?;
        tx.commit()?;
        Ok(json!({ "ok": true, "kot_id": kot_id, "kitchen_status": next }))
    }

    pub fn reprint_kot(&self, kot_id: &str, actor_name: &str, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let (order_id, kot_number, station_code, kot_type, raw_items, prev_count): (String, String, String, String, String, i64) = tx
            .query_row(
                "SELECT order_id, kot_number, station_code, kot_type, items, reprint_count FROM kitchen_order_tickets WHERE id = ?1",
                params![kot_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .map_err(|_| anyhow!("KOT not found."))?;
        let next_count = prev_count + 1;
        tx.execute(
            "UPDATE kitchen_order_tickets SET reprint_count = ?2 WHERE id = ?1",
            params![kot_id, next_count],
        )?;
        let kot_snap = load_kot_snapshot_tx(&tx, kot_id)?;
        enqueue_outbox_tx(&tx, "KOT_RECORD", &kot_snap, now_ts)?;
        let order_detail = load_order_detail_tx(&tx, &order_id)?;
        let items: Vec<Value> = serde_json::from_str(&raw_items).unwrap_or_default();
        let role = if kot_type == "VOID" { "VOID_KOT" } else { "KOT" };
        use base64::Engine;
        let order_no = order_detail.get("order_number").and_then(|v| v.as_str()).unwrap_or("");
        let channel = order_detail.get("order_channel_code").and_then(|v| v.as_str()).unwrap_or("DINE_IN");
        let table_code = order_detail.get("table_code").and_then(|v| v.as_str());
        let settings = crate::db::ops::load_outlet_settings_json_tx(&tx);
        let guest_name = if settings.get("kot_show_guest_name").and_then(|v| v.as_bool()).unwrap_or(false) {
            order_detail.get("guest_name").and_then(|v| v.as_str())
        } else {
            None
        };
        for pr in crate::db::ops::resolve_printers_for_station_tx(&tx, role, &station_code) {
            let (txt, raw) = crate::escpos::format_kot_escpos(
                &kot_number, &kot_type, &station_code, order_no, channel, table_code, guest_name,
                actor_name, &items, now_ts, pr.paper_width_mm,
            );
            let b64 = base64::engine::general_purpose::STANDARD.encode(&raw);
            let _ = crate::db::ops::enqueue_print_job_raw_tx(
                &tx, role, Some(&pr.id), Some(kot_id), &txt, Some(&b64), now_ts,
            );
        }
        tx.commit()?;
        Ok(json!({ "ok": true, "kot_id": kot_id, "kot_number": kot_number, "station_code": station_code, "reprint_count": next_count }))
    }

    /// Merges all active items and KOTs from `source_order_id` into `target_order_id`.
    /// Marks the source order `CANCELLED` with `merged_into_order_id = target_order_id`.
    pub fn merge_orders(
        &self,
        source_order_id: &str,
        target_order_id: &str,
        actor_name: &str,
        now_ts: i64,
    ) -> Result<Value> {
        if source_order_id == target_order_id {
            return Err(anyhow!("Cannot merge an order into itself."));
        }
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        let (src_status, src_num, src_disc, src_charges, src_applied_raw, src_packing_waived): (String, String, i64, i64, String, i64) = tx
            .query_row(
                "SELECT status, order_number, discount_minor, charges_minor, applied_charges, packing_waived FROM orders WHERE id = ?1",
                params![source_order_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .map_err(|_| anyhow!("Source order not found."))?;
        let (tgt_status, tgt_num, tgt_table_id, tgt_channel, tgt_applied_raw, tgt_packing_waived): (String, String, Option<String>, String, String, i64) = tx
            .query_row(
                "SELECT status, order_number, table_id, order_channel_code, applied_charges, packing_waived FROM orders WHERE id = ?1",
                params![target_order_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .map_err(|_| anyhow!("Target order not found."))?;

        if !matches!(src_status.as_str(), "OPEN" | "HOLD") {
            return Err(anyhow!("Source order {src_num} must be OPEN or HOLD to merge (cancel active invoice first)."));
        }
        if !matches!(tgt_status.as_str(), "OPEN" | "HOLD") {
            return Err(anyhow!("Target order {tgt_num} must be OPEN or HOLD to accept merged items (status: {tgt_status})."));
        }

        let src_invoiced: i64 = tx.query_row(
            "SELECT COUNT(*) FROM invoices WHERE order_id = ?1 AND status != 'CANCELLED' AND invoice_type != 'CREDIT_NOTE'",
            params![source_order_id],
            |r| r.get(0),
        )?;
        if src_invoiced > 0 {
            return Err(anyhow!("Cancel the active invoice on {src_num} before merging."));
        }
        let tgt_invoiced: i64 = tx.query_row(
            "SELECT COUNT(*) FROM invoices WHERE order_id = ?1 AND status != 'CANCELLED' AND invoice_type != 'CREDIT_NOTE'",
            params![target_order_id],
            |r| r.get(0),
        )?;
        if tgt_invoiced > 0 {
            return Err(anyhow!("Cancel the active invoice on {tgt_num} before merging."));
        }

        tx.execute(
            "UPDATE order_items SET order_id = ?2, updated_at = ?3 WHERE order_id = ?1",
            params![source_order_id, target_order_id, now_ts],
        )?;
        // Reprice merged items for the target table's section overrides when moving across areas.
        let tgt_section: Option<String> = tgt_table_id
            .as_deref()
            .and_then(|tid| tx.query_row("SELECT section_id FROM dining_tables WHERE id = ?1", params![tid], |r| r.get(0)).ok())
            .flatten();
        if tgt_section.is_some() || !tgt_channel.is_empty() {
            let mut rp_stmt = tx.prepare(
                "SELECT oi.id, oi.menu_item_id, oi.menu_item_variation_id, oi.selected_modifiers, COALESCE(iv.price_minor, mi.base_price_minor), mi.is_open_price FROM order_items oi JOIN menu_items mi ON mi.id = oi.menu_item_id LEFT JOIN menu_item_variations iv ON iv.id = oi.menu_item_variation_id WHERE oi.order_id = ?1 AND oi.kitchen_status != 'VOID'",
            )?;
            let rp_rows: Vec<(String, String, Option<String>, String, i64, i64)> = rp_stmt
                .query_map(params![target_order_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))?
                .filter_map(|r| r.ok())
                .collect();
            drop(rp_stmt);
            for (oid, item_id, vid, mods_raw, base_eff, is_open_price) in rp_rows {
                if is_open_price != 0 { continue; }
                let mods: Value = serde_json::from_str(&mods_raw).unwrap_or_else(|_| json!([]));
                let area_price = resolve_item_price(&tx, &item_id, vid.as_deref(), base_eff, tgt_section.as_deref(), &tgt_channel);
                let unit_price = (area_price + modifier_delta_sum(&mods)).max(0);
                tx.execute(
                    "UPDATE order_items SET unit_price_minor = ?2, updated_at = ?3 WHERE id = ?1",
                    params![oid, unit_price, now_ts],
                )?;
            }
        }
        // Merge applied_charges arrays without dropping source manual charges or waivers.
        let mut merged_charges: Vec<Value> = serde_json::from_str::<Value>(&tgt_applied_raw)
            .ok().and_then(|v| v.as_array().cloned()).unwrap_or_default();
        let src_entries: Vec<Value> = serde_json::from_str::<Value>(&src_applied_raw)
            .ok().and_then(|v| v.as_array().cloned()).unwrap_or_default();
        for se in src_entries {
            let skey = se.get("charge_id").or_else(|| se.get("code")).or_else(|| se.get("id")).and_then(|v| v.as_str());
            if let Some(k) = skey {
                if !merged_charges.iter().any(|te| {
                    te.get("charge_id").or_else(|| te.get("code")).or_else(|| te.get("id")).and_then(|v| v.as_str()) == Some(k)
                }) {
                    merged_charges.push(se);
                }
            } else {
                merged_charges.push(se);
            }
        }
        let merged_packing_waived = i64::from(tgt_packing_waived != 0 && src_packing_waived != 0);
        let mut kot_stmt = tx.prepare("SELECT id FROM kitchen_order_tickets WHERE order_id = ?1")?;
        let kot_ids: Vec<String> = kot_stmt
            .query_map(params![source_order_id], |r| r.get(0))?
            .filter_map(|r| r.ok())
            .collect();
        drop(kot_stmt);
        tx.execute(
            "UPDATE kitchen_order_tickets SET order_id = ?2 WHERE order_id = ?1",
            params![source_order_id, target_order_id],
        )?;
        tx.execute(
            "UPDATE orders SET discount_minor = discount_minor + ?2, charges_minor = charges_minor + ?3, applied_charges = ?4, packing_waived = ?5, status = CASE WHEN status = 'HOLD' THEN 'OPEN' ELSE status END, updated_at = ?6 WHERE id = ?1",
            params![target_order_id, src_disc, src_charges, Value::Array(merged_charges).to_string(), merged_packing_waived, now_ts],
        )?;
        tx.execute(
            "UPDATE orders SET status = 'CANCELLED', merged_into_order_id = ?2, discount_minor = 0, charges_minor = 0, applied_charges = '[]', table_id = NULL, table_code = NULL, updated_at = ?3 WHERE id = ?1",
            params![source_order_id, target_order_id, now_ts],
        )?;
        // Only clear the table session if no other active split sibling remains on that table.
        if let Some(src_tid) = tx
            .query_row("SELECT table_id FROM table_sessions WHERE active_order_id = ?1", params![source_order_id], |r| r.get::<_, String>(0))
            .optional()?
        {
            let sibling_id: Option<String> = tx
                .query_row(
                    "SELECT id FROM orders WHERE table_id = ?1 AND id != ?2 AND status IN ('HOLD', 'OPEN', 'BILLED') ORDER BY created_at ASC LIMIT 1",
                    params![src_tid, source_order_id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(sib) = sibling_id {
                tx.execute(
                    "UPDATE table_sessions SET active_order_id = ?2, updated_at = ?3 WHERE table_id = ?1",
                    params![src_tid, sib, now_ts],
                )?;
            } else {
                tx.execute(
                    "DELETE FROM table_sessions WHERE table_id = ?1 AND active_order_id = ?2",
                    params![src_tid, source_order_id],
                )?;
            }
        }

        record_pos_audit_tx(
            &tx,
            AuditEventInput {
                action: "MERGE_ORDER",
                entity_type: "order",
                entity_id: Some(target_order_id),
                actor_name,
                approved_by_name: None,
                reason: &format!("Merged {src_num} into {tgt_num}"),
                metadata: json!({ "source_order_id": source_order_id, "source_order_number": src_num, "target_order_number": tgt_num }),
                now_ts,
            },
        )?;
        for kid in kot_ids {
            let kot_snap = load_kot_snapshot_tx(&tx, &kid)?;
            enqueue_outbox_tx(&tx, "KOT_RECORD", &kot_snap, now_ts)?;
        }
        snapshot_order_to_outbox(&tx, source_order_id, now_ts)?;
        snapshot_order_to_outbox(&tx, target_order_id, now_ts)?;
        let out = load_order_detail_tx(&tx, target_order_id)?;
        tx.commit()?;
        Ok(out)
    }

    /// Transfers selected unbilled items (full or partial quantity) from `source_order_id`
    /// to either an existing `target_order_id` or a new dine-in order on `target_table_id`.
    pub fn transfer_order_items(
        &self,
        source_order_id: &str,
        target_order_id: Option<&str>,
        target_table_id: Option<&str>,
        items: &[(String, i64)],
        actor_name: &str,
        now_ts: i64,
    ) -> Result<Value> {
        if items.is_empty() {
            return Err(anyhow!("Select at least one item to transfer."));
        }
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        let src_status: String = tx
            .query_row("SELECT status FROM orders WHERE id = ?1", params![source_order_id], |r| r.get(0))
            .map_err(|_| anyhow!("Source order not found."))?;
        if !matches!(src_status.as_str(), "OPEN" | "HOLD") {
            return Err(anyhow!("Cancel the active bill on the source order before transferring items."));
        }

        let resolved_target_order_id = if let Some(tid) = target_order_id.filter(|s| !s.trim().is_empty()) {
            if tid == source_order_id {
                return Err(anyhow!("Target order must be different from source order."));
            }
            let st: String = tx
                .query_row("SELECT status FROM orders WHERE id = ?1", params![tid], |r| r.get(0))
                .map_err(|_| anyhow!("Target order not found."))?;
            if !matches!(st.as_str(), "OPEN" | "HOLD") {
                return Err(anyhow!("Target order must be OPEN or HOLD to accept transferred items."));
            }
            tid.to_string()
        } else if let Some(tbl_id) = target_table_id.filter(|s| !s.trim().is_empty()) {
            let existing: Option<(String, String)> = tx
                .query_row(
                    "SELECT id, status FROM orders WHERE table_id = ?1 AND status IN ('OPEN', 'HOLD', 'BILLED') ORDER BY updated_at DESC LIMIT 1",
                    params![tbl_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((eid, est)) = existing {
                if eid == source_order_id {
                    return Err(anyhow!("Items are already on this table."));
                }
                if !matches!(est.as_str(), "OPEN" | "HOLD") {
                    return Err(anyhow!("Target table's order is already billed. Cancel its bill first."));
                }
                eid
            } else {
                let table_code: String = tx
                    .query_row("SELECT table_code FROM dining_tables WHERE id = ?1", params![tbl_id], |r| r.get(0))
                    .map_err(|_| anyhow!("Target table not found."))?;
                let seq = next_seq(&tx, "order")?;
                let new_oid = new_uuid();
                let ord_no = format!("ORD-{seq:04}");
                tx.execute(
                    "INSERT INTO orders (id, order_number, order_channel_code, table_id, table_code, status, created_by_name, created_at, updated_at) VALUES (?1, ?2, 'DINE_IN', ?3, ?4, 'OPEN', ?5, ?6, ?6)",
                    params![new_oid, ord_no, tbl_id, table_code, actor_name, now_ts],
                )?;
                tx.execute(
                    "INSERT OR REPLACE INTO table_sessions (table_id, guest_name, guest_phone, pax, waiter_name, active_order_id, seated_at, updated_at) VALUES (?1, '', '', 2, ?2, ?3, ?4, ?4)",
                    params![tbl_id, actor_name, new_oid, now_ts],
                )?;
                new_oid
            }
        } else {
            return Err(anyhow!("Specify a target order or table."));
        };

        let (tgt_table_id_opt, tgt_channel): (Option<String>, String) = tx
            .query_row("SELECT table_id, order_channel_code FROM orders WHERE id = ?1", params![resolved_target_order_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        let tgt_section: Option<String> = tgt_table_id_opt
            .as_deref()
            .and_then(|tid| tx.query_row("SELECT section_id FROM dining_tables WHERE id = ?1", params![tid], |r| r.get(0)).ok())
            .flatten();

        let mut moved_count = 0usize;
        for (item_id, move_qty_th) in items {
            if *move_qty_th <= 0 {
                continue;
            }
            let row = load_movable_item_tx(&tx, item_id, source_order_id)?;
            if *move_qty_th > row.quantity_thousandths {
                return Err(anyhow!("Cannot transfer more than available quantity for '{}'.", row.item_name));
            }
            if row.kitchen_status == "VOID" {
                continue;
            }
            move_or_split_item_tx(&tx, item_id, &row, &resolved_target_order_id, *move_qty_th, now_ts)?;
            moved_count += 1;
        }
        if moved_count == 0 {
            return Err(anyhow!("No eligible items transferred."));
        }
        // Reprice transferred non-open-price items for the target table's dining section.
        let mut rp_stmt = tx.prepare(
            "SELECT oi.id, oi.menu_item_id, oi.menu_item_variation_id, oi.selected_modifiers, COALESCE(iv.price_minor, mi.base_price_minor), mi.is_open_price FROM order_items oi JOIN menu_items mi ON mi.id = oi.menu_item_id LEFT JOIN menu_item_variations iv ON iv.id = oi.menu_item_variation_id WHERE oi.order_id = ?1 AND oi.kitchen_status != 'VOID'",
        )?;
        let rp_rows: Vec<(String, String, Option<String>, String, i64, i64)> = rp_stmt
            .query_map(params![resolved_target_order_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))?
            .filter_map(|r| r.ok())
            .collect();
        drop(rp_stmt);
        for (oid, mid, vid, mods_raw, base_eff, is_open_price) in rp_rows {
            if is_open_price != 0 { continue; }
            let mods: Value = serde_json::from_str(&mods_raw).unwrap_or_else(|_| json!([]));
            let area_price = resolve_item_price(&tx, &mid, vid.as_deref(), base_eff, tgt_section.as_deref(), &tgt_channel);
            let unit_price = (area_price + modifier_delta_sum(&mods)).max(0);
            tx.execute("UPDATE order_items SET unit_price_minor = ?2, updated_at = ?3 WHERE id = ?1", params![oid, unit_price, now_ts])?;
        }

        tx.execute("UPDATE orders SET updated_at = ?2 WHERE id IN (?1, ?3)", params![source_order_id, now_ts, resolved_target_order_id])?;
        record_pos_audit_tx(
            &tx,
            AuditEventInput {
                action: "TRANSFER_ITEMS",
                entity_type: "order",
                entity_id: Some(&resolved_target_order_id),
                actor_name,
                approved_by_name: None,
                reason: &format!("Transferred {moved_count} item(s) to target order"),
                metadata: json!({ "source_order_id": source_order_id, "target_order_id": resolved_target_order_id, "moved_count": moved_count }),
                now_ts,
            },
        )?;
        snapshot_order_to_outbox(&tx, source_order_id, now_ts)?;
        snapshot_order_to_outbox(&tx, &resolved_target_order_id, now_ts)?;
        let source_detail = load_order_detail_tx(&tx, source_order_id)?;
        let target_detail = load_order_detail_tx(&tx, &resolved_target_order_id)?;
        tx.commit()?;
        Ok(json!({ "source": source_detail, "target": target_detail }))
    }

    /// Splits selected fired item quantities out into a new sibling order on the same table/channel.
    /// Keeps every order strictly `1 Order -> max 1 Active Invoice`.
    pub fn split_order_items(
        &self,
        source_order_id: &str,
        items: &[(String, i64)],
        actor_name: &str,
        now_ts: i64,
    ) -> Result<Value> {
        let requested: Vec<(&str, i64)> = items
            .iter()
            .filter(|(_, qty)| *qty > 0)
            .map(|(id, qty)| (id.as_str(), *qty))
            .collect();
        if requested.is_empty() {
            return Err(anyhow!("Select at least one fired item quantity to split into a separate order."));
        }

        let mut conn = self.conn();
        let tx = conn.transaction()?;

        let (src_num, src_channel, src_table_id, src_table_code, src_cust_id, src_guest_name, src_guest_phone, src_address, src_status, src_applied_raw, src_packing_waived): (
            String, String, Option<String>, Option<String>, Option<String>, String, String, String, String, String, i64
        ) = tx
            .query_row(
                "SELECT order_number, order_channel_code, table_id, table_code, customer_id, guest_name, guest_phone, delivery_address, status, applied_charges, packing_waived FROM orders WHERE id = ?1",
                params![source_order_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?)),
            )
            .map_err(|_| anyhow!("Source order not found."))?;

        if !matches!(src_status.as_str(), "OPEN" | "HOLD") {
            return Err(anyhow!("Cancel the active bill on {src_num} before splitting items."));
        }
        let active_inv: i64 = tx.query_row(
            "SELECT COUNT(*) FROM invoices WHERE order_id = ?1 AND status != 'CANCELLED' AND invoice_type != 'CREDIT_NOTE'",
            params![source_order_id],
            |r| r.get(0),
        )?;
        if active_inv > 0 {
            return Err(anyhow!("Cancel the active bill on {src_num} before splitting items."));
        }

        // Deduplicate requested quantities per item_id and validate against source order.
        let mut req_map: std::collections::BTreeMap<String, i64> = std::collections::BTreeMap::new();
        for (id, qty) in requested {
            *req_map.entry(id.to_string()).or_insert(0) += qty;
        }

        let mut src_items_stmt = tx.prepare(
            "SELECT id, quantity_thousandths, kitchen_status, item_name FROM order_items WHERE order_id = ?1 AND kitchen_status != 'VOID'",
        )?;
        let active_rows: Vec<(String, i64, String, String)> = src_items_stmt
            .query_map(params![source_order_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .filter_map(|r| r.ok())
            .collect();
        drop(src_items_stmt);

        let mut total_remaining_th: i64 = 0;
        let mut total_moved_th: i64 = 0;
        let row_map: std::collections::BTreeMap<String, (i64, String, String)> = active_rows
            .into_iter()
            .map(|(id, qty, st, name)| (id, (qty, st, name)))
            .collect();

        for (item_id, move_qty_th) in &req_map {
            let Some((avail_th, kitchen_status, item_name)) = row_map.get(item_id) else {
                return Err(anyhow!("Selected item was not found on {src_num}."));
            };
            if kitchen_status == "STAGED" {
                return Err(anyhow!("Fire KOT for '{item_name}' before splitting it into another order."));
            }
            if *move_qty_th <= 0 || *move_qty_th > *avail_th {
                return Err(anyhow!("Split quantity exceeds available quantity for '{item_name}'."));
            }
            total_moved_th += *move_qty_th;
        }
        for (item_id, (avail_th, _, _)) in &row_map {
            let moved = req_map.get(item_id).copied().unwrap_or(0);
            total_remaining_th += (*avail_th - moved).max(0);
        }
        if total_moved_th <= 0 {
            return Err(anyhow!("Select at least one fired item to split."));
        }
        if total_remaining_th <= 0 {
            return Err(anyhow!("Leave at least one item on {src_num}. To bill everything together, generate the bill directly."));
        }

        let seq = next_seq(&tx, "order")?;
        let sibling_id = new_uuid();
        let sibling_num = format!("ORD-{seq:04}");
        tx.execute(
            r#"
            INSERT INTO orders (
              id, order_number, order_channel_code, table_id, table_code,
              customer_id, guest_name, guest_phone, delivery_address,
              status, parent_order_id, discount_minor, charges_minor, applied_charges, packing_waived, notes,
              created_by_name, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'OPEN', ?10, 0, 0, ?11, ?12, '', ?13, ?14, ?14)
            "#,
            params![
                sibling_id, sibling_num, src_channel, src_table_id, src_table_code,
                src_cust_id, src_guest_name, src_guest_phone, src_address,
                source_order_id, src_applied_raw, src_packing_waived, actor_name, now_ts
            ],
        )?;

        for (item_id, move_qty_th) in &req_map {
            let row = load_movable_item_tx(&tx, item_id, source_order_id)?;
            move_or_split_item_tx(&tx, item_id, &row, &sibling_id, *move_qty_th, now_ts)?;
        }

        tx.execute("UPDATE orders SET updated_at = ?2 WHERE id = ?1", params![source_order_id, now_ts])?;
        record_pos_audit_tx(
            &tx,
            AuditEventInput {
                action: "SPLIT_ORDER",
                entity_type: "order",
                entity_id: Some(&sibling_id),
                actor_name,
                approved_by_name: None,
                reason: &format!("Split {} line(s) from {src_num} into {sibling_num}", req_map.len()),
                metadata: json!({ "source_order_id": source_order_id, "sibling_order_id": sibling_id, "sibling_order_number": sibling_num }),
                now_ts,
            },
        )?;
        snapshot_order_to_outbox(&tx, source_order_id, now_ts)?;
        snapshot_order_to_outbox(&tx, &sibling_id, now_ts)?;
        let source_detail = load_order_detail_tx(&tx, source_order_id)?;
        let sibling_detail = load_order_detail_tx(&tx, &sibling_id)?;
        tx.commit()?;
        Ok(json!({ "source": source_detail, "sibling": sibling_detail }))
    }
}

fn normalize_station_code(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        "KITCHEN".to_string()
    } else {
        trimmed.to_ascii_uppercase()
    }
}

#[allow(clippy::too_many_arguments)]
fn enqueue_station_kot_prints_tx(
    tx: &rusqlite::Connection,
    kot_id: &str,
    kot_number: &str,
    kot_type: &str,
    station_code: &str,
    order_detail: &Value,
    actor_name: &str,
    st_items_raw: &[(String, String, Option<String>, String, i64, String, String)],
    now_ts: i64,
) {
    let settings = crate::db::ops::load_outlet_settings_json_tx(tx);
    if !settings.get("auto_print_kot").and_then(|v| v.as_bool()).unwrap_or(true) {
        return;
    }
    let order_no = order_detail.get("order_number").and_then(|v| v.as_str()).unwrap_or("");
    let channel = order_detail.get("order_channel_code").and_then(|v| v.as_str()).unwrap_or("DINE_IN");
    let table_code = order_detail.get("table_code").and_then(|v| v.as_str());
    let guest_name = if settings.get("kot_show_guest_name").and_then(|v| v.as_bool()).unwrap_or(false) {
        order_detail.get("guest_name").and_then(|v| v.as_str())
    } else {
        None
    };
    let st_items: Vec<Value> = st_items_raw
        .iter()
        .map(|(_oid, name, vname, _station, qty, note, mods)| {
            json!({
                "item_name": name,
                "variation_name": vname,
                "qty_delta_th": qty,
                "note": note,
                "modifiers": serde_json::from_str::<Value>(mods).unwrap_or_else(|_| json!([])),
            })
        })
        .collect();
    use base64::Engine;
    let printers = crate::db::ops::resolve_printers_for_station_tx(tx, "KOT", station_code);
    for pr in printers {
        let (txt, raw) = crate::escpos::format_kot_escpos(
            kot_number, kot_type, station_code, order_no, channel, table_code, guest_name,
            actor_name, &st_items, now_ts, pr.paper_width_mm,
        );
        let b64 = base64::engine::general_purpose::STANDARD.encode(&raw);
        for _ in 0..pr.copies {
            let _ = crate::db::ops::enqueue_print_job_raw_tx(
                tx, "KOT", Some(&pr.id), Some(kot_id), &txt, Some(&b64), now_ts,
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn enqueue_void_kot_print_tx(
    tx: &rusqlite::Connection,
    kot_id: &str,
    kot_number: &str,
    order_detail: &Value,
    station_code: &str,
    item_name: &str,
    variation_name: Option<&str>,
    modifiers: &Value,
    cancel_qty_th: i64,
    reason: &str,
    actor_name: &str,
    now_ts: i64,
) {
    let settings = crate::db::ops::load_outlet_settings_json_tx(tx);
    if !settings.get("auto_print_kot").and_then(|v| v.as_bool()).unwrap_or(true) {
        return;
    }
    let order_no = order_detail.get("order_number").and_then(|v| v.as_str()).unwrap_or("");
    let channel = order_detail.get("order_channel_code").and_then(|v| v.as_str()).unwrap_or("DINE_IN");
    let table_code = order_detail.get("table_code").and_then(|v| v.as_str());
    let guest_name = if settings.get("kot_show_guest_name").and_then(|v| v.as_bool()).unwrap_or(false) {
        order_detail.get("guest_name").and_then(|v| v.as_str())
    } else {
        None
    };
    let st_items = vec![json!({
        "item_name": item_name,
        "variation_name": variation_name,
        "qty_delta_th": cancel_qty_th,
        "reason": reason,
        "modifiers": modifiers,
    })];
    use base64::Engine;
    for pr in crate::db::ops::resolve_printers_for_station_tx(tx, "VOID_KOT", station_code) {
        let (txt, raw) = crate::escpos::format_kot_escpos(
            kot_number, "VOID", station_code, order_no, channel, table_code, guest_name,
            actor_name, &st_items, now_ts, pr.paper_width_mm,
        );
        let b64 = base64::engine::general_purpose::STANDARD.encode(&raw);
        for _ in 0..pr.copies {
            let _ = crate::db::ops::enqueue_print_job_raw_tx(
                tx, "VOID_KOT", Some(&pr.id), Some(kot_id), &txt, Some(&b64), now_ts,
            );
        }
    }
}
