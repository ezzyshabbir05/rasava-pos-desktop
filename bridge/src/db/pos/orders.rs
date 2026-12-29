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

impl LocalDb {
    pub fn list_table_sessions(&self) -> Vec<Value> {
        let conn = self.conn();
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
            item_type: String,
            dietary_type: String,
            kitchen_station: String,
            base_price_minor: i64,
            packing_charge_minor: i64,
            packing_charge_mode: String,
            gst_rate_bps: i64,
            is_tax_inclusive: Option<i64>,
            has_variations: i64,
            has_variation_addons: i64,
            is_discountable: i64,
            is_open_price: i64,
            is_available: i64,
        }

        let item = tx
            .query_row(
                r#"
                SELECT name, category_name, item_type, dietary_type, kitchen_station, base_price_minor,
                       packing_charge_minor, packing_charge_mode, gst_rate_bps,
                       is_tax_inclusive, has_variations, has_variation_addons, is_discountable, is_open_price,
                       is_available
                FROM menu_items WHERE id = ?1
                "#,
                params![input.item_id],
                |r| {
                    Ok(MenuItemRow {
                        name: r.get(0)?,
                        category_name: r.get(1)?,
                        item_type: r.get(2)?,
                        dietary_type: r.get(3)?,
                        kitchen_station: r.get(4)?,
                        base_price_minor: r.get(5)?,
                        packing_charge_minor: r.get(6)?,
                        packing_charge_mode: r.get(7)?,
                        gst_rate_bps: r.get(8)?,
                        is_tax_inclusive: r.get(9)?,
                        has_variations: r.get(10)?,
                        has_variation_addons: r.get(11)?,
                        is_discountable: r.get(12)?,
                        is_open_price: r.get(13)?,
                        is_available: r.get(14)?,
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

        // Load effective inline add-on groups BEFORE validating submitted add-ons.
        // - If has_variations && has_variation_addons: strictly that variant's own groups (empty = none).
        // - Otherwise: the dish-level groups (menu_item_variation_id IS NULL).
        let effective_groups: Vec<(String, String, i64, i64, i64)> = if item.has_variations != 0
            && item.has_variation_addons != 0
        {
            if let Some(vid) = variation_id.as_deref() {
                let mut vstmt = tx.prepare(
                    "SELECT id, name, min_select, max_select, CASE WHEN allow_multiple_per_option != 0 THEN max_quantity_per_option ELSE 1 END FROM addon_groups WHERE menu_item_id = ?1 AND menu_item_variation_id = ?2 AND is_active = 1 ORDER BY display_order ASC",
                )?;
                let rows = vstmt
                    .query_map(params![input.item_id, vid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?
                    .filter_map(|r| r.ok())
                    .collect();
                drop(vstmt);
                rows
            } else {
                Vec::new()
            }
        } else {
            let mut istmt = tx.prepare(
                "SELECT id, name, min_select, max_select, CASE WHEN allow_multiple_per_option != 0 THEN max_quantity_per_option ELSE 1 END FROM addon_groups WHERE menu_item_id = ?1 AND menu_item_variation_id IS NULL AND is_active = 1 ORDER BY display_order ASC",
            )?;
            let rows = istmt
                .query_map(params![input.item_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?
                .filter_map(|r| r.ok())
                .collect();
            drop(istmt);
            rows
        };
        let effective_group_map: std::collections::HashMap<String, (String, i64)> = effective_groups
            .iter()
            .map(|(gid, gname, _, _, max_q)| (gid.clone(), (gname.clone(), (*max_q).max(1))))
            .collect();

        // Resolve authoritative add-on prices, linkage & availability AND combo choices.
        let mut normalized_mods: Vec<Value> = Vec::new();
        let mut addon_counts_by_group: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
        let mut combo_counts_by_group: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
        if let Some(arr) = input.modifiers.as_array() {
            for m in arr {
                let qty = m.get("qty").and_then(|v| v.as_i64()).unwrap_or(1).max(1);
                if let Some(addon_id) = m.get("addon_id").and_then(|v| v.as_str()) {
                    let arow: (String, String, i64, i64) = tx
                        .query_row(
                            "SELECT addon_group_id, name, price_minor, is_available FROM addon_items WHERE id = ?1 AND is_active = 1",
                            params![addon_id],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                        )
                        .map_err(|_| anyhow!("Selected add-on no longer exists"))?;
                    let Some((group_name, gmax_qty)) = effective_group_map.get(&arow.0) else {
                        return Err(anyhow!("Add-on '{}' is not allowed for this dish or variation.", arow.1));
                    };
                    if arow.3 == 0 {
                        return Err(anyhow!("Add-on '{}' is currently unavailable.", arow.1));
                    }
                    if qty > *gmax_qty {
                        return Err(anyhow!("Quantity for '{}' exceeds maximum allowed ({})", arow.1, gmax_qty));
                    }
                    *addon_counts_by_group.entry(arow.0.clone()).or_insert(0) += qty;
                    normalized_mods.push(json!({
                        "addon_id": addon_id,
                        "group_id": arow.0,
                        "group_name": group_name,
                        "name": arow.1,
                        "price_delta_minor": arow.2,
                        "qty": qty,
                    }));
                } else if let Some(cgi_id) = m.get("combo_group_item_id").and_then(|v| v.as_str()) {
                    let crow: (String, String, i64, String, i64, Option<String>, Option<i64>) = tx
                        .query_row(
                            r#"
                            SELECT cgi.combo_group_id, cg.name, cgi.price_delta_minor,
                                   mi.name, mi.is_available,
                                   iv.name, iv.is_available
                            FROM menu_item_combo_options cgi
                            JOIN menu_item_combo_groups cg ON cg.id = cgi.combo_group_id
                            JOIN menu_items mi ON mi.id = cgi.menu_item_id
                            LEFT JOIN menu_item_variations iv ON iv.id = cgi.menu_item_variation_id
                            WHERE cgi.id = ?1 AND cg.combo_menu_item_id = ?2 AND mi.is_active = 1
                            "#,
                            params![cgi_id, input.item_id],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
                        )
                        .map_err(|_| anyhow!("Selected combo choice no longer exists"))?;
                    if crow.4 == 0 {
                        return Err(anyhow!("Combo choice '{}' is currently unavailable.", crow.3));
                    }
                    if let Some(0) = crow.6 {
                        let vlabel = crow.5.clone().unwrap_or_default();
                        return Err(anyhow!("Combo choice '{} ({})' is currently unavailable.", crow.3, vlabel));
                    }
                    let display_name = match &crow.5 {
                        Some(v) if !v.is_empty() => format!("{} ({v})", crow.3),
                        _ => crow.3.clone(),
                    };
                    *combo_counts_by_group.entry(crow.0.clone()).or_insert(0) += 1;
                    normalized_mods.push(json!({
                        "combo_group_item_id": cgi_id,
                        "combo_group_id": crow.0,
                        "group_name": crow.1,
                        "name": display_name,
                        "price_delta_minor": crow.2,
                        "qty": 1,
                    }));
                } else {
                    normalized_mods.push(m.clone());
                }
            }
        }

        // Validate combo slot min/max constraints when punching a COMBO dish.
        if item.item_type.eq_ignore_ascii_case("COMBO") {
            let mut cstmt = tx.prepare(
                "SELECT id, name, min_select, max_select FROM menu_item_combo_groups WHERE combo_menu_item_id = ?1 ORDER BY display_order ASC",
            )?;
            let cgroups: Vec<(String, String, i64, i64)> = cstmt
                .query_map(params![input.item_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .filter_map(|r| r.ok())
                .collect();
            drop(cstmt);
            for (cgid, cgname, min_sel, max_sel) in &cgroups {
                let picked = combo_counts_by_group.get(cgid).copied().unwrap_or(0);
                if *min_sel > 0 && picked < *min_sel {
                    return Err(anyhow!("Please select at least {} option(s) in {}", min_sel, cgname));
                }
                if *max_sel > 0 && picked > *max_sel {
                    return Err(anyhow!("Select at most {} option(s) in {}", max_sel, cgname));
                }
            }
        }

        // Validate min/max constraints for effective inline add-on groups.
        for (gid, gname, min_sel, max_sel, _) in &effective_groups {
            let picked = addon_counts_by_group.get(gid).copied().unwrap_or(0);
            if *min_sel > 0 && picked < *min_sel {
                return Err(anyhow!("Please select at least {} option(s) in {}", min_sel, gname));
            }
            if *max_sel > 0 && picked > *max_sel {
                return Err(anyhow!("Select at most {} option(s) in {}", max_sel, gname));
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
            "SELECT id, item_name, variation_name, kitchen_station, quantity_thousandths, note, selected_modifiers FROM order_items WHERE order_id = ?1 AND kitchen_status = 'STAGED' ORDER BY created_at ASC",
        )?;
        let staged: Vec<(String, String, Option<String>, String, i64, String, String)> = stmt
            .query_map(params![order_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))?
            .filter_map(|r| r.ok())
            .collect();
        drop(stmt);
        if staged.is_empty() {
            return Err(anyhow!("No new items to send to kitchen"));
        }

        let prev_kots: i64 = tx.query_row("SELECT COUNT(*) FROM kitchen_order_tickets WHERE order_id = ?1 AND kot_type != 'VOID'", params![order_id], |r| r.get(0))?;
        let kot_type = if prev_kots == 0 { "NEW" } else { "ADDON" };
        let kot_seq = next_seq(&tx, "kot")?;
        let kot_id = new_uuid();
        let kot_number = format!("KOT-{kot_seq:04}");
        let items_json: Vec<Value> = staged
            .iter()
            .map(|(oid, name, vname, station, qty, note, mods)| {
                let display_name = match vname {
                    Some(v) if !v.is_empty() => format!("{name} ({v})"),
                    _ => name.clone(),
                };
                json!({
                    "order_item_id": oid,
                    "item_name": display_name,
                    "variation_name": vname,
                    "kitchen_station": station,
                    "qty_delta_th": qty,
                    "note": note,
                    "selected_modifiers": serde_json::from_str::<Value>(mods).unwrap_or_else(|_| json!([])),
                })
            })
            .collect();

        tx.execute(
            "INSERT INTO kitchen_order_tickets (id, order_id, kot_number, kot_type, kitchen_status, items, created_by_name, created_at) VALUES (?1, ?2, ?3, ?4, 'PENDING', ?5, ?6, ?7)",
            params![kot_id, order_id, kot_number, kot_type, Value::Array(items_json).to_string(), actor_name, now_ts],
        )?;
        tx.execute(
            "UPDATE order_items SET kitchen_status = 'PENDING', updated_at = ?2 WHERE order_id = ?1 AND kitchen_status = 'STAGED'",
            params![order_id, now_ts],
        )?;
        tx.execute(
            "UPDATE orders SET status = CASE WHEN status = 'HOLD' THEN 'OPEN' ELSE status END, updated_at = ?2 WHERE id = ?1",
            params![order_id, now_ts],
        )?;

        snapshot_order_to_outbox(&tx, order_id, now_ts)?;
        let kot_snap = load_kot_snapshot_tx(&tx, &kot_id)?;
        enqueue_outbox_tx(&tx, "KOT_RECORD", &kot_snap, now_ts)?;
        let out = load_order_detail_tx(&tx, order_id)?;
        enqueue_station_kot_prints_tx(&tx, &kot_id, &kot_number, kot_type, &out, actor_name, &staged, now_ts);
        tx.commit()?;
        Ok(out)
    }

    pub fn void_fired_item(&self, input: &VoidItemInput<'_>) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        let (item_name, station, qty_th, invoiced_th): (String, String, i64, i64) = tx
            .query_row(
                "SELECT item_name, kitchen_station, quantity_thousandths, invoiced_quantity_thousandths FROM order_items WHERE id = ?1 AND order_id = ?2",
                params![input.order_item_id, input.order_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .map_err(|_| anyhow!("Order item not found"))?;
        let cancel_able = (qty_th - invoiced_th).max(0);
        if input.cancel_qty_th <= 0 || input.cancel_qty_th > cancel_able {
            return Err(anyhow!("Cancel quantity exceeds unbilled active quantity"));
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
        let void_items = json!([{
            "order_item_id": input.order_item_id,
            "item_name": item_name,
            "kitchen_station": station,
            "qty_delta_th": input.cancel_qty_th,
            "note": input.reason,
        }]);
        tx.execute(
            "INSERT INTO kitchen_order_tickets (id, order_id, kot_number, kot_type, kitchen_status, items, created_by_name, created_at) VALUES (?1, ?2, ?3, 'VOID', 'VOID', ?4, ?5, ?6)",
            params![kot_id, input.order_id, kot_number, void_items.to_string(), input.actor_name, input.now_ts],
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
                metadata: json!({ "order_id": input.order_id, "item_name": item_name, "cancel_qty_th": input.cancel_qty_th }),
                now_ts: input.now_ts,
            },
        )?;
        snapshot_order_to_outbox(&tx, input.order_id, input.now_ts)?;
        let kot_snap = load_kot_snapshot_tx(&tx, &kot_id)?;
        enqueue_outbox_tx(&tx, "KOT_RECORD", &kot_snap, input.now_ts)?;
        let out = load_order_detail_tx(&tx, input.order_id)?;
        enqueue_void_kot_print_tx(&tx, &kot_id, &kot_number, &out, &station, &item_name, input.cancel_qty_th, input.reason, input.actor_name, input.now_ts);
        tx.commit()?;
        Ok(out)
    }

    pub fn toggle_item_comp(&self, input: &CompItemInput<'_>) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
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

        let (old_table_id, old_table, order_channel_code): (Option<String>, Option<String>, String) = tx
            .query_row("SELECT table_id, table_code, order_channel_code FROM orders WHERE id = ?1", params![order_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|_| anyhow!("Order not found"))?;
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
                let moved = tx.execute(
                    "UPDATE table_sessions SET table_id = ?2, updated_at = ?3 WHERE table_id = ?1",
                    params![src_tid, target_table_id, now_ts],
                )?;
                if moved == 0 {
                    tx.execute(
                        "DELETE FROM table_sessions WHERE active_order_id = ?1 AND table_id != ?2",
                        params![order_id, target_table_id],
                    )?;
                }
            }
        }

        let mut stmt = tx.prepare(
            "SELECT oi.id, oi.menu_item_id, oi.menu_item_variation_id, oi.selected_modifiers, COALESCE(iv.price_minor, mi.base_price_minor), mi.is_open_price FROM order_items oi JOIN menu_items mi ON mi.id = oi.menu_item_id LEFT JOIN menu_item_variations iv ON iv.id = oi.menu_item_variation_id WHERE oi.order_id = ?1 AND oi.invoiced_quantity_thousandths = 0 AND oi.kitchen_status != 'VOID'",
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

    pub fn reopen_order(&self, order_id: &str, actor: &str, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE orders SET status = 'OPEN', updated_at = ?2 WHERE id = ?1 AND status = 'BILLED'",
            params![order_id, now_ts],
        )?;
        record_pos_audit_tx(
            &tx,
            AuditEventInput {
                action: "REOPEN_TABLE",
                entity_type: "order",
                entity_id: Some(order_id),
                actor_name: actor,
                approved_by_name: None,
                reason: "Reopened order",
                metadata: json!({}),
                now_ts,
            },
        )?;
        snapshot_order_to_outbox(&tx, order_id, now_ts)?;
        let out = load_order_detail_tx(&tx, order_id)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn list_kots(&self) -> Vec<Value> {
        let conn = self.conn();
        conn.prepare(
            "SELECT k.id, k.order_id, o.order_number, o.table_code, o.order_channel_code, k.kot_number, k.kot_type, k.kitchen_status, k.reprint_count, k.items, k.created_by_name, k.created_at FROM kitchen_order_tickets k JOIN orders o ON o.id = k.order_id ORDER BY k.created_at DESC LIMIT 150",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| {
                let raw: String = r.get(9)?;
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "order_id": r.get::<_, String>(1)?,
                    "order_number": r.get::<_, String>(2)?,
                    "table_code": r.get::<_, Option<String>>(3)?,
                    "order_channel_code": r.get::<_, String>(4)?,
                    "kot_number": r.get::<_, String>(5)?,
                    "kot_type": r.get::<_, String>(6)?,
                    "kitchen_status": r.get::<_, String>(7)?,
                    "reprint_count": r.get::<_, i64>(8)?,
                    "items": serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!([])),
                    "created_by_name": r.get::<_, String>(10)?,
                    "created_at": r.get::<_, i64>(11)?,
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
        let next = status.to_ascii_uppercase();
        let items_raw: String = tx.query_row("SELECT items FROM kitchen_order_tickets WHERE id = ?1", params![kot_id], |r| r.get(0))?;
        tx.execute("UPDATE kitchen_order_tickets SET kitchen_status = ?2 WHERE id = ?1", params![kot_id, next])?;
        if let Ok(items) = serde_json::from_str::<Vec<Value>>(&items_raw) {
            for it in &items {
                if let Some(oid) = it.get("order_item_id").and_then(|v| v.as_str()) {
                    tx.execute(
                        "UPDATE order_items SET kitchen_status = ?2, updated_at = ?3 WHERE id = ?1 AND kitchen_status != 'VOID'",
                        params![oid, next, now_ts],
                    )?;
                }
            }
        }
        let kot_snap = load_kot_snapshot_tx(&tx, kot_id)?;
        enqueue_outbox_tx(&tx, "KOT_RECORD", &kot_snap, now_ts)?;
        tx.commit()?;
        Ok(json!({ "ok": true, "kot_id": kot_id, "kitchen_status": next }))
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

        let (src_status, src_num, src_disc, src_charges): (String, String, i64, i64) = tx
            .query_row(
                "SELECT status, order_number, discount_minor, charges_minor FROM orders WHERE id = ?1",
                params![source_order_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .map_err(|_| anyhow!("Source order not found."))?;
        let (tgt_status, tgt_num): (String, String) = tx
            .query_row(
                "SELECT status, order_number FROM orders WHERE id = ?1",
                params![target_order_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|_| anyhow!("Target order not found."))?;

        if !matches!(src_status.as_str(), "OPEN" | "HOLD") {
            return Err(anyhow!("Source order {src_num} must be OPEN or HOLD to merge (settle or cancel active invoices first)."));
        }
        if !matches!(tgt_status.as_str(), "OPEN" | "HOLD" | "BILLED") {
            return Err(anyhow!("Target order {tgt_num} cannot accept merged items (status: {tgt_status})."));
        }

        let src_invoiced: i64 = tx.query_row(
            "SELECT COUNT(*) FROM invoices WHERE order_id = ?1 AND status != 'CANCELLED'",
            params![source_order_id],
            |r| r.get(0),
        )?;
        if src_invoiced > 0 {
            return Err(anyhow!("Cancel active invoices on {src_num} before merging."));
        }

        tx.execute(
            "UPDATE order_items SET order_id = ?2, updated_at = ?3 WHERE order_id = ?1",
            params![source_order_id, target_order_id, now_ts],
        )?;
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
            "UPDATE orders SET discount_minor = discount_minor + ?2, charges_minor = charges_minor + ?3, status = CASE WHEN status = 'HOLD' THEN 'OPEN' ELSE status END, updated_at = ?4 WHERE id = ?1",
            params![target_order_id, src_disc, src_charges, now_ts],
        )?;
        tx.execute(
            "UPDATE orders SET status = 'CANCELLED', merged_into_order_id = ?2, discount_minor = 0, charges_minor = 0, table_id = NULL, updated_at = ?3 WHERE id = ?1",
            params![source_order_id, target_order_id, now_ts],
        )?;
        tx.execute(
            "DELETE FROM table_sessions WHERE active_order_id = ?1",
            params![source_order_id],
        )?;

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

        let resolved_target_order_id = if let Some(tid) = target_order_id.filter(|s| !s.trim().is_empty()) {
            if tid == source_order_id {
                return Err(anyhow!("Target order must be different from source order."));
            }
            let st: String = tx
                .query_row("SELECT status FROM orders WHERE id = ?1", params![tid], |r| r.get(0))
                .map_err(|_| anyhow!("Target order not found."))?;
            if !matches!(st.as_str(), "OPEN" | "HOLD" | "BILLED") {
                return Err(anyhow!("Target order cannot accept transferred items."));
            }
            tid.to_string()
        } else if let Some(tbl_id) = target_table_id.filter(|s| !s.trim().is_empty()) {
            let existing: Option<String> = tx
                .query_row(
                    "SELECT id FROM orders WHERE table_id = ?1 AND status IN ('OPEN', 'HOLD', 'BILLED') LIMIT 1",
                    params![tbl_id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(eid) = existing {
                if eid == source_order_id {
                    return Err(anyhow!("Items are already on this table."));
                }
                eid
            } else {
                let table_code: String = tx
                    .query_row("SELECT table_code FROM dining_tables WHERE id = ?1", params![tbl_id], |r| r.get(0))
                    .map_err(|_| anyhow!("Target table not found."))?;
                let seq = next_seq(&tx, "order")?;
                let new_oid = new_uuid();
                let ord_no = format!("ORD-{seq:05}");
                tx.execute(
                    "INSERT INTO orders (id, order_number, order_channel_code, table_id, table_code, status, created_by_name, created_at, updated_at) VALUES (?1, ?2, 'DINE_IN', ?3, ?4, 'OPEN', ?5, ?6, ?6)",
                    params![new_oid, ord_no, tbl_id, table_code, actor_name, now_ts],
                )?;
                new_oid
            }
        } else {
            return Err(anyhow!("Specify a target order or table."));
        };

        let mut moved_count = 0usize;
        for (item_id, move_qty_th) in items {
            if *move_qty_th <= 0 {
                continue;
            }
            let row: (String, Option<String>, Option<String>, Option<String>, String, String, String, String, i64, i64, String, i64, i64, i64, Option<i64>, i64, String, String, i64, String) = tx
                .query_row(
                    "SELECT id, menu_item_id, menu_item_variation_id, variation_name, item_name, category_name, dietary_type, kitchen_station, unit_price_minor, packing_charge_minor, packing_charge_mode, quantity_thousandths, invoiced_quantity_thousandths, tax_rate_bps, is_tax_inclusive, is_discountable, selected_modifiers, note, is_complimentary, kitchen_status FROM order_items WHERE id = ?1 AND order_id = ?2",
                    params![item_id, source_order_id],
                    |r| Ok((
                        r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?,
                        r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?, r.get(11)?,
                        r.get(12)?, r.get(13)?, r.get(14)?, r.get(15)?, r.get(16)?, r.get(17)?,
                        r.get(18)?, r.get(19)?,
                    )),
                )
                .map_err(|_| anyhow!("Order item not found on source order."))?;
            let unbilled = (row.11 - row.12).max(0);
            if *move_qty_th > unbilled {
                return Err(anyhow!("Cannot transfer more than unbilled quantity for '{}'.", row.4));
            }
            if row.19 == "VOID" {
                continue;
            }
            if *move_qty_th == row.11 && row.12 == 0 {
                tx.execute(
                    "UPDATE order_items SET order_id = ?2, updated_at = ?3 WHERE id = ?1",
                    params![item_id, resolved_target_order_id, now_ts],
                )?;
            } else {
                tx.execute(
                    "UPDATE order_items SET quantity_thousandths = quantity_thousandths - ?2, updated_at = ?3 WHERE id = ?1",
                    params![item_id, move_qty_th, now_ts],
                )?;
                let split_id = new_uuid();
                tx.execute(
                    r#"
                    INSERT INTO order_items (
                      id, order_id, menu_item_id, menu_item_variation_id, variation_name, item_name,
                      category_name, dietary_type, kitchen_station, unit_price_minor, packing_charge_minor,
                      packing_charge_mode, quantity_thousandths, invoiced_quantity_thousandths,
                      tax_rate_bps, is_tax_inclusive, is_discountable, selected_modifiers,
                      note, is_complimentary, kitchen_status, created_at, updated_at
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 0, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?21)
                    "#,
                    params![
                        split_id, resolved_target_order_id, row.1, row.2, row.3, row.4,
                        row.5, row.6, row.7, row.8, row.9, row.10, move_qty_th, row.13,
                        row.14, row.15, row.16, row.17, row.18, row.19, now_ts
                    ],
                )?;
            }
            moved_count += 1;
        }
        if moved_count == 0 {
            return Err(anyhow!("No eligible items transferred."));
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
}

#[allow(clippy::too_many_arguments)]
fn enqueue_station_kot_prints_tx(
    tx: &rusqlite::Connection,
    kot_id: &str,
    kot_number: &str,
    kot_type: &str,
    order_detail: &Value,
    actor_name: &str,
    staged: &[(String, String, Option<String>, String, i64, String, String)],
    now_ts: i64,
) {
    let settings = crate::db::ops::load_outlet_settings_json_tx(tx);
    if !settings.get("auto_print_kot").and_then(|v| v.as_bool()).unwrap_or(true) {
        return;
    }
    let order_no = order_detail.get("order_number").and_then(|v| v.as_str()).unwrap_or("");
    let channel = order_detail.get("order_channel_code").and_then(|v| v.as_str()).unwrap_or("DINE_IN");
    let table_code = order_detail.get("table_code").and_then(|v| v.as_str());
    let mut by_station: std::collections::BTreeMap<String, Vec<Value>> = std::collections::BTreeMap::new();
    for (_oid, name, vname, station, qty, note, mods) in staged {
        let st_key = if station.trim().is_empty() {
            "KITCHEN".to_string()
        } else {
            station.trim().to_ascii_uppercase()
        };
        by_station.entry(st_key).or_default().push(json!({
            "item_name": name,
            "variation_name": vname,
            "qty_delta_th": qty,
            "note": note,
            "modifiers": serde_json::from_str::<Value>(mods).unwrap_or_else(|_| json!([])),
        }));
    }
    use base64::Engine;
    for (station, st_items) in by_station {
        let printers = crate::db::ops::resolve_printers_for_station_tx(tx, "KOT", &station);
        for pr in printers {
            let (txt, raw) = crate::escpos::format_kot_escpos(
                kot_number, kot_type, &station, order_no, channel, table_code,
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
}

#[allow(clippy::too_many_arguments)]
fn enqueue_void_kot_print_tx(
    tx: &rusqlite::Connection,
    kot_id: &str,
    kot_number: &str,
    order_detail: &Value,
    station: &str,
    item_name: &str,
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
    let st_key = if station.trim().is_empty() {
        "KITCHEN".to_string()
    } else {
        station.trim().to_ascii_uppercase()
    };
    let st_items = vec![json!({
        "item_name": item_name,
        "qty_delta_th": cancel_qty_th,
        "reason": reason,
    })];
    use base64::Engine;
    for pr in crate::db::ops::resolve_printers_for_station_tx(tx, "VOID_KOT", &st_key) {
        let (txt, raw) = crate::escpos::format_kot_escpos(
            kot_number, "VOID", &st_key, order_no, channel, table_code,
            actor_name, &st_items, now_ts, pr.paper_width_mm,
        );
        let b64 = base64::engine::general_purpose::STANDARD.encode(&raw);
        let _ = crate::db::ops::enqueue_print_job_raw_tx(
            tx, "VOID_KOT", Some(&pr.id), Some(kot_id), &txt, Some(&b64), now_ts,
        );
    }
}
