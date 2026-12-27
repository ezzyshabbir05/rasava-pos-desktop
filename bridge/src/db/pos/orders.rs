use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use super::{
    load_kot_snapshot_tx, load_order_detail_tx, modifier_delta_sum, next_seq, record_pos_audit_tx,
    resolve_item_price, resolve_outlet_tax_config, snapshot_order_to_outbox, total_tax_bps,
    AddOrderItemInput, AuditEventInput, CompItemInput, CreateOrderInput, OrderGuestInput,
    VoidItemInput,
};
use crate::db::{enqueue_outbox_tx, new_uuid, LocalDb};

impl LocalDb {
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

        let seq = next_seq(&tx, "order")?;
        let order_id = new_uuid();
        let order_number = format!("ORD-{seq:04}");
        let status = if input.hold { "HOLD" } else { "OPEN" };
        tx.execute(
            "INSERT INTO orders (id, order_number, channel_code, table_id, table_code, customer_id, guest_name, guest_phone, delivery_address, status, created_by_name, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)",
            params![
                order_id, order_number, input.channel_code.to_ascii_uppercase(), input.table_id,
                table_code, input.customer_id, input.guest_name.trim(), input.guest_phone.trim(),
                input.delivery_address.trim(), status, input.actor_name, input.now_ts,
            ],
        )?;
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

        let (channel_code, table_id, status): (String, Option<String>, String) = tx
            .query_row("SELECT channel_code, table_id, status FROM orders WHERE id = ?1", params![input.order_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .map_err(|_| anyhow!("Order not found"))?;
        if matches!(status.as_str(), "CLOSED" | "CANCELLED") {
            return Err(anyhow!("Order is already closed"));
        }

        let section_id: Option<String> = if let Some(tid) = table_id.as_deref() {
            tx.query_row("SELECT section_id FROM dining_tables WHERE id = ?1", params![tid], |r| r.get(0))
                .optional()?
        } else {
            None
        };

        struct MenuItemRow {
            name: String,
            category_name: String,
            dietary_type: String,
            kitchen_station: String,
            base_price_minor: i64,
            container_charge_minor: i64,
            container_charge_mode: String,
            tax_group_id: Option<String>,
            tax_inclusive_override: Option<i64>,
            has_variations: i64,
            is_discountable: i64,
            is_open_price: i64,
            is_available: i64,
        }

        let item = tx
            .query_row(
                r#"
                SELECT name, category_name, dietary_type, kitchen_station, base_price_minor,
                       container_charge_minor, container_charge_mode, tax_group_id,
                       tax_inclusive_override, has_variations, is_discountable, is_open_price,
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
                        container_charge_minor: r.get(5)?,
                        container_charge_mode: r.get(6)?,
                        tax_group_id: r.get(7)?,
                        tax_inclusive_override: r.get(8)?,
                        has_variations: r.get(9)?,
                        is_discountable: r.get(10)?,
                        is_open_price: r.get(11)?,
                        is_available: r.get(12)?,
                    })
                },
            )
            .map_err(|_| anyhow!("Menu item not found"))?;
        if item.is_available == 0 {
            return Err(anyhow!("{} is currently Out of Stock (86'd)", item.name));
        }

        let mut variation_id: Option<String> = None;
        let mut variation_name: Option<String> = None;
        let mut default_price = item.base_price_minor;
        let mut packing_charge = item.container_charge_minor;
        let mut eff_tax_group_id = item.tax_group_id.clone();
        let mut eff_station = item.kitchen_station.clone();

        if item.has_variations != 0 {
            let chosen_vid = if let Some(vid) = input.variation_id {
                Some(vid.to_string())
            } else {
                tx.query_row(
                    "SELECT id FROM item_variations WHERE item_id = ?1 AND is_active = 1 ORDER BY is_default DESC, display_order ASC LIMIT 1",
                    params![input.item_id],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
            };
            let Some(vid) = chosen_vid else {
                return Err(anyhow!("Please select a variation for {}", item.name));
            };
            let vrow: (String, i64, i64, Option<String>, Option<String>, i64) = tx
                .query_row(
                    "SELECT name, price_minor, container_charge_minor, tax_group_id, kitchen_station, is_available FROM item_variations WHERE id = ?1 AND item_id = ?2 AND is_active = 1",
                    params![vid, input.item_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
                )
                .map_err(|_| anyhow!("Selected variation not found for {}", item.name))?;
            if vrow.5 == 0 {
                return Err(anyhow!("{} ({}) is currently Out of Stock (86'd)", item.name, vrow.0));
            }
            variation_id = Some(vid);
            variation_name = Some(vrow.0);
            default_price = vrow.1;
            if vrow.2 > 0 {
                packing_charge = vrow.2;
            }
            if vrow.3.is_some() {
                eff_tax_group_id = vrow.3;
            }
            if let Some(st) = vrow.4.filter(|s| !s.trim().is_empty()) {
                eff_station = st;
            }
        }

        // Resolve authoritative add-on prices & availability, preserving combo selections.
        let mut normalized_mods: Vec<Value> = Vec::new();
        let mut addon_counts_by_group: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
        if let Some(arr) = input.modifiers.as_array() {
            for m in arr {
                let qty = m.get("qty").and_then(|v| v.as_i64()).unwrap_or(1).max(1);
                if let Some(addon_id) = m.get("addon_id").and_then(|v| v.as_str()) {
                    let arow: (String, String, i64, i64) = tx
                        .query_row(
                            "SELECT group_id, name, price_minor, is_available FROM addon_items WHERE id = ?1 AND is_active = 1",
                            params![addon_id],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                        )
                        .map_err(|_| anyhow!("Selected add-on no longer exists"))?;
                    if arow.3 == 0 {
                        return Err(anyhow!("Add-on '{}' is currently Out of Stock (86'd)", arow.1));
                    }
                    let gmax_qty: i64 = tx
                        .query_row(
                            "SELECT CASE WHEN allow_multiple_per_option != 0 THEN max_qty_per_option ELSE 1 END FROM addon_groups WHERE id = ?1",
                            params![arow.0],
                            |r| r.get(0),
                        )
                        .unwrap_or(1);
                    if qty > gmax_qty.max(1) {
                        return Err(anyhow!("Quantity for '{}' exceeds maximum allowed ({})", arow.1, gmax_qty.max(1)));
                    }
                    *addon_counts_by_group.entry(arow.0.clone()).or_insert(0) += qty;
                    normalized_mods.push(json!({
                        "addon_id": addon_id,
                        "group_id": arow.0,
                        "name": arow.1,
                        "price_delta_minor": arow.2,
                        "qty": qty,
                    }));
                } else {
                    normalized_mods.push(m.clone());
                }
            }
        }

        // Validate min/max constraints for active add-on groups (variation-specific if linked, else item-level).
        let linked_groups: Vec<(String, String, i64, i64)> = if let Some(vid) = variation_id.as_deref() {
            let mut vstmt = tx.prepare(
                "SELECT ag.id, ag.name, ag.min_select, ag.max_select FROM item_variation_addon_groups l JOIN addon_groups ag ON ag.id = l.addon_group_id WHERE l.variation_id = ?1 AND ag.is_active = 1 ORDER BY l.display_order ASC",
            )?;
            let rows: Vec<_> = vstmt
                .query_map(params![vid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .filter_map(|r| r.ok())
                .collect();
            drop(vstmt);
            if !rows.is_empty() {
                rows
            } else {
                let mut istmt = tx.prepare(
                    "SELECT ag.id, ag.name, ag.min_select, ag.max_select FROM item_addon_groups l JOIN addon_groups ag ON ag.id = l.addon_group_id WHERE l.item_id = ?1 AND ag.is_active = 1 ORDER BY l.display_order ASC",
                )?;
                let irows: Vec<_> = istmt
                    .query_map(params![input.item_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                    .filter_map(|r| r.ok())
                    .collect();
                drop(istmt);
                irows
            }
        } else {
            let mut istmt = tx.prepare(
                "SELECT ag.id, ag.name, ag.min_select, ag.max_select FROM item_addon_groups l JOIN addon_groups ag ON ag.id = l.addon_group_id WHERE l.item_id = ?1 AND ag.is_active = 1 ORDER BY l.display_order ASC",
            )?;
            let irows: Vec<_> = istmt
                .query_map(params![input.item_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .filter_map(|r| r.ok())
                .collect();
            drop(istmt);
            irows
        };
        for (gid, gname, min_sel, max_sel) in &linked_groups {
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
            input.open_price_minor.unwrap_or_else(|| {
                resolve_item_price(&tx, input.item_id, variation_id.as_deref(), default_price, section_id.as_deref(), &channel_code)
            })
        } else {
            resolve_item_price(&tx, input.item_id, variation_id.as_deref(), default_price, section_id.as_deref(), &channel_code)
        };
        let unit_price = (base_price + modifier_delta_sum(&mods_val)).max(0);
        let (_, _, _, tax_groups) = resolve_outlet_tax_config(&tx);
        let (tax_bps, _) = total_tax_bps(&tax_groups, eff_tax_group_id.as_deref());
        let qty_th = input.qty_thousandths.max(1);
        let mods_str = mods_val.to_string();

        let existing_staged: Option<String> = if item.is_open_price != 0 {
            None
        } else {
            tx.query_row(
                "SELECT id FROM order_items WHERE order_id = ?1 AND item_id = ?2 AND COALESCE(variation_id, '') = COALESCE(?3, '') AND kot_status = 'STAGED' AND modifiers_json = ?4 AND note = ?5 LIMIT 1",
                params![input.order_id, input.item_id, variation_id.as_deref(), mods_str, input.note.trim()],
                |r| r.get(0),
            )
            .optional()?
        };

        if let Some(eid) = existing_staged {
            tx.execute(
                "UPDATE order_items SET qty_thousandths = qty_thousandths + ?2, updated_at = ?3 WHERE id = ?1",
                params![eid, qty_th, input.now_ts],
            )?;
        } else {
            tx.execute(
                r#"
                INSERT INTO order_items
                  (id, order_id, item_id, variation_id, variation_name, item_name, category_name,
                   dietary_type, kitchen_station, unit_price_minor, packing_charge_minor,
                   container_charge_mode, qty_thousandths, tax_group_id, tax_rate_bps,
                   tax_inclusive_override, is_discountable, modifiers_json, note, kot_status,
                   created_at, updated_at)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, 'STAGED', ?20, ?20)
                "#,
                params![
                    new_uuid(), input.order_id, input.item_id, variation_id, variation_name,
                    item.name, item.category_name, item.dietary_type, eff_station, unit_price,
                    packing_charge, item.container_charge_mode, qty_th, eff_tax_group_id, tax_bps,
                    item.tax_inclusive_override, item.is_discountable, mods_str, input.note.trim(),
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
                "DELETE FROM order_items WHERE id = ?1 AND order_id = ?2 AND kot_status = 'STAGED'",
                params![order_item_id, order_id],
            )?;
        } else if let Some(n) = note {
            tx.execute(
                "UPDATE order_items SET qty_thousandths = ?3, note = ?4, updated_at = ?5 WHERE id = ?1 AND order_id = ?2 AND kot_status = 'STAGED'",
                params![order_item_id, order_id, qty_th, n.trim(), now_ts],
            )?;
        } else {
            tx.execute(
                "UPDATE order_items SET qty_thousandths = ?3, updated_at = ?4 WHERE id = ?1 AND order_id = ?2 AND kot_status = 'STAGED'",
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
            "SELECT id, item_name, variation_name, kitchen_station, qty_thousandths, note, modifiers_json FROM order_items WHERE order_id = ?1 AND kot_status = 'STAGED' ORDER BY created_at ASC",
        )?;
        let staged: Vec<(String, String, Option<String>, String, i64, String, String)> = stmt
            .query_map(params![order_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))?
            .filter_map(|r| r.ok())
            .collect();
        drop(stmt);
        if staged.is_empty() {
            return Err(anyhow!("No new items to send to kitchen"));
        }

        let prev_kots: i64 = tx.query_row("SELECT COUNT(*) FROM kots WHERE order_id = ?1 AND kot_type != 'VOID'", params![order_id], |r| r.get(0))?;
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
                    "modifiers_json": serde_json::from_str::<Value>(mods).unwrap_or_else(|_| json!([])),
                })
            })
            .collect();

        tx.execute(
            "INSERT INTO kots (id, order_id, kot_number, kot_type, kds_status, items_json, created_by_name, created_at) VALUES (?1, ?2, ?3, ?4, 'PENDING', ?5, ?6, ?7)",
            params![kot_id, order_id, kot_number, kot_type, Value::Array(items_json).to_string(), actor_name, now_ts],
        )?;
        tx.execute(
            "UPDATE order_items SET kot_status = 'PENDING', updated_at = ?2 WHERE order_id = ?1 AND kot_status = 'STAGED'",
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
        tx.commit()?;
        Ok(out)
    }

    pub fn void_fired_item(&self, input: &VoidItemInput<'_>) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        let (item_name, station, qty_th, invoiced_th): (String, String, i64, i64) = tx
            .query_row(
                "SELECT item_name, kitchen_station, qty_thousandths, invoiced_qty_th FROM order_items WHERE id = ?1 AND order_id = ?2",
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
                "UPDATE order_items SET qty_thousandths = 0, kot_status = 'VOID', void_reason = ?3, approved_by_name = ?4, updated_at = ?5 WHERE id = ?1 AND order_id = ?2",
                params![input.order_item_id, input.order_id, input.reason, input.approved_by_name, input.now_ts],
            )?;
        } else {
            tx.execute(
                "UPDATE order_items SET qty_thousandths = ?3, void_reason = ?4, approved_by_name = ?5, updated_at = ?6 WHERE id = ?1 AND order_id = ?2",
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
            "INSERT INTO kots (id, order_id, kot_number, kot_type, kds_status, items_json, created_by_name, created_at) VALUES (?1, ?2, ?3, 'VOID', 'VOID', ?4, ?5, ?6)",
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

        let (old_table, channel_code): (Option<String>, String) = tx
            .query_row("SELECT table_code, channel_code FROM orders WHERE id = ?1", params![order_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|_| anyhow!("Order not found"))?;
        let occupied: Option<String> = tx
            .query_row(
                "SELECT id FROM orders WHERE table_id = ?1 AND id != ?2 AND status IN ('OPEN', 'BILLED', 'HOLD') LIMIT 1",
                params![target_table_id, order_id],
                |r| r.get(0),
            )
            .optional()?;
        if occupied.is_some() {
            return Err(anyhow!("Target table is already occupied"));
        }
        let (target_code, target_section): (String, String) = tx
            .query_row("SELECT table_code, section_id FROM dining_tables WHERE id = ?1", params![target_table_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|_| anyhow!("Target table not found"))?;

        tx.execute(
            "UPDATE orders SET table_id = ?2, table_code = ?3, updated_at = ?4 WHERE id = ?1",
            params![order_id, target_table_id, target_code, now_ts],
        )?;

        let mut stmt = tx.prepare(
            "SELECT oi.id, oi.item_id, oi.variation_id, oi.modifiers_json, COALESCE(iv.price_minor, mi.base_price_minor), mi.is_open_price FROM order_items oi JOIN menu_items mi ON mi.id = oi.item_id LEFT JOIN item_variations iv ON iv.id = oi.variation_id WHERE oi.order_id = ?1 AND oi.invoiced_qty_th = 0 AND oi.kot_status != 'VOID'",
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
            let area_price = resolve_item_price(&tx, &item_id, vid.as_deref(), base_eff, Some(&target_section), &channel_code);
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
            "SELECT k.id, k.order_id, o.order_number, o.table_code, o.channel_code, k.kot_number, k.kot_type, k.kds_status, k.reprint_count, k.items_json, k.created_by_name, k.created_at FROM kots k JOIN orders o ON o.id = k.order_id ORDER BY k.created_at DESC LIMIT 150",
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
                    "channel_code": r.get::<_, String>(4)?,
                    "kot_number": r.get::<_, String>(5)?,
                    "kot_type": r.get::<_, String>(6)?,
                    "kds_status": r.get::<_, String>(7)?,
                    "reprint_count": r.get::<_, i64>(8)?,
                    "items_json": serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!([])),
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
        let items_raw: String = tx.query_row("SELECT items_json FROM kots WHERE id = ?1", params![kot_id], |r| r.get(0))?;
        tx.execute("UPDATE kots SET kds_status = ?2 WHERE id = ?1", params![kot_id, next])?;
        if let Ok(items) = serde_json::from_str::<Vec<Value>>(&items_raw) {
            for it in &items {
                if let Some(oid) = it.get("order_item_id").and_then(|v| v.as_str()) {
                    tx.execute(
                        "UPDATE order_items SET kot_status = ?2, updated_at = ?3 WHERE id = ?1 AND kot_status != 'VOID'",
                        params![oid, next, now_ts],
                    )?;
                }
            }
        }
        let kot_snap = load_kot_snapshot_tx(&tx, kot_id)?;
        enqueue_outbox_tx(&tx, "KOT_RECORD", &kot_snap, now_ts)?;
        tx.commit()?;
        Ok(json!({ "ok": true, "kot_id": kot_id, "kds_status": next }))
    }
}
