mod catalog;
mod identity;
pub(crate) mod inventory;
pub(crate) mod migrations;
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

impl LocalDb {
    pub fn open(db_path: &Path) -> Result<Self> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut conn = Connection::open(db_path)?;
        let report = migrations::run_migrations(&mut conn, db_path)?;
        tracing::info!(
            from_schema = report.from_version,
            to_schema = report.to_version,
            pending_full_resync = report.pending_full_resync,
            "SQLite local DB initialized"
        );
        Ok(Self {
            path: db_path.to_string_lossy().to_string(),
            conn: Mutex::new(conn),
        })
    }

    pub fn is_pending_full_resync(&self) -> bool {
        let conn = self.conn();
        migrations::get_meta(&conn, "pending_full_resync").as_deref() == Some("1")
    }

    pub fn clear_pending_full_resync(&self) {
        let conn = self.conn();
        let _ = migrations::set_meta(&conn, "pending_full_resync", "0");
    }

    pub fn schema_version(&self) -> i64 {
        let conn = self.conn();
        conn.query_row("PRAGMA user_version;", [], |r| r.get(0)).unwrap_or(0)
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
        let _ = conn.execute(
            "DELETE FROM lan_idempotency_keys WHERE created_at < ?1",
            params![now_ts - 86_400],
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
        // Enumerate tables dynamically so newly added tables can never leak orphaned tenant data.
        let mut tables = Vec::new();
        {
            let mut stmt = conn.prepare(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let name: String = r.get(0)?;
                if !matches!(name.as_str(), "schema_migrations" | "meta" | "sync_logs") {
                    tables.push(name);
                }
            }
        }
        let tx = conn.transaction()?;
        tx.execute_batch("PRAGMA defer_foreign_keys = ON;")?;
        for table in tables {
            tx.execute(&format!("DELETE FROM \"{table}\""), [])?;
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
            "sections": [{ "id": "s1", "outlet_id": "o1", "name": "AC Dining", "display_order": 1, "is_active": true, "version": 1 }],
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
            "addon_groups": [{ "id": "ag1", "name": "Toppings", "is_required": false, "max_choices": 2, "allow_repeat": true, "is_active": true, "version": 1 }],
            "addon_options": [{ "id": "ai1", "addon_group_id": "ag1", "name": "Extra Cheese", "dietary_type": "VEG", "price_minor": 4000, "is_default": false, "is_available": true, "is_active": true, "display_order": 1, "version": 1 }],
            "menu_item_addon_groups": [{ "id": "l1", "menu_item_id": "i1", "menu_item_variation_id": null, "addon_group_id": "ag1", "display_order": 1 }],
            "price_overrides": [{ "id": "p1", "outlet_id": "o1", "menu_item_id": "i1", "menu_item_variation_id": "v1", "section_id": "s1", "price_minor": 34900 }]
        }))
        .unwrap();

        assert!(db.set_target_availability("ITEM", "i1", false, None).unwrap());
        assert!(db.set_target_availability("ADDON_OPTION", "ai1", false, None).unwrap());
        let menu = db.load_menu_payload();
        assert_eq!(menu["items"][0]["is_available"], false);
        assert_eq!(menu["addon_options"][0]["is_available"], false);
        assert_eq!(menu["menu_item_variations"].as_array().unwrap().len(), 1);
        assert_eq!(menu["price_overrides"].as_array().unwrap().len(), 1);
        assert_eq!(db.load_floorplan_payload()["tables"][0]["table_code"], "T1");

        db.wipe_pairing().unwrap();
        assert_eq!(db.load_menu_payload()["items"].as_array().unwrap().len(), 0);
        assert_eq!(db.load_floorplan_payload()["tables"].as_array().unwrap().len(), 0);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn offline_availability_toggle_survives_catalog_sync_until_flushed() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-availability-test-{}", Uuid::now_v7()));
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
    fn offline_expired_unavailable_timers_auto_restore_on_load() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-auto-avail-test-{}", Uuid::now_v7()));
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
            "addon_groups": [{ "id": "ag1", "name": "Extras", "is_required": false, "max_choices": 2, "allow_repeat": false, "is_active": true, "version": 1 }],
            "addon_options": [
                { "id": "ai_exp", "addon_group_id": "ag1", "name": "Expired Addon", "dietary_type": "VEG", "price_minor": 1000, "is_available": false, "auto_turn_on_at": past_iso, "is_active": true, "display_order": 1, "version": 1 },
                { "id": "ai_fut", "addon_group_id": "ag1", "name": "Future Addon", "dietary_type": "VEG", "price_minor": 1000, "is_available": false, "auto_turn_on_at": future_iso, "is_active": true, "display_order": 2, "version": 1 }
            ],
            "menu_item_addon_groups": [{ "id": "l1", "menu_item_id": "i1", "menu_item_variation_id": null, "addon_group_id": "ag1", "display_order": 1 }],
            "price_overrides": []
        }))
        .unwrap();
        db.queue_pending_availability("ITEM", "i1", false, Some(past_iso), 1_700_000_000).unwrap();

        let menu = db.load_menu_payload();
        assert_eq!(menu["items"][0]["is_available"], true);
        assert!(menu["items"][0]["auto_turn_on_at"].is_null());
        assert_eq!(menu["menu_item_variations"][0]["is_available"], true);
        let addons = menu["addon_options"].as_array().unwrap();
        assert_eq!(addons.iter().find(|a| a["id"] == "ai_exp").unwrap()["is_available"], true);
        assert_eq!(addons.iter().find(|a| a["id"] == "ai_fut").unwrap()["is_available"], false);
        assert!(db.list_pending_availability().is_empty());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
