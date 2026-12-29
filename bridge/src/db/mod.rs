mod catalog;
mod identity;
pub(crate) mod inventory;
pub(crate) mod ops;
pub(crate) mod pos;
mod staff;

use anyhow::Result;
use chrono::{FixedOffset, Utc};
use rusqlite::{params, Connection};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use uuid::Uuid;

pub use identity::{BackupInfo, LocalIdentity, LocalLicense, LocalOutlet, SyncLogEntry};
pub use staff::EffectiveStaff;

pub(crate) fn new_uuid() -> String {
    Uuid::now_v7().to_string()
}

pub(crate) fn sha256_hex(raw: &str) -> String {
    let mut h = Sha256::new();
    h.update(raw.as_bytes());
    let bytes = h.finalize();
    let mut out = String::with_capacity(64);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

pub(crate) fn ist_business_date(unix_ts: i64) -> String {
    let ist = FixedOffset::east_opt(5 * 3600 + 1800).expect("valid IST offset");
    chrono::DateTime::from_timestamp(unix_ts, 0)
        .unwrap_or_else(Utc::now)
        .with_timezone(&ist)
        .format("%Y-%m-%d")
        .to_string()
}

pub(crate) fn enqueue_outbox_tx(
    conn: &Connection,
    event_type: &str,
    payload: &Value,
    now_ts: i64,
) -> Result<()> {
    conn.execute(
        "INSERT INTO sync_outbox (event_id, event_type, payload_json, status, attempts, created_at) VALUES (?1, ?2, ?3, 'PENDING', 0, ?4)",
        params![new_uuid(), event_type, payload.to_string(), now_ts],
    )?;
    Ok(())
}

pub struct LocalDb {
    pub path: String,
    conn: Mutex<Connection>,
}

fn sqlite_table_exists(conn: &Connection, table: &str) -> Result<bool> {
    let exists: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        params![table],
        |r| r.get(0),
    )?;
    Ok(exists > 0)
}

fn sqlite_has_column(conn: &Connection, table: &str, column: &str) -> Result<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info(\"{table}\")"))?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(1))?;
    for col in rows {
        if col? == column {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Idempotent upgrade for existing local POS SQLite databases created before
/// flat 1-level categories, template removal, and dish-only inline add-ons.
fn migrate_legacy_menu_schema(conn: &Connection) -> Result<()> {
    let needs_cat_rebuild = sqlite_table_exists(conn, "menu_categories")?
        && sqlite_has_column(conn, "menu_categories", "parent_id")?;
    let needs_var_rebuild = sqlite_table_exists(conn, "menu_item_variations")?
        && (sqlite_has_column(conn, "menu_item_variations", "variation_template_id")?
            || sqlite_has_column(conn, "menu_item_variations", "addon_mode")?);
    let needs_addon_rebuild = sqlite_table_exists(conn, "addon_groups")?
        && (!sqlite_has_column(conn, "addon_groups", "menu_item_id")?
            || !sqlite_has_column(conn, "addon_groups", "menu_item_variation_id")?);
    let needs_item_alter = sqlite_table_exists(conn, "menu_items")?
        && !sqlite_has_column(conn, "menu_items", "has_variation_addons")?;
    let has_legacy_tpl = sqlite_table_exists(conn, "variation_templates")?
        || sqlite_table_exists(conn, "variation_template_options")?;
    let has_legacy_joins = sqlite_table_exists(conn, "menu_item_addon_groups")?
        || sqlite_table_exists(conn, "menu_item_variation_addon_groups")?;

    if !needs_cat_rebuild && !needs_var_rebuild && !needs_addon_rebuild && !needs_item_alter && !has_legacy_tpl && !has_legacy_joins {
        return Ok(());
    }

    conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
    let result = (|| -> Result<()> {
        let tx = conn.unchecked_transaction()?;

        if needs_item_alter {
            tx.execute_batch(
                "ALTER TABLE menu_items ADD COLUMN has_variation_addons INTEGER NOT NULL DEFAULT 0 CHECK (has_variation_addons IN (0, 1));",
            )?;
        }

        if needs_cat_rebuild {
            tx.execute_batch(
                r#"
                CREATE TABLE menu_categories_new (
                  id                    TEXT PRIMARY KEY,
                  name                  TEXT NOT NULL,
                  description           TEXT NOT NULL DEFAULT '',
                  image_url             TEXT,
                  availability_schedule TEXT,
                  display_order         INTEGER NOT NULL DEFAULT 1,
                  is_active             INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
                  version               INTEGER NOT NULL DEFAULT 1
                );
                INSERT INTO menu_categories_new (id, name, description, image_url, availability_schedule, display_order, is_active, version)
                SELECT id, name, description, image_url, availability_schedule, display_order, is_active, version
                FROM menu_categories;
                DROP TABLE menu_categories;
                ALTER TABLE menu_categories_new RENAME TO menu_categories;
                "#,
            )?;
        }

        if needs_var_rebuild {
            tx.execute_batch(
                r#"
                CREATE TABLE menu_item_variations_new (
                  id                     TEXT PRIMARY KEY,
                  menu_item_id           TEXT NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
                  name                   TEXT NOT NULL,
                  short_code             TEXT,
                  price_minor            INTEGER NOT NULL DEFAULT 0 CHECK (price_minor >= 0),
                  packing_charge_minor   INTEGER CHECK (packing_charge_minor IS NULL OR packing_charge_minor >= 0),
                  gst_rate_bps           INTEGER CHECK (gst_rate_bps IS NULL OR gst_rate_bps IN (0, 500, 1200, 1800, 2800)),
                  kitchen_station        TEXT,
                  is_default             INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
                  is_available           INTEGER NOT NULL DEFAULT 1 CHECK (is_available IN (0, 1)),
                  auto_turn_on_at        TEXT,
                  is_active              INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
                  display_order          INTEGER NOT NULL DEFAULT 1,
                  version                INTEGER NOT NULL DEFAULT 1
                );
                INSERT INTO menu_item_variations_new
                  (id, menu_item_id, name, short_code, price_minor, packing_charge_minor,
                   gst_rate_bps, kitchen_station, is_default, is_available,
                   auto_turn_on_at, is_active, display_order, version)
                SELECT
                  id, menu_item_id, name, NULLIF(trim(short_code), ''), price_minor, packing_charge_minor,
                  NULL, kitchen_station, is_default, is_available,
                  auto_turn_on_at, is_active, display_order, version
                FROM menu_item_variations;
                DROP TABLE menu_item_variations;
                ALTER TABLE menu_item_variations_new RENAME TO menu_item_variations;
                "#,
            )?;
        }

        if needs_addon_rebuild {
            if sqlite_has_column(&tx, "addon_groups", "menu_item_id")? {
                // Upgrade from v0004 (has menu_item_id, lacks menu_item_variation_id).
                tx.execute_batch(
                    r#"
                    DROP INDEX IF EXISTS idx_addon_groups_item;
                    ALTER TABLE addon_groups ADD COLUMN menu_item_variation_id TEXT REFERENCES menu_item_variations(id) ON DELETE CASCADE;
                    "#,
                )?;
            } else {
                // Upgrade from v0001 shared library -> force a clean catalog resync.
                tx.execute_batch(
                    r#"
                    DROP TABLE IF EXISTS addon_items;
                    DROP TABLE IF EXISTS addon_groups;
                    "#,
                )?;
                if sqlite_table_exists(&tx, "sync_cursors")? {
                    tx.execute("UPDATE sync_cursors SET catalog_version = 0 WHERE id = 1", [])?;
                }
            }
        }

        tx.execute_batch(
            r#"
            DROP TABLE IF EXISTS menu_item_variation_addon_groups;
            DROP TABLE IF EXISTS menu_item_addon_groups;
            DROP TABLE IF EXISTS variation_template_options;
            DROP TABLE IF EXISTS variation_templates;
            "#,
        )?;
        tx.commit()?;
        Ok(())
    })();
    let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");
    result
}

impl LocalDb {
    pub fn open(db_path: &Path) -> Result<Self> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(db_path)?;
        migrate_legacy_menu_schema(&conn)?;
        if (sqlite_table_exists(&conn, "staff_roles")?
            && !sqlite_has_column(&conn, "staff_roles", "is_owner_role")?)
            || (sqlite_table_exists(&conn, "staff_members")?
                && !sqlite_has_column(&conn, "staff_members", "role_id")?)
        {
            conn.execute_batch(
                "DROP TABLE IF EXISTS staff_approvals;
                 DROP TABLE IF EXISTS staff_sessions;
                 DROP TABLE IF EXISTS staff_members;
                 DROP TABLE IF EXISTS staff_role_permissions;
                 DROP TABLE IF EXISTS staff_roles;",
            )?;
            let _ = conn.execute("UPDATE sync_cursors SET staff_version = 0 WHERE id = 1", []);
        }
        conn.execute_batch(include_str!("schema.sql"))?;
        Ok(Self {
            path: db_path.to_string_lossy().to_string(),
            conn: Mutex::new(conn),
        })
    }

    /// Poison-safe connection guard so a panic in one handler cannot wedge the local bridge.
    pub(crate) fn conn(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn add_sync_log(&self, event_type: &str, status: &str, message: &str, created_at: i64) -> Result<()> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO sync_logs (event_type, status, message, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![event_type, status, message, created_at],
        )?;
        conn.execute(
            "DELETE FROM sync_logs WHERE id NOT IN (SELECT id FROM sync_logs ORDER BY id DESC LIMIT 500)",
            [],
        )?;
        Ok(())
    }

    pub fn list_sync_logs(&self, limit: i64) -> Result<Vec<SyncLogEntry>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, event_type, status, message, created_at FROM sync_logs ORDER BY id DESC LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![limit], |r| {
                Ok(SyncLogEntry {
                    id: r.get(0)?,
                    event_type: r.get(1)?,
                    status: r.get(2)?,
                    message: r.get(3)?,
                    created_at: r.get(4)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn quick_check(&self) -> String {
        let conn = self.conn();
        conn.query_row("PRAGMA quick_check(1);", [], |r| r.get::<_, String>(0))
            .unwrap_or_else(|e| format!("error: {e}"))
    }

    pub fn checkpoint_wal(&self) {
        let conn = self.conn();
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }

    /// Reclaims space from synced outbox snapshots, completed print jobs, and expired staff sessions.
    pub fn prune_stale_records(&self, now_ts: i64) -> (usize, usize, usize) {
        let conn = self.conn();
        let outbox = conn
            .execute(
                "DELETE FROM sync_outbox WHERE status = 'SYNCED' AND synced_at IS NOT NULL AND synced_at < ?1",
                params![now_ts - 30 * 86_400],
            )
            .unwrap_or(0);
        let prints = conn
            .execute(
                "DELETE FROM print_jobs WHERE status = 'PRINTED' AND printed_at IS NOT NULL AND printed_at < ?1",
                params![now_ts - 14 * 86_400],
            )
            .unwrap_or(0);
        let sessions = conn
            .execute(
                "DELETE FROM staff_sessions WHERE expires_at < ?1",
                params![now_ts],
            )
            .unwrap_or(0);
        let _ = conn.execute(
            "DELETE FROM staff_approvals WHERE expires_at < ?1",
            params![now_ts],
        );
        (outbox, prints, sessions)
    }

    /// Reclaims disk space when free pages exceed 25% of a database larger than 1 MB.
    pub fn maybe_vacuum(&self) -> bool {
        let conn = self.conn();
        let page_count: i64 = conn.query_row("PRAGMA page_count;", [], |r| r.get(0)).unwrap_or(0);
        let freelist_count: i64 = conn.query_row("PRAGMA freelist_count;", [], |r| r.get(0)).unwrap_or(0);
        let page_size: i64 = conn.query_row("PRAGMA page_size;", [], |r| r.get(0)).unwrap_or(4096);
        let total_bytes = page_count.saturating_mul(page_size);
        if total_bytes > 1024 * 1024 && freelist_count.saturating_mul(4) >= page_count {
            let _ = conn.execute_batch("VACUUM;");
            return true;
        }
        false
    }

    pub fn create_backup(&self, backup_dir: &Path, keep_count: usize) -> Result<BackupInfo> {
        std::fs::create_dir_all(backup_dir)?;
        let ts = Utc::now();
        let file_name = format!("rasava-backup-{}.sqlite", ts.format("%Y%m%d-%H%M%S"));
        let dest = backup_dir.join(&file_name);
        let escaped = dest.to_string_lossy().replace('\'', "''");
        {
            let conn = self.conn();
            conn.execute_batch(&format!("VACUUM INTO '{escaped}';"))?;
        }
        let size_bytes = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);

        if let Ok(entries) = std::fs::read_dir(backup_dir) {
            let mut files: Vec<_> = entries
                .filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|p| {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("rasava-backup-") && n.ends_with(".sqlite"))
                })
                .collect();
            files.sort();
            while files.len() > keep_count {
                let oldest = files.remove(0);
                let _ = std::fs::remove_file(oldest);
            }
        }

        Ok(BackupInfo {
            file_name,
            size_bytes,
            created_at: ts.timestamp(),
        })
    }

    pub fn latest_backup_info(&self, backup_dir: &Path) -> Option<BackupInfo> {
        let entries = std::fs::read_dir(backup_dir).ok()?;
        let mut files: Vec<_> = entries
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("rasava-backup-") && n.ends_with(".sqlite"))
            })
            .collect();
        files.sort();
        let latest = files.pop()?;
        let meta = std::fs::metadata(&latest).ok()?;
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        Some(BackupInfo {
            file_name: latest.file_name()?.to_string_lossy().to_string(),
            size_bytes: meta.len(),
            created_at: modified,
        })
    }

    pub fn wipe_pairing(&self) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        for table in [
            "device_identity",
            "outlet_snapshot",
            "license_state",
            "sync_cursors",
            "outlet_settings",
            "reference_bundles",
            "staff_approvals",
            "staff_sessions",
            "staff_members",
            "staff_role_permissions",
            "staff_roles",
            "menu_item_price_overrides",
            "menu_item_combo_options",
            "menu_item_combo_groups",
            "addon_items",
            "addon_groups",
            "menu_item_variations",
            "menu_items",
            "menu_categories",
            "pending_availability_updates",
            "dining_tables",
            "floor_sections",
            "sequence_counters",
            "customer_ledger_entries",
            "customers",
            "reservations",
            "waitlist_entries",
            "payments",
            "invoices",
            "kitchen_order_tickets",
            "order_items",
            "orders",
            "pos_audit_logs",
            "sync_outbox",
            "print_jobs",
            "printers",
            "cash_shifts",
            "day_end_reports",
            "lan_clients",
        ] {
            tx.execute(&format!("DELETE FROM {table}"), [])?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn file_size_bytes(&self) -> u64 {
        std::fs::metadata(&self.path).map(|m| m.len()).unwrap_or(0)
    }

    pub fn journal_mode(&self) -> String {
        let conn = self.conn();
        conn.query_row("PRAGMA journal_mode;", [], |r| r.get::<_, String>(0))
            .unwrap_or_else(|_| "unknown".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quick_check_log_pruning_and_backup_retention() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-db-test-{}", Uuid::now_v7()));
        let db_path = tmp_dir.join("local.sqlite");
        let backup_dir = tmp_dir.join("backups");
        let db = LocalDb::open(&db_path).unwrap();

        assert_eq!(db.quick_check(), "ok");

        for i in 0..520 {
            db.add_sync_log("HEARTBEAT", "SUCCESS", &format!("tick {i}"), 1_800_000_000 + i)
                .unwrap();
        }
        assert_eq!(db.list_sync_logs(600).unwrap().len(), 500);

        let b = db.create_backup(&backup_dir, 2).unwrap();
        assert!(b.size_bytes > 0);
        assert!(db.latest_backup_info(&backup_dir).is_some());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn catalog_floorplan_and_availability_round_trip() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-cat-test-{}", Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();

        db.save_tables_bundle(&serde_json::json!({
            "sections": [{ "id": "s1", "outlet_id": "o1", "name": "AC Dining", "service_charge_enabled": true, "service_charge_bps": 500, "display_order": 1, "is_active": true, "version": 1 }],
            "tables": [{ "id": "t1", "outlet_id": "o1", "section_id": "s1", "table_code": "T1", "seat_capacity": 4, "display_order": 1, "is_active": true, "version": 1 }]
        }))
        .unwrap();

        db.save_catalog_bundle(&serde_json::json!({
            "categories": [{ "id": "c1", "name": "Starters", "display_order": 1, "is_active": true, "version": 1 }],
            "items": [{
                "id": "i1", "category_id": "c1", "category_name": "Starters", "name": "Paneer Tikka",
                "short_code": "101", "dietary_type": "VEG", "base_price_minor": 29900,
                "kitchen_station": "TANDOOR", "has_variations": true, "is_available": true,
                "is_active": true, "version": 2
            }],
            "menu_item_variations": [{
                "id": "v1", "menu_item_id": "i1", "name": "Full", "price_minor": 32900,
                "is_default": true, "is_available": true, "is_active": true, "display_order": 1, "version": 1
            }],
            "addon_groups": [{ "id": "ag1", "menu_item_id": "i1", "name": "Toppings", "min_select": 0, "max_select": 2, "allow_multiple_per_option": true, "max_quantity_per_option": 3, "display_order": 1, "is_active": true, "version": 1 }],
            "addon_items": [{ "id": "ai1", "addon_group_id": "ag1", "name": "Extra Cheese", "dietary_type": "VEG", "price_minor": 4000, "is_default": false, "is_available": true, "is_active": true, "display_order": 1, "version": 1 }],
            "price_overrides": [{ "id": "p1", "outlet_id": "o1", "menu_item_id": "i1", "menu_item_variation_id": "v1", "section_id": "s1", "price_minor": 34900 }]
        }))
        .unwrap();

        assert!(db.set_target_availability("ITEM", "i1", false, None).unwrap());
        assert!(db.set_target_availability("ADDON_ITEM", "ai1", false, None).unwrap());
        let menu = db.load_menu_payload();
        assert_eq!(menu["items"][0]["is_available"], false);
        assert_eq!(menu["addon_items"][0]["is_available"], false);
        assert_eq!(menu["menu_item_variations"].as_array().unwrap().len(), 1);
        assert_eq!(menu["price_overrides"].as_array().unwrap().len(), 1);
        assert_eq!(db.load_floorplan_payload()["tables"][0]["table_code"], "T1");

        db.wipe_pairing().unwrap();
        assert_eq!(db.load_menu_payload()["items"].as_array().unwrap().len(), 0);
        assert_eq!(db.load_floorplan_payload()["tables"].as_array().unwrap().len(), 0);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn offline_86_toggle_survives_catalog_sync_until_flushed() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-86-test-{}", Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();

        let bundle = serde_json::json!({
            "categories": [{ "id": "c1", "name": "Starters", "display_order": 1, "is_active": true, "version": 1 }],
            "items": [{
                "id": "i1", "category_id": "c1", "category_name": "Starters", "name": "Dal Makhani",
                "dietary_type": "VEG", "base_price_minor": 24900,
                "kitchen_station": "KITCHEN", "is_available": true, "is_active": true, "version": 1
            }],
            "price_overrides": []
        });

        db.save_catalog_bundle(&bundle).unwrap();
        assert!(db.set_target_availability("ITEM", "i1", false, None).unwrap());
        db.queue_pending_availability("ITEM", "i1", false, None, 1_800_000_000).unwrap();

        db.save_catalog_bundle(&bundle).unwrap();
        assert_eq!(db.load_menu_payload()["items"][0]["is_available"], false);
        assert_eq!(
            db.list_pending_availability(),
            vec![("ITEM".to_string(), "i1".to_string(), false, None)]
        );

        db.clear_pending_availability("ITEM", "i1").unwrap();
        assert!(db.list_pending_availability().is_empty());
        db.save_catalog_bundle(&bundle).unwrap();
        assert_eq!(db.load_menu_payload()["items"][0]["is_available"], true);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn offline_expired_86_timers_auto_restore_on_load() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-auto86-test-{}", Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();

        let past_iso = "2020-01-01T00:00:00Z";
        let future_iso = "2099-01-01T00:00:00Z";
        db.save_catalog_bundle(&serde_json::json!({
            "categories": [{ "id": "c1", "name": "Starters", "display_order": 1, "is_active": true, "version": 1 }],
            "items": [{
                "id": "i1", "category_id": "c1", "category_name": "Starters", "name": "Paneer Tikka",
                "dietary_type": "VEG", "base_price_minor": 20000, "kitchen_station": "TANDOOR",
                "has_variations": true, "is_available": false, "auto_turn_on_at": past_iso, "is_active": true, "version": 1
            }],
            "menu_item_variations": [{
                "id": "v1", "menu_item_id": "i1", "name": "Half", "price_minor": 12000,
                "is_default": true, "is_available": false, "auto_turn_on_at": past_iso, "is_active": true, "display_order": 1, "version": 1
            }],
            "addon_groups": [{ "id": "ag1", "menu_item_id": "i1", "name": "Extras", "min_select": 0, "max_select": 2, "allow_multiple_per_option": false, "max_quantity_per_option": 1, "display_order": 1, "is_active": true, "version": 1 }],
            "addon_items": [
                { "id": "ai_exp", "addon_group_id": "ag1", "name": "Expired Addon", "dietary_type": "VEG", "price_minor": 1000, "is_available": false, "auto_turn_on_at": past_iso, "is_active": true, "display_order": 1, "version": 1 },
                { "id": "ai_fut", "addon_group_id": "ag1", "name": "Future Addon", "dietary_type": "VEG", "price_minor": 1000, "is_available": false, "auto_turn_on_at": future_iso, "is_active": true, "display_order": 2, "version": 1 }
            ],
            "price_overrides": []
        }))
        .unwrap();
        db.queue_pending_availability("ITEM", "i1", false, Some(past_iso), 1_700_000_000).unwrap();

        let menu = db.load_menu_payload();
        assert_eq!(menu["items"][0]["is_available"], true);
        assert!(menu["items"][0]["auto_turn_on_at"].is_null());
        assert_eq!(menu["menu_item_variations"][0]["is_available"], true);
        let addons = menu["addon_items"].as_array().unwrap();
        assert_eq!(addons.iter().find(|a| a["id"] == "ai_exp").unwrap()["is_available"], true);
        assert_eq!(addons.iter().find(|a| a["id"] == "ai_fut").unwrap()["is_available"], false);
        assert!(db.list_pending_availability().is_empty());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn migrates_legacy_sqlite_menu_schema_cleanly() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-mig-test-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("local.sqlite");

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE sync_cursors (id INTEGER PRIMARY KEY CHECK (id = 1), settings_version INTEGER NOT NULL DEFAULT 0, staff_version INTEGER NOT NULL DEFAULT 0, catalog_version INTEGER NOT NULL DEFAULT 5, tables_version INTEGER NOT NULL DEFAULT 0, inventory_version INTEGER NOT NULL DEFAULT 0);
                INSERT INTO sync_cursors VALUES (1, 0, 0, 5, 0, 0);
                CREATE TABLE menu_categories (id TEXT PRIMARY KEY, parent_id TEXT, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', image_url TEXT, availability_schedule TEXT, display_order INTEGER NOT NULL DEFAULT 1, is_active INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1);
                INSERT INTO menu_categories VALUES ('c1', NULL, 'Mains', '', NULL, NULL, 1, 1, 1);
                INSERT INTO menu_categories VALUES ('c2', 'c1', 'Curries', '', NULL, NULL, 2, 1, 1);
                CREATE TABLE variation_templates (id TEXT PRIMARY KEY, name TEXT NOT NULL, display_order INTEGER NOT NULL DEFAULT 1, is_active INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1);
                CREATE TABLE variation_template_options (id TEXT PRIMARY KEY, variation_template_id TEXT NOT NULL, name TEXT NOT NULL, display_order INTEGER NOT NULL DEFAULT 1);
                CREATE TABLE addon_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, min_select INTEGER NOT NULL DEFAULT 0, max_select INTEGER NOT NULL DEFAULT 1, allow_multiple_per_option INTEGER NOT NULL DEFAULT 0, max_quantity_per_option INTEGER NOT NULL DEFAULT 1, display_order INTEGER NOT NULL DEFAULT 1, is_active INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1);
                CREATE TABLE addon_items (id TEXT PRIMARY KEY, addon_group_id TEXT NOT NULL, name TEXT NOT NULL, dietary_type TEXT NOT NULL DEFAULT 'VEG', price_minor INTEGER NOT NULL DEFAULT 0, is_default INTEGER NOT NULL DEFAULT 0, is_available INTEGER NOT NULL DEFAULT 1, auto_turn_on_at TEXT, is_active INTEGER NOT NULL DEFAULT 1, display_order INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1);
                CREATE TABLE menu_items (id TEXT PRIMARY KEY, category_id TEXT NOT NULL, category_name TEXT NOT NULL, name TEXT NOT NULL, short_code TEXT, description TEXT NOT NULL DEFAULT '', image_url TEXT, item_type TEXT NOT NULL DEFAULT 'SINGLE', item_kind TEXT NOT NULL DEFAULT 'PREPARED', dietary_type TEXT NOT NULL DEFAULT 'VEG', tags TEXT NOT NULL DEFAULT '[]', order_types TEXT NOT NULL DEFAULT '["DINE_IN"]', prep_time_minutes INTEGER, allow_decimals INTEGER NOT NULL DEFAULT 0, unit_label TEXT NOT NULL DEFAULT 'pcs', base_price_minor INTEGER NOT NULL DEFAULT 1000, packing_charge_minor INTEGER NOT NULL DEFAULT 0, packing_charge_mode TEXT NOT NULL DEFAULT 'PER_ITEM', tax_group_id TEXT, is_tax_inclusive INTEGER, hsn_sac_code TEXT, kitchen_station TEXT NOT NULL DEFAULT 'KITCHEN', availability_schedule TEXT, external_code TEXT, has_variations INTEGER NOT NULL DEFAULT 1, is_favorite INTEGER NOT NULL DEFAULT 0, is_discountable INTEGER NOT NULL DEFAULT 1, is_open_price INTEGER NOT NULL DEFAULT 0, is_available INTEGER NOT NULL DEFAULT 1, auto_turn_on_at TEXT, display_order INTEGER NOT NULL DEFAULT 1, is_active INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1);
                INSERT INTO menu_items (id, category_id, category_name, name) VALUES ('i1', 'c2', 'Curries', 'Paneer Tikka');
                CREATE TABLE menu_item_variations (id TEXT PRIMARY KEY, menu_item_id TEXT NOT NULL, variation_template_id TEXT, name TEXT NOT NULL, short_code TEXT, sku TEXT, price_minor INTEGER NOT NULL DEFAULT 0, packing_charge_minor INTEGER NOT NULL DEFAULT 0, tax_group_id TEXT, kitchen_station TEXT, is_default INTEGER NOT NULL DEFAULT 0, is_available INTEGER NOT NULL DEFAULT 1, auto_turn_on_at TEXT, is_active INTEGER NOT NULL DEFAULT 1, display_order INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1);
                INSERT INTO menu_item_variations VALUES ('v1', 'i1', 'tpl1', 'Full', 'PTF', NULL, 25000, 0, NULL, NULL, 1, 1, NULL, 1, 1, 1);
                CREATE TABLE menu_item_addon_groups (menu_item_id TEXT NOT NULL, addon_group_id TEXT NOT NULL, display_order INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (menu_item_id, addon_group_id));
                CREATE TABLE menu_item_variation_addon_groups (menu_item_variation_id TEXT NOT NULL, addon_group_id TEXT NOT NULL, display_order INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (menu_item_variation_id, addon_group_id));
                INSERT INTO menu_item_variation_addon_groups VALUES ('v1', 'ag1', 1);
                "#,
            )
            .unwrap();
        }

        let db = LocalDb::open(&db_path).unwrap();
        let conn = db.conn();
        assert!(!sqlite_has_column(&conn, "menu_categories", "parent_id").unwrap());
        assert!(!sqlite_table_exists(&conn, "variation_templates").unwrap());
        assert!(!sqlite_table_exists(&conn, "menu_item_addon_groups").unwrap());
        assert!(sqlite_has_column(&conn, "addon_groups", "menu_item_id").unwrap());
        assert!(sqlite_has_column(&conn, "addon_groups", "menu_item_variation_id").unwrap());
        assert!(sqlite_has_column(&conn, "menu_items", "has_variation_addons").unwrap());
        assert!(!sqlite_has_column(&conn, "menu_item_variations", "addon_mode").unwrap());
        let cat_count: i64 = conn.query_row("SELECT COUNT(*) FROM menu_categories", [], |r| r.get(0)).unwrap();
        assert_eq!(cat_count, 2);
        let cat_ver: i64 = conn.query_row("SELECT catalog_version FROM sync_cursors WHERE id = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(cat_ver, 0);

        drop(conn);
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
