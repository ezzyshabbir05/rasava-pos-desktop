use anyhow::Result;
use rusqlite::params;
use serde_json::{json, Value};

use super::LocalDb;

impl LocalDb {
    pub fn save_catalog_bundle(&self, bundle: &Value) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        tx.execute_batch("PRAGMA defer_foreign_keys = ON;")?;

        // Delete present tables strictly children -> parents before inserting parents -> children.
        let delete_order: [(&str, &str); 7] = [
            ("price_overrides", "menu_item_price_overrides"),
            ("menu_item_addon_groups", "menu_item_addon_groups"),
            ("addon_options", "addon_options"),
            ("addon_groups", "addon_groups"),
            ("menu_item_variations", "menu_item_variations"),
            ("items", "menu_items"),
            ("categories", "menu_categories"),
        ];
        for (bundle_key, table) in delete_order {
            if bundle.get(bundle_key).and_then(|v| v.as_array()).is_some() {
                tx.execute(&format!("DELETE FROM {table}"), [])?;
            }
        }

        if let Some(cats) = bundle.get("categories").and_then(|v| v.as_array()) {
            for c in cats {
                let id = c.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = c.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                tx.execute(
                    r#"
                    INSERT INTO menu_categories
                      (id, name, description, image_url, default_kitchen_station, default_gst_rate_bps,
                       availability_schedule, display_order, is_active, version)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                    "#,
                    params![
                        id,
                        name,
                        c.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                        c.get("image_url").and_then(|v| v.as_str()),
                        c.get("default_kitchen_station").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()),
                        c.get("default_gst_rate_bps").and_then(|v| v.as_i64()),
                        c.get("availability_schedule").filter(|v| !v.is_null()).map(|v| v.to_string()),
                        c.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1),
                        i64::from(c.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        c.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }

        if let Some(items) = bundle.get("items").and_then(|v| v.as_array()) {
            for i in items {
                let id = i.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = i.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                let tax_inc = i
                    .get("is_tax_inclusive")
                    .and_then(|v| v.as_bool())
                    .map(i64::from);
                tx.execute(
                    r#"
                    INSERT INTO menu_items
                      (id, category_id, category_name, name, short_code, kot_print_name, barcode, mrp_minor,
                       description, image_url, item_kind, dietary_type, tags, order_types, prep_time_minutes,
                       allow_decimals, unit_label, base_price_minor, packing_charge_minor,
                       packing_charge_mode, gst_rate_bps, is_tax_inclusive, hsn_sac_code,
                       kitchen_station, availability_schedule, has_variations, is_favorite,
                       is_discountable, is_open_price, is_available, auto_turn_on_at, direct_inventory_item_id, display_order,
                       is_active, version)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35)
                    "#,
                    params![
                        id,
                        i.get("category_id").and_then(|v| v.as_str()).unwrap_or(""),
                        i.get("category_name").and_then(|v| v.as_str()).unwrap_or(""),
                        name,
                        i.get("short_code").and_then(|v| v.as_str()),
                        i.get("kot_print_name").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()),
                        i.get("barcode").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()),
                        i.get("mrp_minor").and_then(|v| v.as_i64()),
                        i.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                        i.get("image_url").and_then(|v| v.as_str()),
                        i.get("item_kind").and_then(|v| v.as_str()).unwrap_or("PREPARED"),
                        i.get("dietary_type").and_then(|v| v.as_str()).unwrap_or("VEG"),
                        i.get("tags").map(|v| v.to_string()).unwrap_or_else(|| "[]".into()),
                        i.get("order_types")
                            .map(|v| v.to_string())
                            .unwrap_or_else(|| r#"["DINE_IN","TAKEAWAY","DELIVERY"]"#.into()),
                        i.get("prep_time_minutes").and_then(|v| v.as_i64()),
                        i64::from(i.get("allow_decimals").and_then(|v| v.as_bool()).unwrap_or(false)),
                        i.get("unit_label").and_then(|v| v.as_str()).unwrap_or("pcs"),
                        i.get("base_price_minor").and_then(|v| v.as_i64()).unwrap_or(0),
                        i.get("packing_charge_minor").and_then(|v| v.as_i64()).unwrap_or(0),
                        i.get("packing_charge_mode").and_then(|v| v.as_str()).unwrap_or("PER_ITEM"),
                        i.get("gst_rate_bps").and_then(|v| v.as_i64()).unwrap_or(500),
                        tax_inc,
                        i.get("hsn_sac_code").and_then(|v| v.as_str()),
                        i.get("kitchen_station").and_then(|v| v.as_str()).unwrap_or("KITCHEN"),
                        i.get("availability_schedule").filter(|v| !v.is_null()).map(|v| v.to_string()),
                        i64::from(i.get("has_variations").and_then(|v| v.as_bool()).unwrap_or(false)),
                        i64::from(i.get("is_favorite").and_then(|v| v.as_bool()).unwrap_or(false)),
                        i64::from(i.get("is_discountable").and_then(|v| v.as_bool()).unwrap_or(true)),
                        i64::from(i.get("is_open_price").and_then(|v| v.as_bool()).unwrap_or(false)),
                        i64::from(i.get("is_available").and_then(|v| v.as_bool()).unwrap_or(true)),
                        i.get("auto_turn_on_at").and_then(|v| v.as_str()),
                        i.get("direct_inventory_item_id").and_then(|v| v.as_str()),
                        i.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1),
                        i64::from(i.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        i.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
            // Preserve unsynced local availability toggles so an arriving cloud pull cannot clobber them.
            tx.execute(
                r#"
                UPDATE menu_items
                SET is_available = (
                    SELECT q.is_available FROM pending_availability_updates q
                    WHERE q.target_type = 'ITEM' AND q.target_id = menu_items.id
                ),
                auto_turn_on_at = (
                    SELECT q.auto_turn_on_at FROM pending_availability_updates q
                    WHERE q.target_type = 'ITEM' AND q.target_id = menu_items.id
                )
                WHERE id IN (SELECT target_id FROM pending_availability_updates WHERE target_type = 'ITEM')
                "#,
                [],
            )?;
        }

        if let Some(vars) = bundle.get("menu_item_variations").and_then(|v| v.as_array()) {
            for v in vars {
                let id = v.get("id").and_then(|x| x.as_str()).unwrap_or("");
                let name = v.get("name").and_then(|x| x.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                let packing_minor = v.get("packing_charge_minor").and_then(|x| x.as_i64());
                tx.execute(
                    r#"
                    INSERT INTO menu_item_variations
                      (id, menu_item_id, name, short_code, barcode, mrp_minor, price_minor,
                       packing_charge_minor, gst_rate_bps, kitchen_station, is_default,
                       is_available, auto_turn_on_at, is_active, display_order, version)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
                    "#,
                    params![
                        id,
                        v.get("menu_item_id").and_then(|x| x.as_str()).unwrap_or(""),
                        name,
                        v.get("short_code").and_then(|x| x.as_str()),
                        v.get("barcode").and_then(|x| x.as_str()).filter(|s| !s.trim().is_empty()),
                        v.get("mrp_minor").and_then(|x| x.as_i64()),
                        v.get("price_minor").and_then(|x| x.as_i64()).unwrap_or(0),
                        packing_minor,
                        v.get("gst_rate_bps").and_then(|x| x.as_i64()),
                        v.get("kitchen_station").and_then(|x| x.as_str()),
                        i64::from(v.get("is_default").and_then(|x| x.as_bool()).unwrap_or(false)),
                        i64::from(v.get("is_available").and_then(|x| x.as_bool()).unwrap_or(true)),
                        v.get("auto_turn_on_at").and_then(|x| x.as_str()),
                        i64::from(v.get("is_active").and_then(|x| x.as_bool()).unwrap_or(true)),
                        v.get("display_order").and_then(|x| x.as_i64()).unwrap_or(1),
                        v.get("version").and_then(|x| x.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
            tx.execute(
                r#"
                UPDATE menu_item_variations
                SET is_available = (
                    SELECT q.is_available FROM pending_availability_updates q
                    WHERE q.target_type = 'VARIATION' AND q.target_id = menu_item_variations.id
                ),
                auto_turn_on_at = (
                    SELECT q.auto_turn_on_at FROM pending_availability_updates q
                    WHERE q.target_type = 'VARIATION' AND q.target_id = menu_item_variations.id
                )
                WHERE id IN (SELECT target_id FROM pending_availability_updates WHERE target_type = 'VARIATION')
                "#,
                [],
            )?;
        }

        if let Some(ags) = bundle.get("addon_groups").and_then(|v| v.as_array()) {
            for g in ags {
                let id = g.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = g.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                tx.execute(
                    r#"
                    INSERT INTO addon_groups
                      (id, name, is_required, max_choices, allow_repeat, is_active, version)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                    "#,
                    params![
                        id,
                        name,
                        i64::from(g.get("is_required").and_then(|v| v.as_bool()).unwrap_or(false)),
                        g.get("max_choices").and_then(|v| v.as_i64()),
                        i64::from(g.get("allow_repeat").and_then(|v| v.as_bool()).unwrap_or(false)),
                        i64::from(g.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        g.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }

        if let Some(aos) = bundle.get("addon_options").and_then(|v| v.as_array()) {
            for a in aos {
                let id = a.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                tx.execute(
                    r#"
                    INSERT INTO addon_options
                      (id, addon_group_id, name, dietary_type, price_minor, is_default, is_available, auto_turn_on_at, is_active, display_order, version)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                    "#,
                    params![
                        id,
                        a.get("addon_group_id").and_then(|v| v.as_str()).unwrap_or(""),
                        name,
                        a.get("dietary_type").and_then(|v| v.as_str()).unwrap_or("VEG"),
                        a.get("price_minor").and_then(|v| v.as_i64()).unwrap_or(0),
                        i64::from(a.get("is_default").and_then(|v| v.as_bool()).unwrap_or(false)),
                        i64::from(a.get("is_available").and_then(|v| v.as_bool()).unwrap_or(true)),
                        a.get("auto_turn_on_at").and_then(|v| v.as_str()),
                        i64::from(a.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        a.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1),
                        a.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
            tx.execute(
                r#"
                UPDATE addon_options
                SET is_available = (
                    SELECT q.is_available FROM pending_availability_updates q
                    WHERE q.target_type = 'ADDON_OPTION' AND q.target_id = addon_options.id
                ),
                auto_turn_on_at = (
                    SELECT q.auto_turn_on_at FROM pending_availability_updates q
                    WHERE q.target_type = 'ADDON_OPTION' AND q.target_id = addon_options.id
                )
                WHERE id IN (SELECT target_id FROM pending_availability_updates WHERE target_type = 'ADDON_OPTION')
                "#,
                [],
            )?;
        }

        if let Some(links) = bundle.get("menu_item_addon_groups").and_then(|v| v.as_array()) {
            for l in links {
                let id = l.get("id").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO menu_item_addon_groups (id, menu_item_id, menu_item_variation_id, addon_group_id, display_order) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        id,
                        l.get("menu_item_id").and_then(|v| v.as_str()).unwrap_or(""),
                        l.get("menu_item_variation_id").and_then(|v| v.as_str()),
                        l.get("addon_group_id").and_then(|v| v.as_str()).unwrap_or(""),
                        l.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }

        if let Some(overrides) = bundle.get("price_overrides").and_then(|v| v.as_array()) {
            for o in overrides {
                let id = o.get("id").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO menu_item_price_overrides (id, outlet_id, menu_item_id, menu_item_variation_id, section_id, channel_code, price_minor) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        id,
                        o.get("outlet_id").and_then(|v| v.as_str()).unwrap_or(""),
                        o.get("menu_item_id").and_then(|v| v.as_str()).unwrap_or(""),
                        o.get("menu_item_variation_id").and_then(|v| v.as_str()),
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

    pub fn save_tables_bundle(&self, bundle: &Value) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        tx.execute_batch("PRAGMA defer_foreign_keys = ON;")?;

        if bundle.get("tables").and_then(|v| v.as_array()).is_some() {
            tx.execute("DELETE FROM dining_tables", [])?;
        }
        if bundle.get("sections").and_then(|v| v.as_array()).is_some() {
            tx.execute("DELETE FROM floor_sections", [])?;
        }

        if let Some(sections) = bundle.get("sections").and_then(|v| v.as_array()) {
            for s in sections {
                let id = s.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = s.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO floor_sections (id, outlet_id, name, display_order, is_active, version) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        id,
                        s.get("outlet_id").and_then(|v| v.as_str()).unwrap_or(""),
                        name,
                        s.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1),
                        i64::from(s.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        s.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }

        if let Some(tables) = bundle.get("tables").and_then(|v| v.as_array()) {
            for t in tables {
                let id = t.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let code = t.get("table_code").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || code.is_empty() {
                    continue;
                }
                let section_id = t
                    .get("section_id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty());
                let seat_capacity = t.get("seat_capacity").and_then(|v| v.as_i64());
                tx.execute(
                    "INSERT INTO dining_tables (id, outlet_id, section_id, table_code, seat_capacity, display_order, is_active, version) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        id,
                        t.get("outlet_id").and_then(|v| v.as_str()).unwrap_or(""),
                        section_id,
                        code,
                        seat_capacity,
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

    /// Restores any locally unavailable items, variations, or add-on options whose `auto_turn_on_at`
    /// timestamp has elapsed (offset-safe RFC3339 comparison via `chrono`).
    pub fn auto_restore_expired_unavailable(&self, now_ts: i64) -> usize {
        let conn = self.conn();
        let mut restored = 0usize;
        for (target_type, table) in [
            ("ITEM", "menu_items"),
            ("VARIATION", "menu_item_variations"),
            ("ADDON_OPTION", "addon_options"),
        ] {
            let expired_ids: Vec<String> = conn
                .prepare(&format!(
                    "SELECT id, auto_turn_on_at FROM {table} WHERE is_available = 0 AND auto_turn_on_at IS NOT NULL"
                ))
                .ok()
                .and_then(|mut s| {
                    s.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                        .ok()
                        .map(|rows| {
                            rows.filter_map(|x| x.ok())
                                .filter(|(_, ts_str)| {
                                    chrono::DateTime::parse_from_rfc3339(ts_str)
                                        .map(|dt| dt.timestamp() <= now_ts)
                                        .unwrap_or(false)
                                })
                                .map(|(id, _)| id)
                                .collect()
                        })
                })
                .unwrap_or_default();

            for id in expired_ids {
                if conn
                    .execute(
                        &format!("UPDATE {table} SET is_available = 1, auto_turn_on_at = NULL WHERE id = ?1"),
                        params![id],
                    )
                    .is_ok()
                {
                    let _ = conn.execute(
                        "DELETE FROM pending_availability_updates WHERE target_type = ?1 AND target_id = ?2 AND is_available = 0",
                        params![target_type, id],
                    );
                    restored += 1;
                }
            }
        }
        restored
    }

    pub fn load_menu_payload(&self) -> Value {
        let _ = self.auto_restore_expired_unavailable(chrono::Utc::now().timestamp());
        let conn = self.conn();

        let categories: Vec<Value> = conn
            .prepare("SELECT id, name, description, image_url, default_kitchen_station, default_gst_rate_bps, availability_schedule, display_order, is_active, version FROM menu_categories WHERE is_active = 1 ORDER BY display_order ASC, name ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    let sched: Option<String> = r.get(6)?;
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "name": r.get::<_, String>(1)?,
                        "description": r.get::<_, String>(2)?,
                        "image_url": r.get::<_, Option<String>>(3)?,
                        "default_kitchen_station": r.get::<_, Option<String>>(4)?,
                        "default_gst_rate_bps": r.get::<_, Option<i64>>(5)?,
                        "availability_schedule": sched.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()),
                        "display_order": r.get::<_, i64>(7)?,
                        "is_active": r.get::<_, i64>(8)? != 0,
                        "version": r.get::<_, i64>(9)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let addon_groups: Vec<Value> = conn
            .prepare("SELECT id, name, is_required, max_choices, allow_repeat, is_active, version FROM addon_groups WHERE is_active = 1 ORDER BY name ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "name": r.get::<_, String>(1)?,
                        "is_required": r.get::<_, i64>(2)? != 0,
                        "max_choices": r.get::<_, Option<i64>>(3)?,
                        "allow_repeat": r.get::<_, i64>(4)? != 0,
                        "is_active": r.get::<_, i64>(5)? != 0,
                        "version": r.get::<_, i64>(6)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let addon_options: Vec<Value> = conn
            .prepare("SELECT id, addon_group_id, name, dietary_type, price_minor, is_default, is_available, auto_turn_on_at, is_active, display_order, version FROM addon_options WHERE is_active = 1 ORDER BY display_order ASC, name ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "addon_group_id": r.get::<_, String>(1)?,
                        "name": r.get::<_, String>(2)?,
                        "dietary_type": r.get::<_, String>(3)?,
                        "price_minor": r.get::<_, i64>(4)?,
                        "is_default": r.get::<_, i64>(5)? != 0,
                        "is_available": r.get::<_, i64>(6)? != 0,
                        "auto_turn_on_at": r.get::<_, Option<String>>(7)?,
                        "is_active": r.get::<_, i64>(8)? != 0,
                        "display_order": r.get::<_, i64>(9)?,
                        "version": r.get::<_, i64>(10)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let menu_item_addon_groups: Vec<Value> = conn
            .prepare("SELECT id, menu_item_id, menu_item_variation_id, addon_group_id, display_order FROM menu_item_addon_groups ORDER BY display_order ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "menu_item_id": r.get::<_, String>(1)?,
                        "menu_item_variation_id": r.get::<_, Option<String>>(2)?,
                        "addon_group_id": r.get::<_, String>(3)?,
                        "display_order": r.get::<_, i64>(4)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let items: Vec<Value> = conn
            .prepare(
                r#"
                SELECT id, category_id, category_name, name, short_code, kot_print_name, barcode, mrp_minor,
                       description, image_url, item_kind, dietary_type, tags, order_types, prep_time_minutes,
                       allow_decimals, unit_label, base_price_minor, packing_charge_minor,
                       packing_charge_mode, gst_rate_bps, is_tax_inclusive, hsn_sac_code,
                       kitchen_station, availability_schedule, has_variations, is_favorite,
                       is_discountable, is_open_price, is_available, auto_turn_on_at, direct_inventory_item_id, display_order,
                       is_active, version
                FROM menu_items
                WHERE is_active = 1
                ORDER BY display_order ASC, category_name ASC, name ASC
                "#,
            )
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    let tags_raw: String = r.get(12)?;
                    let ot_raw: String = r.get(13)?;
                    let tax_inc: Option<i64> = r.get(21)?;
                    let sched: Option<String> = r.get(24)?;
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "category_id": r.get::<_, String>(1)?,
                        "category_name": r.get::<_, String>(2)?,
                        "name": r.get::<_, String>(3)?,
                        "short_code": r.get::<_, Option<String>>(4)?,
                        "kot_print_name": r.get::<_, Option<String>>(5)?,
                        "barcode": r.get::<_, Option<String>>(6)?,
                        "mrp_minor": r.get::<_, Option<i64>>(7)?,
                        "description": r.get::<_, String>(8)?,
                        "image_url": r.get::<_, Option<String>>(9)?,
                        "item_kind": r.get::<_, String>(10)?,
                        "dietary_type": r.get::<_, String>(11)?,
                        "tags": serde_json::from_str::<Value>(&tags_raw).unwrap_or_else(|_| json!([])),
                        "order_types": serde_json::from_str::<Value>(&ot_raw).unwrap_or_else(|_| json!(["DINE_IN", "TAKEAWAY", "DELIVERY"])),
                        "prep_time_minutes": r.get::<_, Option<i64>>(14)?,
                        "allow_decimals": r.get::<_, i64>(15)? != 0,
                        "unit_label": r.get::<_, String>(16)?,
                        "base_price_minor": r.get::<_, i64>(17)?,
                        "packing_charge_minor": r.get::<_, i64>(18)?,
                        "packing_charge_mode": r.get::<_, String>(19)?,
                        "gst_rate_bps": r.get::<_, i64>(20)?,
                        "is_tax_inclusive": tax_inc.map(|v| v != 0),
                        "hsn_sac_code": r.get::<_, Option<String>>(22)?,
                        "kitchen_station": r.get::<_, String>(23)?,
                        "availability_schedule": sched.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()),
                        "has_variations": r.get::<_, i64>(25)? != 0,
                        "is_favorite": r.get::<_, i64>(26)? != 0,
                        "is_discountable": r.get::<_, i64>(27)? != 0,
                        "is_open_price": r.get::<_, i64>(28)? != 0,
                        "is_available": r.get::<_, i64>(29)? != 0,
                        "auto_turn_on_at": r.get::<_, Option<String>>(30)?,
                        "direct_inventory_item_id": r.get::<_, Option<String>>(31)?,
                        "display_order": r.get::<_, i64>(32)?,
                        "is_active": r.get::<_, i64>(33)? != 0,
                        "version": r.get::<_, i64>(34)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let menu_item_variations: Vec<Value> = conn
            .prepare("SELECT id, menu_item_id, name, short_code, barcode, mrp_minor, price_minor, packing_charge_minor, gst_rate_bps, kitchen_station, is_default, is_available, auto_turn_on_at, is_active, display_order, version FROM menu_item_variations WHERE is_active = 1 ORDER BY display_order ASC, name ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "menu_item_id": r.get::<_, String>(1)?,
                        "name": r.get::<_, String>(2)?,
                        "short_code": r.get::<_, Option<String>>(3)?,
                        "barcode": r.get::<_, Option<String>>(4)?,
                        "mrp_minor": r.get::<_, Option<i64>>(5)?,
                        "price_minor": r.get::<_, i64>(6)?,
                        "packing_charge_minor": r.get::<_, Option<i64>>(7)?,
                        "gst_rate_bps": r.get::<_, Option<i64>>(8)?,
                        "kitchen_station": r.get::<_, Option<String>>(9)?,
                        "is_default": r.get::<_, i64>(10)? != 0,
                        "is_available": r.get::<_, i64>(11)? != 0,
                        "auto_turn_on_at": r.get::<_, Option<String>>(12)?,
                        "is_active": r.get::<_, i64>(13)? != 0,
                        "display_order": r.get::<_, i64>(14)?,
                        "version": r.get::<_, i64>(15)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let price_overrides: Vec<Value> = conn
            .prepare("SELECT id, outlet_id, menu_item_id, menu_item_variation_id, section_id, channel_code, price_minor FROM menu_item_price_overrides")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "outlet_id": r.get::<_, String>(1)?,
                        "menu_item_id": r.get::<_, String>(2)?,
                        "menu_item_variation_id": r.get::<_, Option<String>>(3)?,
                        "section_id": r.get::<_, Option<String>>(4)?,
                        "channel_code": r.get::<_, Option<String>>(5)?,
                        "price_minor": r.get::<_, i64>(6)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        json!({
            "categories": categories,
            "addon_groups": addon_groups,
            "addon_options": addon_options,
            "menu_item_addon_groups": menu_item_addon_groups,
            "items": items,
            "menu_item_variations": menu_item_variations,
            "price_overrides": price_overrides,
        })
    }

    pub fn load_floorplan_payload(&self) -> Value {
        let conn = self.conn();
        let sections: Vec<Value> = conn
            .prepare("SELECT id, outlet_id, name, display_order, is_active, version FROM floor_sections WHERE is_active = 1 ORDER BY display_order ASC, name ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "outlet_id": r.get::<_, String>(1)?,
                        "name": r.get::<_, String>(2)?,
                        "display_order": r.get::<_, i64>(3)?,
                        "is_active": r.get::<_, i64>(4)? != 0,
                        "version": r.get::<_, i64>(5)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let tables: Vec<Value> = conn
            .prepare("SELECT id, outlet_id, section_id, table_code, seat_capacity, display_order, is_active, version FROM dining_tables WHERE is_active = 1 ORDER BY display_order ASC, table_code ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "outlet_id": r.get::<_, String>(1)?,
                        "section_id": r.get::<_, Option<String>>(2)?,
                        "table_code": r.get::<_, String>(3)?,
                        "seat_capacity": r.get::<_, Option<i64>>(4)?,
                        "display_order": r.get::<_, i64>(5)?,
                        "is_active": r.get::<_, i64>(6)? != 0,
                        "version": r.get::<_, i64>(7)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        json!({
            "sections": sections,
            "tables": tables,
        })
    }

    pub fn set_target_availability(
        &self,
        target_type: &str,
        target_id: &str,
        is_available: bool,
        auto_turn_on_at: Option<&str>,
    ) -> Result<bool> {
        let conn = self.conn();
        let next_auto = if is_available { None } else { auto_turn_on_at };
        let sql = match target_type {
            "VARIATION" => "UPDATE menu_item_variations SET is_available = ?2, auto_turn_on_at = ?3 WHERE id = ?1",
            "ADDON_OPTION" => "UPDATE addon_options SET is_available = ?2, auto_turn_on_at = ?3 WHERE id = ?1",
            _ => "UPDATE menu_items SET is_available = ?2, auto_turn_on_at = ?3 WHERE id = ?1",
        };
        let affected = conn.execute(sql, params![target_id, i64::from(is_available), next_auto])?;
        Ok(affected > 0)
    }

    pub fn queue_pending_availability(
        &self,
        target_type: &str,
        target_id: &str,
        is_available: bool,
        auto_turn_on_at: Option<&str>,
        updated_at: i64,
    ) -> Result<()> {
        let conn = self.conn();
        let next_auto = if is_available { None } else { auto_turn_on_at };
        conn.execute(
            r#"
            INSERT INTO pending_availability_updates (target_type, target_id, is_available, auto_turn_on_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5)
            ON CONFLICT(target_type, target_id) DO UPDATE SET
              is_available = excluded.is_available,
              auto_turn_on_at = excluded.auto_turn_on_at,
              updated_at = excluded.updated_at
            "#,
            params![target_type, target_id, i64::from(is_available), next_auto, updated_at],
        )?;
        Ok(())
    }

    pub fn list_pending_availability(&self) -> Vec<(String, String, bool, Option<String>)> {
        let conn = self.conn();
        conn.prepare(
            "SELECT target_type, target_id, is_available, auto_turn_on_at FROM pending_availability_updates ORDER BY updated_at ASC",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)? != 0,
                    r.get::<_, Option<String>>(3)?,
                ))
            })
            .ok()
            .map(|rows| rows.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default()
    }

    pub fn clear_pending_availability(&self, target_type: &str, target_id: &str) -> Result<()> {
        let conn = self.conn();
        conn.execute(
            "DELETE FROM pending_availability_updates WHERE target_type = ?1 AND target_id = ?2",
            params![target_type, target_id],
        )?;
        Ok(())
    }

    pub fn record_pending_availability_error(
        &self,
        target_type: &str,
        target_id: &str,
        err: &str,
    ) {
        let conn = self.conn();
        let _ = conn.execute(
            "UPDATE pending_availability_updates SET attempts = attempts + 1, last_error = ?3 WHERE target_type = ?1 AND target_id = ?2",
            params![target_type, target_id, err],
        );
    }

    pub fn active_menu_item_count(&self) -> i64 {
        let conn = self.conn();
        conn.query_row("SELECT COUNT(*) FROM menu_items WHERE is_active = 1", [], |r| r.get(0))
            .unwrap_or(0)
    }
}
