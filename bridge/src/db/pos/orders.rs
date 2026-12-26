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

        let item_row: (String, String, String, String, i64, Option<String>, i64) = tx
            .query_row(
                "SELECT name, category_name, dietary_type, kitchen_station, effective_price_minor, tax_group_id, is_available FROM menu_items WHERE id = ?1",
                params![input.item_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
            )
            .map_err(|_| anyhow!("Menu item not found"))?;
        if item_row.6 == 0 {
            return Err(anyhow!("{} is currently Out of Stock (86'd)", item_row.0));
        }

        let base_price = resolve_item_price(&tx, input.item_id, item_row.4, section_id.as_deref(), &channel_code);
        let unit_price = (base_price + modifier_delta_sum(input.modifiers)).max(0);
        let (_, _, _, tax_groups) = resolve_outlet_tax_config(&tx);
        let (tax_bps, _) = total_tax_bps(&tax_groups, item_row.5.as_deref());
        let qty_th = input.qty_thousandths.max(1);
        let mods_str = input.modifiers.to_string();

        let existing_staged: Option<String> = tx
            .query_row(
                "SELECT id FROM order_items WHERE order_id = ?1 AND item_id = ?2 AND kot_status = 'STAGED' AND modifiers_json = ?3 AND note = ?4 LIMIT 1",
                params![input.order_id, input.item_id, mods_str, input.note.trim()],
                |r| r.get(0),
            )
            .optional()?;

        if let Some(eid) = existing_staged {
            tx.execute(
                "UPDATE order_items SET qty_thousandths = qty_thousandths + ?2, updated_at = ?3 WHERE id = ?1",
                params![eid, qty_th, input.now_ts],
            )?;
        } else {
            tx.execute(
                "INSERT INTO order_items (id, order_id, item_id, item_name, category_name, dietary_type, kitchen_station, unit_price_minor, qty_thousandths, tax_group_id, tax_rate_bps, modifiers_json, note, kot_status, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 'STAGED', ?14, ?14)",
                params![
                    new_uuid(), input.order_id, input.item_id, item_row.0, item_row.1,
                    item_row.2, item_row.3, unit_price, qty_th, item_row.5, tax_bps,
                    mods_str, input.note.trim(), input.now_ts,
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
            "SELECT id, item_name, kitchen_station, qty_thousandths, note, modifiers_json FROM order_items WHERE order_id = ?1 AND kot_status = 'STAGED' ORDER BY created_at ASC",
        )?;
        let staged: Vec<(String, String, String, i64, String, String)> = stmt
            .query_map(params![order_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))?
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
            .map(|(oid, name, station, qty, note, mods)| {
                json!({
                    "order_item_id": oid,
                    "item_name": name,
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
            "SELECT oi.id, oi.item_id, oi.modifiers_json, mi.effective_price_minor FROM order_items oi JOIN menu_items mi ON mi.id = oi.item_id WHERE oi.order_id = ?1 AND oi.invoiced_qty_th = 0 AND oi.kot_status != 'VOID'",
        )?;
        let rows: Vec<(String, String, String, i64)> = stmt
            .query_map(params![order_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .filter_map(|r| r.ok())
            .collect();
        drop(stmt);
        for (oid, item_id, mods_raw, base_eff) in rows {
            let mods: Value = serde_json::from_str(&mods_raw).unwrap_or_else(|_| json!([]));
            let area_price = resolve_item_price(&tx, &item_id, base_eff, Some(&target_section), &channel_code);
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
