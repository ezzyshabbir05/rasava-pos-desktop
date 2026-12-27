mod catalog;
mod identity;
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
        let conn = Connection::open(db_path)?;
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
            "INSERT INTO local_sync_log (event_type, status, message, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![event_type, status, message, created_at],
        )?;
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
            "local_device_identity",
            "local_outlet_snapshot",
            "local_license_state",
            "sync_cursors",
            "outlet_settings",
            "ref_bundles",
            "roles",
            "staff_profiles",
            "staff_sessions",
            "menu_categories",
            "variation_groups",
            "variation_group_options",
            "addon_groups",
            "addon_items",
            "menu_items",
            "item_variations",
            "item_addon_groups",
            "item_variation_addon_groups",
            "combo_groups",
            "combo_group_items",
            "pending_86_queue",
            "item_price_overrides",
            "floor_sections",
            "dining_tables",
            "local_seq_counters",
            "customer_ledger",
            "customers",
            "reservations",
            "waitlist_entries",
            "payments",
            "invoices",
            "kots",
            "order_items",
            "orders",
            "pos_audit_logs",
            "sync_outbox",
            "print_jobs",
            "printers",
            "cash_shifts",
            "day_end_reports",
            "lan_clients",
            "lan_pairing_code",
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

        db.save_catalog_bundle(&serde_json::json!({
            "categories": [{ "id": "c1", "name": "Starters", "display_order": 1, "is_active": true, "version": 1 }],
            "addon_groups": [{ "id": "ag1", "name": "Toppings", "min_select": 0, "max_select": 2, "allow_multiple_per_option": true, "max_qty_per_option": 3, "display_order": 1, "is_active": true, "version": 1 }],
            "addon_items": [{ "id": "ai1", "group_id": "ag1", "name": "Extra Cheese", "dietary_type": "VEG", "price_minor": 4000, "is_default": false, "is_available": true, "is_active": true, "display_order": 1, "version": 1 }],
            "items": [{
                "id": "i1", "category_id": "c1", "category_name": "Starters", "name": "Paneer Tikka",
                "short_code": "101", "dietary_type": "VEG", "base_price_minor": 29900,
                "kitchen_station": "TANDOOR", "has_variations": true, "is_available": true,
                "is_active": true, "version": 2
            }],
            "item_variations": [{
                "id": "v1", "item_id": "i1", "name": "Full", "price_minor": 32900,
                "is_default": true, "is_available": true, "is_active": true, "display_order": 1, "version": 1
            }],
            "item_variation_addon_groups": [{ "variation_id": "v1", "addon_group_id": "ag1", "display_order": 1 }],
            "price_overrides": [{ "id": "p1", "outlet_id": "o1", "item_id": "i1", "variation_id": "v1", "section_id": "s1", "price_minor": 34900 }]
        }))
        .unwrap();

        db.save_tables_bundle(&serde_json::json!({
            "sections": [{ "id": "s1", "outlet_id": "o1", "name": "AC Dining", "service_charge_enabled": true, "service_charge_bps": 500, "display_order": 1, "is_active": true, "version": 1 }],
            "tables": [{ "id": "t1", "outlet_id": "o1", "section_id": "s1", "table_code": "T1", "capacity": 4, "display_order": 1, "is_active": true, "version": 1 }]
        }))
        .unwrap();

        assert!(db.set_item_availability("i1", false).unwrap());
        assert!(db.set_target_availability("ADDON_ITEM", "ai1", false, None).unwrap());
        let menu = db.load_menu_payload();
        assert_eq!(menu["items"][0]["is_available"], false);
        assert_eq!(menu["addon_items"][0]["is_available"], false);
        assert_eq!(menu["item_variations"].as_array().unwrap().len(), 1);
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
        assert!(db.set_item_availability("i1", false).unwrap());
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
}
