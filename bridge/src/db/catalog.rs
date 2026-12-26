use anyhow::Result;
use rusqlite::params;

use super::LocalDb;

impl LocalDb {
    pub fn save_catalog_bundle(&self, bundle: &serde_json::Value) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        if let Some(cats) = bundle.get("categories").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM menu_categories", [])?;
            for c in cats {
                let id = c.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = c.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO menu_categories (id, parent_id, name, description, display_order, is_active, version) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        id,
                        c.get("parent_id").and_then(|v| v.as_str()),
                        name,
                        c.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                        c.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1),
                        i64::from(c.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        c.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }

        if let Some(items) = bundle.get("items").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM menu_items", [])?;
            for i in items {
                let id = i.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = i.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                tx.execute(
                    r#"
                    INSERT INTO menu_items
                      (id, category_id, category_name, name, short_code, description, dietary_type,
                       base_price_minor, effective_price_minor, container_charge_minor, tax_group_id,
                       hsn_sac_code, kitchen_station, modifiers_json, schedule_json, is_available,
                       is_active, has_override, version)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
                    "#,
                    params![
                        id,
                        i.get("category_id").and_then(|v| v.as_str()).unwrap_or(""),
                        i.get("category_name").and_then(|v| v.as_str()).unwrap_or(""),
                        name,
                        i.get("short_code").and_then(|v| v.as_str()),
                        i.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                        i.get("dietary_type").and_then(|v| v.as_str()).unwrap_or("VEG"),
                        i.get("base_price_minor").and_then(|v| v.as_i64()).unwrap_or(0),
                        i.get("effective_price_minor").and_then(|v| v.as_i64()).unwrap_or(0),
                        i.get("container_charge_minor").and_then(|v| v.as_i64()).unwrap_or(0),
                        i.get("tax_group_id").and_then(|v| v.as_str()),
                        i.get("hsn_sac_code").and_then(|v| v.as_str()),
                        i.get("kitchen_station").and_then(|v| v.as_str()).unwrap_or("KITCHEN"),
                        i.get("modifiers_json").map(|v| v.to_string()).unwrap_or_else(|| "[]".into()),
                        i.get("schedule_json").filter(|v| !v.is_null()).map(|v| v.to_string()),
                        i64::from(i.get("is_available").and_then(|v| v.as_bool()).unwrap_or(true)),
                        i64::from(i.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        i64::from(i.get("has_override").and_then(|v| v.as_bool()).unwrap_or(false)),
                        i.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
            // Preserve unsynced local 86 toggles so an arriving cloud pull cannot clobber them.
            tx.execute(
                r#"
                UPDATE menu_items
                SET is_available = (
                    SELECT q.is_available FROM pending_86_queue q WHERE q.item_id = menu_items.id
                )
                WHERE id IN (SELECT item_id FROM pending_86_queue)
                "#,
                [],
            )?;
        }

        if let Some(overrides) = bundle.get("price_overrides").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM item_price_overrides", [])?;
            for o in overrides {
                let id = o.get("id").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO item_price_overrides (id, outlet_id, item_id, section_id, channel_code, price_minor) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        id,
                        o.get("outlet_id").and_then(|v| v.as_str()).unwrap_or(""),
                        o.get("item_id").and_then(|v| v.as_str()).unwrap_or(""),
                        o.get("section_id").and_then(|v| v.as_str()),
                        o.get("channel_code").and_then(|v| v.as_str()),
                        o.get("price_minor").and_then(|v| v.as_i64()).unwrap_or(0),
                    ],
                )?;
            }
        }

        tx.commit()?;
        Ok(())
    }

    pub fn save_tables_bundle(&self, bundle: &serde_json::Value) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;

        if let Some(sections) = bundle.get("sections").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM floor_sections", [])?;
            for s in sections {
                let id = s.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = s.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO floor_sections (id, outlet_id, name, service_charge_enabled, service_charge_bps, display_order, is_active, version) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        id,
                        s.get("outlet_id").and_then(|v| v.as_str()).unwrap_or(""),
                        name,
                        i64::from(s.get("service_charge_enabled").and_then(|v| v.as_bool()).unwrap_or(false)),
                        s.get("service_charge_bps").and_then(|v| v.as_i64()).unwrap_or(0),
                        s.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1),
                        i64::from(s.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        s.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }

        if let Some(tables) = bundle.get("tables").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM dining_tables", [])?;
            for t in tables {
                let id = t.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let code = t.get("table_code").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || code.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO dining_tables (id, outlet_id, section_id, table_code, capacity, display_order, is_active, version) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        id,
                        t.get("outlet_id").and_then(|v| v.as_str()).unwrap_or(""),
                        t.get("section_id").and_then(|v| v.as_str()).unwrap_or(""),
                        code,
                        t.get("capacity").and_then(|v| v.as_i64()).unwrap_or(4),
                        t.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1),
                        i64::from(t.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        t.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }

        tx.commit()?;
        Ok(())
    }

    pub fn load_menu_payload(&self) -> serde_json::Value {
        let conn = self.conn();
        let categories: Vec<serde_json::Value> = conn
            .prepare("SELECT id, parent_id, name, description, display_order, is_active, version FROM menu_categories WHERE is_active = 1 ORDER BY display_order ASC, name ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(serde_json::json!({
                        "id": r.get::<_, String>(0)?,
                        "parent_id": r.get::<_, Option<String>>(1)?,
                        "name": r.get::<_, String>(2)?,
                        "description": r.get::<_, String>(3)?,
                        "display_order": r.get::<_, i64>(4)?,
                        "is_active": r.get::<_, i64>(5)? != 0,
                        "version": r.get::<_, i64>(6)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let items: Vec<serde_json::Value> = conn
            .prepare(
                "SELECT id, category_id, category_name, name, short_code, description, dietary_type, base_price_minor, effective_price_minor, container_charge_minor, tax_group_id, hsn_sac_code, kitchen_station, modifiers_json, is_available, is_active, has_override, version FROM menu_items WHERE is_active = 1 ORDER BY category_name ASC, name ASC",
            )
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    let mods_raw: String = r.get(13)?;
                    Ok(serde_json::json!({
                        "id": r.get::<_, String>(0)?,
                        "category_id": r.get::<_, String>(1)?,
                        "category_name": r.get::<_, String>(2)?,
                        "name": r.get::<_, String>(3)?,
                        "short_code": r.get::<_, Option<String>>(4)?,
                        "description": r.get::<_, String>(5)?,
                        "dietary_type": r.get::<_, String>(6)?,
                        "base_price_minor": r.get::<_, i64>(7)?,
                        "effective_price_minor": r.get::<_, i64>(8)?,
                        "container_charge_minor": r.get::<_, i64>(9)?,
                        "tax_group_id": r.get::<_, Option<String>>(10)?,
                        "hsn_sac_code": r.get::<_, Option<String>>(11)?,
                        "kitchen_station": r.get::<_, String>(12)?,
                        "modifiers_json": serde_json::from_str::<serde_json::Value>(&mods_raw).unwrap_or_else(|_| serde_json::json!([])),
                        "is_available": r.get::<_, i64>(14)? != 0,
                        "is_active": r.get::<_, i64>(15)? != 0,
                        "has_override": r.get::<_, i64>(16)? != 0,
                        "version": r.get::<_, i64>(17)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let price_overrides: Vec<serde_json::Value> = conn
            .prepare("SELECT id, outlet_id, item_id, section_id, channel_code, price_minor FROM item_price_overrides")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(serde_json::json!({
                        "id": r.get::<_, String>(0)?,
                        "outlet_id": r.get::<_, String>(1)?,
                        "item_id": r.get::<_, String>(2)?,
                        "section_id": r.get::<_, Option<String>>(3)?,
                        "channel_code": r.get::<_, Option<String>>(4)?,
                        "price_minor": r.get::<_, i64>(5)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        serde_json::json!({
            "categories": categories,
            "items": items,
            "price_overrides": price_overrides,
        })
    }

    pub fn load_floorplan_payload(&self) -> serde_json::Value {
        let conn = self.conn();
        let sections: Vec<serde_json::Value> = conn
            .prepare("SELECT id, outlet_id, name, service_charge_enabled, service_charge_bps, display_order, is_active, version FROM floor_sections WHERE is_active = 1 ORDER BY display_order ASC, name ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(serde_json::json!({
                        "id": r.get::<_, String>(0)?,
                        "outlet_id": r.get::<_, String>(1)?,
                        "name": r.get::<_, String>(2)?,
                        "service_charge_enabled": r.get::<_, i64>(3)? != 0,
                        "service_charge_bps": r.get::<_, i64>(4)?,
                        "display_order": r.get::<_, i64>(5)?,
                        "is_active": r.get::<_, i64>(6)? != 0,
                        "version": r.get::<_, i64>(7)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let tables: Vec<serde_json::Value> = conn
            .prepare("SELECT id, outlet_id, section_id, table_code, capacity, display_order, is_active, version FROM dining_tables WHERE is_active = 1 ORDER BY display_order ASC, table_code ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(serde_json::json!({
                        "id": r.get::<_, String>(0)?,
                        "outlet_id": r.get::<_, String>(1)?,
                        "section_id": r.get::<_, String>(2)?,
                        "table_code": r.get::<_, String>(3)?,
                        "capacity": r.get::<_, i64>(4)?,
                        "display_order": r.get::<_, i64>(5)?,
                        "is_active": r.get::<_, i64>(6)? != 0,
                        "version": r.get::<_, i64>(7)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        serde_json::json!({
            "sections": sections,
            "tables": tables,
        })
    }

    pub fn set_item_availability(&self, item_id: &str, is_available: bool) -> Result<bool> {
        let conn = self.conn();
        let affected = conn.execute(
            "UPDATE menu_items SET is_available = ?2 WHERE id = ?1",
            params![item_id, i64::from(is_available)],
        )?;
        Ok(affected > 0)
    }

    pub fn queue_pending_availability(&self, item_id: &str, is_available: bool, updated_at: i64) -> Result<()> {
        let conn = self.conn();
        conn.execute(
            r#"
            INSERT INTO pending_86_queue (item_id, is_available, updated_at)
            VALUES (?1, ?2, ?3)
            ON CONFLICT(item_id) DO UPDATE SET
              is_available = excluded.is_available,
              updated_at = excluded.updated_at
            "#,
            params![item_id, i64::from(is_available), updated_at],
        )?;
        Ok(())
    }

    pub fn list_pending_availability(&self) -> Vec<(String, bool)> {
        let conn = self.conn();
        conn.prepare("SELECT item_id, is_available FROM pending_86_queue ORDER BY updated_at ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? != 0)))
                    .ok()
                    .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default()
    }

    pub fn clear_pending_availability(&self, item_id: &str) -> Result<()> {
        let conn = self.conn();
        conn.execute("DELETE FROM pending_86_queue WHERE item_id = ?1", params![item_id])?;
        Ok(())
    }

    pub fn active_menu_item_count(&self) -> i64 {
        let conn = self.conn();
        conn.query_row(
            "SELECT COUNT(*) FROM menu_items WHERE is_active = 1",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0)
    }
}
