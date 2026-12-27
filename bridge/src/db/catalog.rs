use anyhow::Result;
use rusqlite::params;
use serde_json::{json, Value};

use super::LocalDb;

impl LocalDb {
    pub fn save_catalog_bundle(&self, bundle: &Value) -> Result<()> {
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
                    r#"
                    INSERT INTO menu_categories
                      (id, parent_id, name, description, image_url, schedule_json, display_order, is_active, version)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                    "#,
                    params![
                        id,
                        c.get("parent_id").and_then(|v| v.as_str()),
                        name,
                        c.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                        c.get("image_url").and_then(|v| v.as_str()),
                        c.get("schedule_json").filter(|v| !v.is_null()).map(|v| v.to_string()),
                        c.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1),
                        i64::from(c.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        c.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }

        if let Some(vgs) = bundle.get("variation_groups").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM variation_groups", [])?;
            for g in vgs {
                let id = g.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = g.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO variation_groups (id, name, display_order, is_active, version) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        id,
                        name,
                        g.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1),
                        i64::from(g.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        g.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }

        if let Some(opts) = bundle.get("variation_group_options").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM variation_group_options", [])?;
            for o in opts {
                let id = o.get("id").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO variation_group_options (id, group_id, name, display_order) VALUES (?1, ?2, ?3, ?4)",
                    params![
                        id,
                        o.get("group_id").and_then(|v| v.as_str()).unwrap_or(""),
                        o.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                        o.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }

        if let Some(ags) = bundle.get("addon_groups").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM addon_groups", [])?;
            for g in ags {
                let id = g.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = g.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                tx.execute(
                    r#"
                    INSERT INTO addon_groups
                      (id, name, min_select, max_select, allow_multiple_per_option, max_qty_per_option, display_order, is_active, version)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                    "#,
                    params![
                        id,
                        name,
                        g.get("min_select").and_then(|v| v.as_i64()).unwrap_or(0),
                        g.get("max_select").and_then(|v| v.as_i64()).unwrap_or(0),
                        i64::from(g.get("allow_multiple_per_option").and_then(|v| v.as_bool()).unwrap_or(false)),
                        g.get("max_qty_per_option").and_then(|v| v.as_i64()).unwrap_or(1),
                        g.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1),
                        i64::from(g.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        g.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }

        if let Some(ais) = bundle.get("addon_items").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM addon_items", [])?;
            for a in ais {
                let id = a.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                tx.execute(
                    r#"
                    INSERT INTO addon_items
                      (id, group_id, name, dietary_type, price_minor, is_default, is_available, auto_turn_on_at, is_active, display_order, version)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                    "#,
                    params![
                        id,
                        a.get("group_id").and_then(|v| v.as_str()).unwrap_or(""),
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
                UPDATE addon_items
                SET is_available = (
                    SELECT q.is_available FROM pending_86_queue q
                    WHERE q.target_type = 'ADDON_ITEM' AND q.target_id = addon_items.id
                ),
                auto_turn_on_at = (
                    SELECT q.auto_turn_on_at FROM pending_86_queue q
                    WHERE q.target_type = 'ADDON_ITEM' AND q.target_id = addon_items.id
                )
                WHERE id IN (SELECT target_id FROM pending_86_queue WHERE target_type = 'ADDON_ITEM')
                "#,
                [],
            )?;
        }

        if let Some(items) = bundle.get("items").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM menu_items", [])?;
            for i in items {
                let id = i.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = i.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                let tax_inc = i
                    .get("tax_inclusive_override")
                    .and_then(|v| v.as_bool())
                    .map(i64::from);
                tx.execute(
                    r#"
                    INSERT INTO menu_items
                      (id, category_id, category_name, name, short_code, description, image_url,
                       item_type, item_kind, dietary_type, tags_json, order_types_json, prep_time_min,
                       allow_decimals, unit_label, base_price_minor, container_charge_minor,
                       container_charge_mode, tax_group_id, tax_inclusive_override, hsn_sac_code,
                       kitchen_station, schedule_json, external_code, has_variations, is_favorite,
                       is_discountable, is_open_price, is_available, auto_turn_on_at, display_order,
                       is_active, version)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33)
                    "#,
                    params![
                        id,
                        i.get("category_id").and_then(|v| v.as_str()).unwrap_or(""),
                        i.get("category_name").and_then(|v| v.as_str()).unwrap_or(""),
                        name,
                        i.get("short_code").and_then(|v| v.as_str()),
                        i.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                        i.get("image_url").and_then(|v| v.as_str()),
                        i.get("item_type").and_then(|v| v.as_str()).unwrap_or("SINGLE"),
                        i.get("item_kind").and_then(|v| v.as_str()).unwrap_or("PREPARED"),
                        i.get("dietary_type").and_then(|v| v.as_str()).unwrap_or("VEG"),
                        i.get("tags").map(|v| v.to_string()).unwrap_or_else(|| "[]".into()),
                        i.get("order_types")
                            .map(|v| v.to_string())
                            .unwrap_or_else(|| r#"["DINE_IN","TAKEAWAY","DELIVERY"]"#.into()),
                        i.get("prep_time_min").and_then(|v| v.as_i64()),
                        i64::from(i.get("allow_decimals").and_then(|v| v.as_bool()).unwrap_or(false)),
                        i.get("unit_label").and_then(|v| v.as_str()).unwrap_or("pcs"),
                        i.get("base_price_minor").and_then(|v| v.as_i64()).unwrap_or(0),
                        i.get("container_charge_minor").and_then(|v| v.as_i64()).unwrap_or(0),
                        i.get("container_charge_mode").and_then(|v| v.as_str()).unwrap_or("PER_ITEM"),
                        i.get("tax_group_id").and_then(|v| v.as_str()),
                        tax_inc,
                        i.get("hsn_sac_code").and_then(|v| v.as_str()),
                        i.get("kitchen_station").and_then(|v| v.as_str()).unwrap_or("KITCHEN"),
                        i.get("schedule_json").filter(|v| !v.is_null()).map(|v| v.to_string()),
                        i.get("external_code").and_then(|v| v.as_str()),
                        i64::from(i.get("has_variations").and_then(|v| v.as_bool()).unwrap_or(false)),
                        i64::from(i.get("is_favorite").and_then(|v| v.as_bool()).unwrap_or(false)),
                        i64::from(i.get("is_discountable").and_then(|v| v.as_bool()).unwrap_or(true)),
                        i64::from(i.get("is_open_price").and_then(|v| v.as_bool()).unwrap_or(false)),
                        i64::from(i.get("is_available").and_then(|v| v.as_bool()).unwrap_or(true)),
                        i.get("auto_turn_on_at").and_then(|v| v.as_str()),
                        i.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1),
                        i64::from(i.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        i.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
            // Preserve unsynced local 86 toggles so an arriving cloud pull cannot clobber them.
            tx.execute(
                r#"
                UPDATE menu_items
                SET is_available = (
                    SELECT q.is_available FROM pending_86_queue q
                    WHERE q.target_type = 'ITEM' AND q.target_id = menu_items.id
                ),
                auto_turn_on_at = (
                    SELECT q.auto_turn_on_at FROM pending_86_queue q
                    WHERE q.target_type = 'ITEM' AND q.target_id = menu_items.id
                )
                WHERE id IN (SELECT target_id FROM pending_86_queue WHERE target_type = 'ITEM')
                "#,
                [],
            )?;
        }

        if let Some(vars) = bundle.get("item_variations").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM item_variations", [])?;
            for v in vars {
                let id = v.get("id").and_then(|x| x.as_str()).unwrap_or("");
                let name = v.get("name").and_then(|x| x.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                tx.execute(
                    r#"
                    INSERT INTO item_variations
                      (id, item_id, variation_group_id, name, short_code, sku, price_minor,
                       container_charge_minor, tax_group_id, kitchen_station, is_default,
                       is_available, auto_turn_on_at, is_active, display_order, version)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
                    "#,
                    params![
                        id,
                        v.get("item_id").and_then(|x| x.as_str()).unwrap_or(""),
                        v.get("variation_group_id").and_then(|x| x.as_str()),
                        name,
                        v.get("short_code").and_then(|x| x.as_str()),
                        v.get("sku").and_then(|x| x.as_str()),
                        v.get("price_minor").and_then(|x| x.as_i64()).unwrap_or(0),
                        v.get("container_charge_minor").and_then(|x| x.as_i64()).unwrap_or(0),
                        v.get("tax_group_id").and_then(|x| x.as_str()),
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
                UPDATE item_variations
                SET is_available = (
                    SELECT q.is_available FROM pending_86_queue q
                    WHERE q.target_type = 'VARIATION' AND q.target_id = item_variations.id
                ),
                auto_turn_on_at = (
                    SELECT q.auto_turn_on_at FROM pending_86_queue q
                    WHERE q.target_type = 'VARIATION' AND q.target_id = item_variations.id
                )
                WHERE id IN (SELECT target_id FROM pending_86_queue WHERE target_type = 'VARIATION')
                "#,
                [],
            )?;
        }

        if let Some(links) = bundle.get("item_addon_groups").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM item_addon_groups", [])?;
            for l in links {
                let item_id = l.get("item_id").and_then(|v| v.as_str()).unwrap_or("");
                let gid = l.get("addon_group_id").and_then(|v| v.as_str()).unwrap_or("");
                if item_id.is_empty() || gid.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT OR REPLACE INTO item_addon_groups (item_id, addon_group_id, display_order) VALUES (?1, ?2, ?3)",
                    params![item_id, gid, l.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1)],
                )?;
            }
        }

        if let Some(links) = bundle.get("item_variation_addon_groups").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM item_variation_addon_groups", [])?;
            for l in links {
                let vid = l.get("variation_id").and_then(|v| v.as_str()).unwrap_or("");
                let gid = l.get("addon_group_id").and_then(|v| v.as_str()).unwrap_or("");
                if vid.is_empty() || gid.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT OR REPLACE INTO item_variation_addon_groups (variation_id, addon_group_id, display_order) VALUES (?1, ?2, ?3)",
                    params![vid, gid, l.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1)],
                )?;
            }
        }

        if let Some(cgs) = bundle.get("combo_groups").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM combo_groups", [])?;
            for cg in cgs {
                let id = cg.get("id").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO combo_groups (id, combo_item_id, name, min_select, max_select, display_order) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        id,
                        cg.get("combo_item_id").and_then(|v| v.as_str()).unwrap_or(""),
                        cg.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                        cg.get("min_select").and_then(|v| v.as_i64()).unwrap_or(1),
                        cg.get("max_select").and_then(|v| v.as_i64()).unwrap_or(1),
                        cg.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }

        if let Some(cgis) = bundle.get("combo_group_items").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM combo_group_items", [])?;
            for ci in cgis {
                let id = ci.get("id").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO combo_group_items (id, combo_group_id, item_id, variation_id, price_delta_minor, is_default, display_order) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        id,
                        ci.get("combo_group_id").and_then(|v| v.as_str()).unwrap_or(""),
                        ci.get("item_id").and_then(|v| v.as_str()).unwrap_or(""),
                        ci.get("variation_id").and_then(|v| v.as_str()),
                        ci.get("price_delta_minor").and_then(|v| v.as_i64()).unwrap_or(0),
                        i64::from(ci.get("is_default").and_then(|v| v.as_bool()).unwrap_or(false)),
                        ci.get("display_order").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
        }

        if let Some(overrides) = bundle.get("price_overrides").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM item_price_overrides", [])?;
            for o in overrides {
                let id = o.get("id").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO item_price_overrides (id, outlet_id, item_id, variation_id, section_id, channel_code, price_minor) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        id,
                        o.get("outlet_id").and_then(|v| v.as_str()).unwrap_or(""),
                        o.get("item_id").and_then(|v| v.as_str()).unwrap_or(""),
                        o.get("variation_id").and_then(|v| v.as_str()),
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

    pub fn load_menu_payload(&self) -> Value {
        let conn = self.conn();

        let categories: Vec<Value> = conn
            .prepare("SELECT id, parent_id, name, description, image_url, schedule_json, display_order, is_active, version FROM menu_categories WHERE is_active = 1 ORDER BY display_order ASC, name ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    let sched: Option<String> = r.get(5)?;
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "parent_id": r.get::<_, Option<String>>(1)?,
                        "name": r.get::<_, String>(2)?,
                        "description": r.get::<_, String>(3)?,
                        "image_url": r.get::<_, Option<String>>(4)?,
                        "schedule_json": sched.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()),
                        "display_order": r.get::<_, i64>(6)?,
                        "is_active": r.get::<_, i64>(7)? != 0,
                        "version": r.get::<_, i64>(8)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let variation_groups: Vec<Value> = conn
            .prepare("SELECT id, name, display_order, is_active, version FROM variation_groups WHERE is_active = 1 ORDER BY display_order ASC, name ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "name": r.get::<_, String>(1)?,
                        "display_order": r.get::<_, i64>(2)?,
                        "is_active": r.get::<_, i64>(3)? != 0,
                        "version": r.get::<_, i64>(4)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let variation_group_options: Vec<Value> = conn
            .prepare("SELECT id, group_id, name, display_order FROM variation_group_options ORDER BY display_order ASC, name ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "group_id": r.get::<_, String>(1)?,
                        "name": r.get::<_, String>(2)?,
                        "display_order": r.get::<_, i64>(3)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let addon_groups: Vec<Value> = conn
            .prepare("SELECT id, name, min_select, max_select, allow_multiple_per_option, max_qty_per_option, display_order, is_active, version FROM addon_groups WHERE is_active = 1 ORDER BY display_order ASC, name ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "name": r.get::<_, String>(1)?,
                        "min_select": r.get::<_, i64>(2)?,
                        "max_select": r.get::<_, i64>(3)?,
                        "allow_multiple_per_option": r.get::<_, i64>(4)? != 0,
                        "max_qty_per_option": r.get::<_, i64>(5)?,
                        "display_order": r.get::<_, i64>(6)?,
                        "is_active": r.get::<_, i64>(7)? != 0,
                        "version": r.get::<_, i64>(8)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let addon_items: Vec<Value> = conn
            .prepare("SELECT id, group_id, name, dietary_type, price_minor, is_default, is_available, auto_turn_on_at, is_active, display_order, version FROM addon_items WHERE is_active = 1 ORDER BY display_order ASC, name ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "group_id": r.get::<_, String>(1)?,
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

        let items: Vec<Value> = conn
            .prepare(
                r#"
                SELECT id, category_id, category_name, name, short_code, description, image_url,
                       item_type, item_kind, dietary_type, tags_json, order_types_json, prep_time_min,
                       allow_decimals, unit_label, base_price_minor, container_charge_minor,
                       container_charge_mode, tax_group_id, tax_inclusive_override, hsn_sac_code,
                       kitchen_station, schedule_json, external_code, has_variations, is_favorite,
                       is_discountable, is_open_price, is_available, auto_turn_on_at, display_order,
                       is_active, version
                FROM menu_items
                WHERE is_active = 1
                ORDER BY display_order ASC, category_name ASC, name ASC
                "#,
            )
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    let tags_raw: String = r.get(10)?;
                    let ot_raw: String = r.get(11)?;
                    let tax_inc: Option<i64> = r.get(19)?;
                    let sched: Option<String> = r.get(22)?;
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "category_id": r.get::<_, String>(1)?,
                        "category_name": r.get::<_, String>(2)?,
                        "name": r.get::<_, String>(3)?,
                        "short_code": r.get::<_, Option<String>>(4)?,
                        "description": r.get::<_, String>(5)?,
                        "image_url": r.get::<_, Option<String>>(6)?,
                        "item_type": r.get::<_, String>(7)?,
                        "item_kind": r.get::<_, String>(8)?,
                        "dietary_type": r.get::<_, String>(9)?,
                        "tags": serde_json::from_str::<Value>(&tags_raw).unwrap_or_else(|_| json!([])),
                        "order_types": serde_json::from_str::<Value>(&ot_raw).unwrap_or_else(|_| json!(["DINE_IN", "TAKEAWAY", "DELIVERY"])),
                        "prep_time_min": r.get::<_, Option<i64>>(12)?,
                        "allow_decimals": r.get::<_, i64>(13)? != 0,
                        "unit_label": r.get::<_, String>(14)?,
                        "base_price_minor": r.get::<_, i64>(15)?,
                        "container_charge_minor": r.get::<_, i64>(16)?,
                        "container_charge_mode": r.get::<_, String>(17)?,
                        "tax_group_id": r.get::<_, Option<String>>(18)?,
                        "tax_inclusive_override": tax_inc.map(|v| v != 0),
                        "hsn_sac_code": r.get::<_, Option<String>>(20)?,
                        "kitchen_station": r.get::<_, String>(21)?,
                        "schedule_json": sched.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()),
                        "external_code": r.get::<_, Option<String>>(23)?,
                        "has_variations": r.get::<_, i64>(24)? != 0,
                        "is_favorite": r.get::<_, i64>(25)? != 0,
                        "is_discountable": r.get::<_, i64>(26)? != 0,
                        "is_open_price": r.get::<_, i64>(27)? != 0,
                        "is_available": r.get::<_, i64>(28)? != 0,
                        "auto_turn_on_at": r.get::<_, Option<String>>(29)?,
                        "display_order": r.get::<_, i64>(30)?,
                        "is_active": r.get::<_, i64>(31)? != 0,
                        "version": r.get::<_, i64>(32)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let item_variations: Vec<Value> = conn
            .prepare("SELECT id, item_id, variation_group_id, name, short_code, sku, price_minor, container_charge_minor, tax_group_id, kitchen_station, is_default, is_available, auto_turn_on_at, is_active, display_order, version FROM item_variations WHERE is_active = 1 ORDER BY display_order ASC, name ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "item_id": r.get::<_, String>(1)?,
                        "variation_group_id": r.get::<_, Option<String>>(2)?,
                        "name": r.get::<_, String>(3)?,
                        "short_code": r.get::<_, Option<String>>(4)?,
                        "sku": r.get::<_, Option<String>>(5)?,
                        "price_minor": r.get::<_, i64>(6)?,
                        "container_charge_minor": r.get::<_, i64>(7)?,
                        "tax_group_id": r.get::<_, Option<String>>(8)?,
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

        let item_addon_groups: Vec<Value> = conn
            .prepare("SELECT item_id, addon_group_id, display_order FROM item_addon_groups ORDER BY display_order ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "item_id": r.get::<_, String>(0)?,
                        "addon_group_id": r.get::<_, String>(1)?,
                        "display_order": r.get::<_, i64>(2)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let item_variation_addon_groups: Vec<Value> = conn
            .prepare("SELECT variation_id, addon_group_id, display_order FROM item_variation_addon_groups ORDER BY display_order ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "variation_id": r.get::<_, String>(0)?,
                        "addon_group_id": r.get::<_, String>(1)?,
                        "display_order": r.get::<_, i64>(2)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let combo_groups: Vec<Value> = conn
            .prepare("SELECT id, combo_item_id, name, min_select, max_select, display_order FROM combo_groups ORDER BY display_order ASC, name ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "combo_item_id": r.get::<_, String>(1)?,
                        "name": r.get::<_, String>(2)?,
                        "min_select": r.get::<_, i64>(3)?,
                        "max_select": r.get::<_, i64>(4)?,
                        "display_order": r.get::<_, i64>(5)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let combo_group_items: Vec<Value> = conn
            .prepare("SELECT id, combo_group_id, item_id, variation_id, price_delta_minor, is_default, display_order FROM combo_group_items ORDER BY display_order ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "combo_group_id": r.get::<_, String>(1)?,
                        "item_id": r.get::<_, String>(2)?,
                        "variation_id": r.get::<_, Option<String>>(3)?,
                        "price_delta_minor": r.get::<_, i64>(4)?,
                        "is_default": r.get::<_, i64>(5)? != 0,
                        "display_order": r.get::<_, i64>(6)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(|x| x.ok()).collect())
            })
            .unwrap_or_default();

        let price_overrides: Vec<Value> = conn
            .prepare("SELECT id, outlet_id, item_id, variation_id, section_id, channel_code, price_minor FROM item_price_overrides")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "outlet_id": r.get::<_, String>(1)?,
                        "item_id": r.get::<_, String>(2)?,
                        "variation_id": r.get::<_, Option<String>>(3)?,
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
            "variation_groups": variation_groups,
            "variation_group_options": variation_group_options,
            "addon_groups": addon_groups,
            "addon_items": addon_items,
            "items": items,
            "item_variations": item_variations,
            "item_addon_groups": item_addon_groups,
            "item_variation_addon_groups": item_variation_addon_groups,
            "combo_groups": combo_groups,
            "combo_group_items": combo_group_items,
            "price_overrides": price_overrides,
        })
    }

    pub fn load_floorplan_payload(&self) -> Value {
        let conn = self.conn();
        let sections: Vec<Value> = conn
            .prepare("SELECT id, outlet_id, name, service_charge_enabled, service_charge_bps, display_order, is_active, version FROM floor_sections WHERE is_active = 1 ORDER BY display_order ASC, name ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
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

        let tables: Vec<Value> = conn
            .prepare("SELECT id, outlet_id, section_id, table_code, capacity, display_order, is_active, version FROM dining_tables WHERE is_active = 1 ORDER BY display_order ASC, table_code ASC")
            .ok()
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok(json!({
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
            "VARIATION" => "UPDATE item_variations SET is_available = ?2, auto_turn_on_at = ?3 WHERE id = ?1",
            "ADDON_ITEM" => "UPDATE addon_items SET is_available = ?2, auto_turn_on_at = ?3 WHERE id = ?1",
            _ => "UPDATE menu_items SET is_available = ?2, auto_turn_on_at = ?3 WHERE id = ?1",
        };
        let affected = conn.execute(sql, params![target_id, i64::from(is_available), next_auto])?;
        Ok(affected > 0)
    }

    pub fn set_item_availability(&self, item_id: &str, is_available: bool) -> Result<bool> {
        self.set_target_availability("ITEM", item_id, is_available, None)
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
            INSERT INTO pending_86_queue (target_type, target_id, is_available, auto_turn_on_at, updated_at)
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
            "SELECT target_type, target_id, is_available, auto_turn_on_at FROM pending_86_queue ORDER BY updated_at ASC",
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
            "DELETE FROM pending_86_queue WHERE target_type = ?1 AND target_id = ?2",
            params![target_type, target_id],
        )?;
        Ok(())
    }

    pub fn active_menu_item_count(&self) -> i64 {
        let conn = self.conn();
        conn.query_row("SELECT COUNT(*) FROM menu_items WHERE is_active = 1", [], |r| r.get(0))
            .unwrap_or(0)
    }
}
