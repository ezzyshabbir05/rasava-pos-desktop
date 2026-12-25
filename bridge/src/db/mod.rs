mod catalog;
mod identity;
mod staff;

use anyhow::Result;
use rusqlite::{params, Connection};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

pub use identity::{BackupInfo, LocalIdentity, LocalLicense, LocalOutlet, SyncLogEntry};

pub struct LocalDb {
    pub path: String,
    conn: Mutex<Connection>,
}

impl LocalDb {
    pub fn open(db_path: &Path) -> Result<Self> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(db_path)?;
        conn.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            PRAGMA foreign_keys = ON;
            PRAGMA busy_timeout = 5000;

            CREATE TABLE IF NOT EXISTS local_device_identity (
              id                   INTEGER PRIMARY KEY CHECK (id = 1),
              device_id            TEXT NOT NULL,
              tenant_id            TEXT NOT NULL,
              outlet_id            TEXT NOT NULL,
              device_code          TEXT NOT NULL,
              device_name          TEXT NOT NULL,
              device_role          TEXT NOT NULL,
              device_status        TEXT NOT NULL DEFAULT 'ACTIVE',
              device_privkey_b64   TEXT NOT NULL,
              device_pubkey_b64    TEXT NOT NULL,
              device_token         TEXT NOT NULL,
              server_kid           TEXT NOT NULL,
              server_pubkey_b64    TEXT NOT NULL,
              paired_at            INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS local_outlet_snapshot (
              outlet_id            TEXT PRIMARY KEY,
              tenant_id            TEXT NOT NULL,
              outlet_code          TEXT NOT NULL,
              trade_name           TEXT NOT NULL,
              legal_name           TEXT NOT NULL,
              gstin                TEXT,
              gst_state_code       TEXT,
              fssai_number         TEXT,
              address_line1        TEXT NOT NULL,
              city                 TEXT NOT NULL,
              state_name           TEXT NOT NULL,
              pincode              TEXT NOT NULL,
              phone                TEXT NOT NULL,
              timezone             TEXT NOT NULL,
              financial_year_start INTEGER NOT NULL,
              day_cutoff_hour      INTEGER NOT NULL,
              synced_at            INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS local_license_state (
              id                   INTEGER PRIMARY KEY CHECK (id = 1),
              license_lease_jwt    TEXT NOT NULL,
              plan_code            TEXT,
              plan_name            TEXT,
              status               TEXT NOT NULL,
              valid_until_utc      INTEGER NOT NULL,
              grace_until_utc      INTEGER NOT NULL,
              license_version      INTEGER NOT NULL,
              last_cloud_sync_utc  INTEGER NOT NULL,
              last_seen_wall_utc   INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS local_sync_log (
              id                   INTEGER PRIMARY KEY AUTOINCREMENT,
              event_type           TEXT NOT NULL,
              status               TEXT NOT NULL,
              message              TEXT NOT NULL,
              created_at           INTEGER NOT NULL
            );

            -- Phase 2A Mirror Tables (Cloud -> Master PC Delta Sync)
            CREATE TABLE IF NOT EXISTS sync_cursors (
              id               INTEGER PRIMARY KEY CHECK (id = 1),
              settings_version INTEGER NOT NULL DEFAULT 0,
              staff_version    INTEGER NOT NULL DEFAULT 0,
              catalog_version  INTEGER NOT NULL DEFAULT 0,
              tables_version   INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS outlet_settings (
              id                                   INTEGER PRIMARY KEY CHECK (id = 1),
              payload_json                         TEXT NOT NULL,
              updated_at                           INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS ref_bundles (
              key          TEXT PRIMARY KEY,
              payload_json TEXT NOT NULL,
              updated_at   INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS roles (
              id               TEXT PRIMARY KEY,
              name             TEXT NOT NULL,
              description      TEXT NOT NULL,
              is_super_role    INTEGER NOT NULL DEFAULT 0,
              permissions_json TEXT NOT NULL DEFAULT '[]',
              max_discount_pct REAL NOT NULL DEFAULT 0,
              max_void_minor   INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS staff_profiles (
              id                      TEXT PRIMARY KEY,
              username                TEXT NOT NULL UNIQUE,
              full_name               TEXT NOT NULL,
              role_id                 TEXT NOT NULL,
              password_hash           TEXT,
              pin_hash                TEXT,
              explicit_overrides_json TEXT NOT NULL DEFAULT '[]',
              is_active               INTEGER NOT NULL DEFAULT 1,
              version                 INTEGER NOT NULL DEFAULT 1
            );

            CREATE TABLE IF NOT EXISTS staff_sessions (
              token_hash TEXT PRIMARY KEY,
              staff_id   TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              expires_at INTEGER NOT NULL
            );

            -- Milestone 2B Mirror Tables (Master Menu, Price Overrides & Floorplan)
            CREATE TABLE IF NOT EXISTS menu_categories (
              id            TEXT PRIMARY KEY,
              parent_id     TEXT,
              name          TEXT NOT NULL,
              description   TEXT NOT NULL DEFAULT '',
              display_order INTEGER NOT NULL DEFAULT 1,
              is_active     INTEGER NOT NULL DEFAULT 1,
              version       INTEGER NOT NULL DEFAULT 1
            );

            CREATE TABLE IF NOT EXISTS menu_items (
              id                     TEXT PRIMARY KEY,
              category_id            TEXT NOT NULL,
              category_name          TEXT NOT NULL,
              name                   TEXT NOT NULL,
              short_code             TEXT,
              description            TEXT NOT NULL DEFAULT '',
              dietary_type           TEXT NOT NULL DEFAULT 'VEG',
              base_price_minor       INTEGER NOT NULL,
              effective_price_minor  INTEGER NOT NULL,
              container_charge_minor INTEGER NOT NULL DEFAULT 0,
              tax_group_id           TEXT,
              hsn_sac_code           TEXT,
              kitchen_station        TEXT NOT NULL DEFAULT 'KITCHEN',
              modifiers_json         TEXT NOT NULL DEFAULT '[]',
              schedule_json          TEXT,
              is_available           INTEGER NOT NULL DEFAULT 1,
              is_active              INTEGER NOT NULL DEFAULT 1,
              has_override           INTEGER NOT NULL DEFAULT 0,
              version                INTEGER NOT NULL DEFAULT 1
            );

            CREATE TABLE IF NOT EXISTS pending_86_queue (
              item_id      TEXT PRIMARY KEY,
              is_available INTEGER NOT NULL,
              updated_at   INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS item_price_overrides (
              id           TEXT PRIMARY KEY,
              outlet_id    TEXT NOT NULL,
              item_id      TEXT NOT NULL,
              section_id   TEXT,
              channel_code TEXT,
              price_minor  INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS floor_sections (
              id                     TEXT PRIMARY KEY,
              outlet_id              TEXT NOT NULL,
              name                   TEXT NOT NULL,
              service_charge_enabled INTEGER NOT NULL DEFAULT 0,
              service_charge_bps     INTEGER NOT NULL DEFAULT 0,
              display_order          INTEGER NOT NULL DEFAULT 1,
              is_active              INTEGER NOT NULL DEFAULT 1,
              version                INTEGER NOT NULL DEFAULT 1
            );

            CREATE TABLE IF NOT EXISTS dining_tables (
              id            TEXT PRIMARY KEY,
              outlet_id     TEXT NOT NULL,
              section_id    TEXT NOT NULL,
              table_code    TEXT NOT NULL,
              capacity      INTEGER NOT NULL DEFAULT 4,
              display_order INTEGER NOT NULL DEFAULT 1,
              is_active     INTEGER NOT NULL DEFAULT 1,
              version       INTEGER NOT NULL DEFAULT 1
            );
            "#,
        )?;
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
            "INSERT INTO local_sync_log (event_type, status, message, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![event_type, status, message, created_at],
        )?;
        // Retain the latest 500 log rows to prevent unbounded SQLite growth
        conn.execute(
            "DELETE FROM local_sync_log WHERE id NOT IN (SELECT id FROM local_sync_log ORDER BY id DESC LIMIT 500)",
            [],
        )?;
        Ok(())
    }

    pub fn list_sync_logs(&self, limit: i64) -> Result<Vec<SyncLogEntry>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, event_type, status, message, created_at FROM local_sync_log ORDER BY id DESC LIMIT ?1",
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

    pub fn create_backup(&self, backup_dir: &Path, keep_count: usize) -> Result<BackupInfo> {
        std::fs::create_dir_all(backup_dir)?;
        let ts = chrono::Utc::now();
        let file_name = format!("rasava-backup-{}.sqlite", ts.format("%Y%m%d-%H%M%S"));
        let dest = backup_dir.join(&file_name);
        let escaped = dest.to_string_lossy().replace('\'', "''");
        {
            let conn = self.conn();
            conn.execute_batch(&format!("VACUUM INTO '{escaped}';"))?;
        }
        let size_bytes = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);

        // Prune oldest backups beyond retention limit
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
        tx.execute("DELETE FROM local_device_identity", [])?;
        tx.execute("DELETE FROM local_outlet_snapshot", [])?;
        tx.execute("DELETE FROM local_license_state", [])?;
        tx.execute("DELETE FROM sync_cursors", [])?;
        tx.execute("DELETE FROM outlet_settings", [])?;
        tx.execute("DELETE FROM ref_bundles", [])?;
        tx.execute("DELETE FROM roles", [])?;
        tx.execute("DELETE FROM staff_profiles", [])?;
        tx.execute("DELETE FROM staff_sessions", [])?;
        tx.execute("DELETE FROM menu_categories", [])?;
        tx.execute("DELETE FROM menu_items", [])?;
        tx.execute("DELETE FROM pending_86_queue", [])?;
        tx.execute("DELETE FROM item_price_overrides", [])?;
        tx.execute("DELETE FROM floor_sections", [])?;
        tx.execute("DELETE FROM dining_tables", [])?;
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
        let tmp_dir = std::env::temp_dir().join(format!("rasava-db-test-{}", uuid::Uuid::now_v7()));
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
        let tmp_dir = std::env::temp_dir().join(format!("rasava-cat-test-{}", uuid::Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();

        db.save_catalog_bundle(&serde_json::json!({
            "categories": [{ "id": "c1", "name": "Starters", "display_order": 1, "is_active": true, "version": 1 }],
            "items": [{
                "id": "i1", "category_id": "c1", "category_name": "Starters", "name": "Paneer Tikka",
                "short_code": "101", "dietary_type": "VEG", "base_price_minor": 29900,
                "effective_price_minor": 32900, "kitchen_station": "TANDOOR", "is_available": true,
                "is_active": true, "has_override": true, "version": 2
            }],
            "price_overrides": [{ "id": "p1", "outlet_id": "o1", "item_id": "i1", "section_id": "s1", "price_minor": 34900 }]
        }))
        .unwrap();

        db.save_tables_bundle(&serde_json::json!({
            "sections": [{ "id": "s1", "outlet_id": "o1", "name": "AC Dining", "service_charge_enabled": true, "service_charge_bps": 500, "display_order": 1, "is_active": true, "version": 1 }],
            "tables": [{ "id": "t1", "outlet_id": "o1", "section_id": "s1", "table_code": "T1", "capacity": 4, "display_order": 1, "is_active": true, "version": 1 }]
        }))
        .unwrap();

        assert!(db.set_item_availability("i1", false).unwrap());
        let menu = db.load_menu_payload();
        assert_eq!(menu["items"][0]["is_available"], false);
        assert_eq!(menu["price_overrides"].as_array().unwrap().len(), 1);
        assert_eq!(db.load_floorplan_payload()["tables"][0]["table_code"], "T1");

        db.wipe_pairing().unwrap();
        assert_eq!(db.load_menu_payload()["items"].as_array().unwrap().len(), 0);
        assert_eq!(db.load_floorplan_payload()["tables"].as_array().unwrap().len(), 0);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn offline_86_toggle_survives_catalog_sync_until_flushed() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-86-test-{}", uuid::Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();

        let bundle = serde_json::json!({
            "categories": [{ "id": "c1", "name": "Starters", "display_order": 1, "is_active": true, "version": 1 }],
            "items": [{
                "id": "i1", "category_id": "c1", "category_name": "Starters", "name": "Dal Makhani",
                "dietary_type": "VEG", "base_price_minor": 24900, "effective_price_minor": 24900,
                "kitchen_station": "KITCHEN", "is_available": true, "is_active": true, "version": 1
            }],
            "price_overrides": []
        });

        db.save_catalog_bundle(&bundle).unwrap();
        assert!(db.set_item_availability("i1", false).unwrap());
        db.queue_pending_availability("i1", false, 1_800_000_000).unwrap();

        // Simulate a stale cloud delta pull arriving before the offline 86 queue flushes
        db.save_catalog_bundle(&bundle).unwrap();
        assert_eq!(db.load_menu_payload()["items"][0]["is_available"], false);
        assert_eq!(db.list_pending_availability(), vec![("i1".to_string(), false)]);

        // Once cloud acknowledges, clear queue and subsequent pull reflects server truth
        db.clear_pending_availability("i1").unwrap();
        assert!(db.list_pending_availability().is_empty());
        db.save_catalog_bundle(&bundle).unwrap();
        assert_eq!(db.load_menu_payload()["items"][0]["is_available"], true);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
