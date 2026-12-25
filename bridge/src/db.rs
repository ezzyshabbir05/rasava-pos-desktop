use anyhow::Result;
use argon2::password_hash::{PasswordHash, PasswordVerifier};
use argon2::Argon2;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::Mutex;

use crate::dpapi::{protect_secret, unprotect_secret};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalIdentity {
    pub device_id: String,
    pub tenant_id: String,
    pub outlet_id: String,
    pub device_code: String,
    pub device_name: String,
    pub device_role: String,
    pub device_status: String,
    pub device_privkey_b64: String,
    pub device_pubkey_b64: String,
    pub device_token: String,
    pub server_kid: String,
    pub server_pubkey_b64: String,
    pub paired_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalOutlet {
    pub outlet_id: String,
    pub tenant_id: String,
    pub outlet_code: String,
    pub trade_name: String,
    pub legal_name: String,
    pub gstin: Option<String>,
    pub gst_state_code: Option<String>,
    pub fssai_number: Option<String>,
    pub address_line1: String,
    pub city: String,
    pub state_name: String,
    pub pincode: String,
    pub phone: String,
    pub timezone: String,
    pub financial_year_start: i64,
    pub day_cutoff_hour: i64,
    pub synced_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalLicense {
    pub license_lease_jwt: String,
    pub plan_code: Option<String>,
    pub plan_name: Option<String>,
    pub status: String,
    pub valid_until_utc: i64,
    pub grace_until_utc: i64,
    pub license_version: i64,
    pub last_cloud_sync_utc: i64,
    pub last_seen_wall_utc: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncLogEntry {
    pub id: i64,
    pub event_type: String,
    pub status: String,
    pub message: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupInfo {
    pub file_name: String,
    pub size_bytes: u64,
    pub created_at: i64,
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
            "#,
        )?;
        Ok(Self {
            path: db_path.to_string_lossy().to_string(),
            conn: Mutex::new(conn),
        })
    }

    pub fn save_pair_state(&self, ident: &LocalIdentity, outlet: &LocalOutlet, lic: &LocalLicense) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let wrapped_priv = protect_secret(&ident.device_privkey_b64);
        tx.execute(
            r#"
            INSERT INTO local_device_identity
              (id, device_id, tenant_id, outlet_id, device_code, device_name, device_role, device_status,
               device_privkey_b64, device_pubkey_b64, device_token, server_kid, server_pubkey_b64, paired_at)
            VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
            ON CONFLICT(id) DO UPDATE SET
              device_id = excluded.device_id, tenant_id = excluded.tenant_id, outlet_id = excluded.outlet_id,
              device_code = excluded.device_code, device_name = excluded.device_name, device_role = excluded.device_role,
              device_status = excluded.device_status, device_privkey_b64 = excluded.device_privkey_b64,
              device_pubkey_b64 = excluded.device_pubkey_b64, device_token = excluded.device_token,
              server_kid = excluded.server_kid, server_pubkey_b64 = excluded.server_pubkey_b64,
              paired_at = excluded.paired_at
            "#,
            params![
                ident.device_id, ident.tenant_id, ident.outlet_id, ident.device_code, ident.device_name,
                ident.device_role, ident.device_status, wrapped_priv, ident.device_pubkey_b64,
                ident.device_token, ident.server_kid, ident.server_pubkey_b64, ident.paired_at,
            ],
        )?;
        tx.execute("DELETE FROM local_outlet_snapshot", [])?;
        tx.execute(
            r#"
            INSERT INTO local_outlet_snapshot
              (outlet_id, tenant_id, outlet_code, trade_name, legal_name, gstin, gst_state_code, fssai_number,
               address_line1, city, state_name, pincode, phone, timezone, financial_year_start, day_cutoff_hour, synced_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
            "#,
            params![
                outlet.outlet_id, outlet.tenant_id, outlet.outlet_code, outlet.trade_name, outlet.legal_name,
                outlet.gstin, outlet.gst_state_code, outlet.fssai_number, outlet.address_line1, outlet.city,
                outlet.state_name, outlet.pincode, outlet.phone, outlet.timezone, outlet.financial_year_start,
                outlet.day_cutoff_hour, outlet.synced_at,
            ],
        )?;
        tx.execute(
            r#"
            INSERT INTO local_license_state
              (id, license_lease_jwt, plan_code, plan_name, status, valid_until_utc, grace_until_utc,
               license_version, last_cloud_sync_utc, last_seen_wall_utc)
            VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
            ON CONFLICT(id) DO UPDATE SET
              license_lease_jwt = excluded.license_lease_jwt, plan_code = excluded.plan_code,
              plan_name = excluded.plan_name, status = excluded.status,
              valid_until_utc = excluded.valid_until_utc, grace_until_utc = excluded.grace_until_utc,
              license_version = excluded.license_version, last_cloud_sync_utc = excluded.last_cloud_sync_utc,
              last_seen_wall_utc = excluded.last_seen_wall_utc
            "#,
            params![
                lic.license_lease_jwt, lic.plan_code, lic.plan_name, lic.status, lic.valid_until_utc,
                lic.grace_until_utc, lic.license_version, lic.last_cloud_sync_utc, lic.last_seen_wall_utc,
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn update_sync_snapshot(&self, device_status: &str, outlet: &LocalOutlet, lic: &LocalLicense) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute("UPDATE local_device_identity SET device_status = ?1 WHERE id = 1", params![device_status])?;
        tx.execute("DELETE FROM local_outlet_snapshot", [])?;
        tx.execute(
            r#"
            INSERT INTO local_outlet_snapshot
              (outlet_id, tenant_id, outlet_code, trade_name, legal_name, gstin, gst_state_code, fssai_number,
               address_line1, city, state_name, pincode, phone, timezone, financial_year_start, day_cutoff_hour, synced_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
            "#,
            params![
                outlet.outlet_id, outlet.tenant_id, outlet.outlet_code, outlet.trade_name, outlet.legal_name,
                outlet.gstin, outlet.gst_state_code, outlet.fssai_number, outlet.address_line1, outlet.city,
                outlet.state_name, outlet.pincode, outlet.phone, outlet.timezone, outlet.financial_year_start,
                outlet.day_cutoff_hour, outlet.synced_at,
            ],
        )?;
        tx.execute(
            r#"
            UPDATE local_license_state SET
              license_lease_jwt = ?1, plan_code = ?2, plan_name = ?3, status = ?4,
              valid_until_utc = ?5, grace_until_utc = ?6, license_version = ?7,
              last_cloud_sync_utc = ?8, last_seen_wall_utc = ?9
            WHERE id = 1
            "#,
            params![
                lic.license_lease_jwt, lic.plan_code, lic.plan_name, lic.status, lic.valid_until_utc,
                lic.grace_until_utc, lic.license_version, lic.last_cloud_sync_utc, lic.last_seen_wall_utc,
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn bump_wall_watermark(&self, now_utc: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE local_license_state SET last_seen_wall_utc = MAX(last_seen_wall_utc, ?1) WHERE id = 1",
            params![now_utc],
        )?;
        Ok(())
    }

    pub fn set_device_status(&self, device_status: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE local_device_identity SET device_status = ?1 WHERE id = 1",
            params![device_status],
        )?;
        Ok(())
    }

    pub fn update_device_token(&self, new_token: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE local_device_identity SET device_token = ?1 WHERE id = 1",
            params![new_token],
        )?;
        Ok(())
    }

    pub fn load_identity(&self) -> Result<Option<LocalIdentity>> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .query_row(
                "SELECT device_id, tenant_id, outlet_id, device_code, device_name, device_role, device_status, device_privkey_b64, device_pubkey_b64, device_token, server_kid, server_pubkey_b64, paired_at FROM local_device_identity WHERE id = 1",
                [],
                |r| Ok(LocalIdentity {
                    device_id: r.get(0)?, tenant_id: r.get(1)?, outlet_id: r.get(2)?, device_code: r.get(3)?,
                    device_name: r.get(4)?, device_role: r.get(5)?, device_status: r.get(6)?,
                    device_privkey_b64: unprotect_secret(&r.get::<_, String>(7)?), device_pubkey_b64: r.get(8)?, device_token: r.get(9)?,
                    server_kid: r.get(10)?, server_pubkey_b64: r.get(11)?,
                    paired_at: r.get(12)?,
                }),
            )
            .optional()?)
    }

    pub fn load_outlet(&self) -> Result<Option<LocalOutlet>> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .query_row(
                "SELECT outlet_id, tenant_id, outlet_code, trade_name, legal_name, gstin, gst_state_code, fssai_number, address_line1, city, state_name, pincode, phone, timezone, financial_year_start, day_cutoff_hour, synced_at FROM local_outlet_snapshot LIMIT 1",
                [],
                |r| Ok(LocalOutlet {
                    outlet_id: r.get(0)?, tenant_id: r.get(1)?, outlet_code: r.get(2)?, trade_name: r.get(3)?,
                    legal_name: r.get(4)?, gstin: r.get(5)?, gst_state_code: r.get(6)?, fssai_number: r.get(7)?,
                    address_line1: r.get(8)?, city: r.get(9)?, state_name: r.get(10)?, pincode: r.get(11)?,
                    phone: r.get(12)?, timezone: r.get(13)?, financial_year_start: r.get(14)?,
                    day_cutoff_hour: r.get(15)?, synced_at: r.get(16)?,
                }),
            )
            .optional()?)
    }

    pub fn load_license(&self) -> Result<Option<LocalLicense>> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .query_row(
                "SELECT license_lease_jwt, plan_code, plan_name, status, valid_until_utc, grace_until_utc, license_version, last_cloud_sync_utc, last_seen_wall_utc FROM local_license_state WHERE id = 1",
                [],
                |r| Ok(LocalLicense {
                    license_lease_jwt: r.get(0)?, plan_code: r.get(1)?, plan_name: r.get(2)?, status: r.get(3)?,
                    valid_until_utc: r.get(4)?, grace_until_utc: r.get(5)?, license_version: r.get(6)?,
                    last_cloud_sync_utc: r.get(7)?, last_seen_wall_utc: r.get(8)?,
                }),
            )
            .optional()?)
    }

    pub fn add_sync_log(&self, event_type: &str, status: &str, message: &str, created_at: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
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

    pub fn quick_check(&self) -> String {
        let conn = self.conn.lock().unwrap();
        conn.query_row("PRAGMA quick_check(1);", [], |r| r.get::<_, String>(0))
            .unwrap_or_else(|e| format!("error: {e}"))
    }

    pub fn checkpoint_wal(&self) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        }
    }

    pub fn create_backup(&self, backup_dir: &Path, keep_count: usize) -> Result<BackupInfo> {
        std::fs::create_dir_all(backup_dir)?;
        let ts = chrono::Utc::now();
        let file_name = format!("rasava-backup-{}.sqlite", ts.format("%Y%m%d-%H%M%S"));
        let dest = backup_dir.join(&file_name);
        let escaped = dest.to_string_lossy().replace('\'', "''");
        {
            let conn = self.conn.lock().unwrap();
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

    pub fn latest_revoked_reason(&self) -> Option<String> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT message FROM local_sync_log WHERE status = 'REVOKED' ORDER BY id DESC LIMIT 1",
            [],
            |r| r.get::<_, String>(0),
        )
        .ok()
    }

    pub fn list_sync_logs(&self, limit: i64) -> Result<Vec<SyncLogEntry>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, event_type, status, message, created_at FROM local_sync_log ORDER BY id DESC LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![limit], |r| Ok(SyncLogEntry {
                id: r.get(0)?, event_type: r.get(1)?, status: r.get(2)?, message: r.get(3)?, created_at: r.get(4)?,
            }))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn wipe_pairing(&self) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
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
        tx.commit()?;
        Ok(())
    }

    pub fn load_cursors(&self) -> (i64, i64, i64, i64) {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT settings_version, staff_version, catalog_version, tables_version FROM sync_cursors WHERE id = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap_or((0, 0, 0, 0))
    }

    pub fn save_cursors(&self, settings: i64, staff: i64, catalog: i64, tables: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            INSERT INTO sync_cursors (id, settings_version, staff_version, catalog_version, tables_version)
            VALUES (1, ?1, ?2, ?3, ?4)
            ON CONFLICT(id) DO UPDATE SET
              settings_version = excluded.settings_version,
              staff_version = excluded.staff_version,
              catalog_version = excluded.catalog_version,
              tables_version = excluded.tables_version
            "#,
            params![settings, staff, catalog, tables],
        )?;
        Ok(())
    }

    pub fn save_settings_bundle(&self, bundle: &serde_json::Value, now_ts: i64) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        if let Some(settings) = bundle.get("outlet_settings") {
            tx.execute(
                r#"
                INSERT INTO outlet_settings (id, payload_json, updated_at)
                VALUES (1, ?1, ?2)
                ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at
                "#,
                params![settings.to_string(), now_ts],
            )?;
        }
        for key in [
            "tax_groups",
            "order_channels",
            "payment_methods",
            "kitchen_stations",
            "cancellation_reasons",
            "cooking_instructions",
        ] {
            if let Some(val) = bundle.get(key) {
                tx.execute(
                    r#"
                    INSERT INTO ref_bundles (key, payload_json, updated_at)
                    VALUES (?1, ?2, ?3)
                    ON CONFLICT(key) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at
                    "#,
                    params![key, val.to_string(), now_ts],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn save_staff_bundle(&self, bundle: &serde_json::Value) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        if let Some(roles) = bundle.get("roles").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM roles", [])?;
            for r in roles {
                let id = r.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = r.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO roles (id, name, description, is_super_role, permissions_json, max_discount_pct, max_void_minor) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        id,
                        name,
                        r.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                        i64::from(r.get("is_super_role").and_then(|v| v.as_bool()).unwrap_or(false)),
                        r.get("permissions_json").map(|v| v.to_string()).unwrap_or_else(|| "[]".into()),
                        r.get("max_discount_pct").and_then(|v| v.as_f64()).unwrap_or(0.0),
                        r.get("max_void_minor").and_then(|v| v.as_i64()).unwrap_or(0),
                    ],
                )?;
            }
        }
        if let Some(staff) = bundle.get("staff").and_then(|v| v.as_array()) {
            tx.execute("DELETE FROM staff_profiles", [])?;
            for s in staff {
                let id = s.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let username = s.get("username").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || username.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO staff_profiles (id, username, full_name, role_id, password_hash, pin_hash, explicit_overrides_json, is_active, version) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![
                        id,
                        username,
                        s.get("full_name").and_then(|v| v.as_str()).unwrap_or(username),
                        s.get("role_id").and_then(|v| v.as_str()).unwrap_or(""),
                        s.get("password_hash").and_then(|v| v.as_str()),
                        s.get("pin_hash").and_then(|v| v.as_str()),
                        s.get("explicit_overrides_json").map(|v| v.to_string()).unwrap_or_else(|| "[]".into()),
                        i64::from(s.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        s.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
            // Immediately invalidate local sessions for removed or deactivated staff members.
            tx.execute(
                "DELETE FROM staff_sessions WHERE staff_id NOT IN (SELECT id FROM staff_profiles WHERE is_active = 1)",
                [],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn load_config_payload(&self) -> serde_json::Value {
        let conn = self.conn.lock().unwrap();
        let settings: serde_json::Value = conn
            .query_row("SELECT payload_json FROM outlet_settings WHERE id = 1", [], |r| {
                r.get::<_, String>(0)
            })
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or(serde_json::Value::Null);
        let mut out = serde_json::json!({ "outlet_settings": settings });
        for key in [
            "tax_groups",
            "order_channels",
            "payment_methods",
            "kitchen_stations",
            "cancellation_reasons",
            "cooking_instructions",
        ] {
            let val: serde_json::Value = conn
                .query_row("SELECT payload_json FROM ref_bundles WHERE key = ?1", params![key], |r| {
                    r.get::<_, String>(0)
                })
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_else(|| serde_json::json!([]));
            out[key] = val;
        }
        let staff_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM staff_profiles WHERE is_active = 1", [], |r| r.get(0))
            .unwrap_or(0);
        let roles_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM roles", [], |r| r.get(0))
            .unwrap_or(0);
        out["staff_count"] = serde_json::json!(staff_count);
        out["roles_count"] = serde_json::json!(roles_count);
        out
    }

    fn verify_argon2(plain: &str, hash: &str) -> bool {
        let Ok(parsed) = PasswordHash::new(hash) else {
            return false;
        };
        Argon2::default()
            .verify_password(plain.as_bytes(), &parsed)
            .is_ok()
    }

    fn sha256_hex(raw: &str) -> String {
        let mut h = Sha256::new();
        h.update(raw.as_bytes());
        let bytes = h.finalize();
        let mut out = String::with_capacity(64);
        for b in bytes {
            out.push_str(&format!("{b:02x}"));
        }
        out
    }

    fn build_staff_session_json(
        conn: &Connection,
        staff_id: &str,
        token: &str,
        now_ts: i64,
    ) -> Result<serde_json::Value> {
        let row: (String, String, String, String, i64, String, f64, i64) = conn.query_row(
            r#"
            SELECT s.username, s.full_name, s.role_id, r.name, r.is_super_role,
                   r.permissions_json, r.max_discount_pct, r.max_void_minor
            FROM staff_profiles s
            JOIN roles r ON r.id = s.role_id
            WHERE s.id = ?1
            "#,
            params![staff_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)),
        )?;
        let permissions: serde_json::Value =
            serde_json::from_str(&row.5).unwrap_or_else(|_| serde_json::json!([]));
        Ok(serde_json::json!({
            "token": token,
            "staff_id": staff_id,
            "username": row.0,
            "name": row.1,
            "role_id": row.2,
            "role_name": row.3,
            "is_super_role": row.4 != 0,
            "permissions": permissions,
            "max_discount_pct": row.6,
            "max_void_minor": row.7,
            "logged_in_at": now_ts,
        }))
    }

    pub fn login_staff_password(&self, username: &str, password: &str, now_ts: i64) -> Option<serde_json::Value> {
        let conn = self.conn.lock().unwrap();
        let row: Option<(String, Option<String>)> = conn
            .query_row(
                "SELECT id, password_hash FROM staff_profiles WHERE lower(username) = lower(?1) AND is_active = 1",
                params![username.trim()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .ok()?;
        let (staff_id, Some(pw_hash)) = row? else { return None };
        if !Self::verify_argon2(password, &pw_hash) {
            return None;
        }
        let token = format!("rst_{}", uuid::Uuid::now_v7().simple());
        let token_hash = Self::sha256_hex(&token);
        let _ = conn.execute(
            "INSERT INTO staff_sessions (token_hash, staff_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)",
            params![token_hash, staff_id, now_ts, now_ts + 12 * 3600],
        );
        Self::build_staff_session_json(&conn, &staff_id, &token, now_ts).ok()
    }

    pub fn login_staff_pin(&self, pin: &str, now_ts: i64) -> Option<serde_json::Value> {
        let clean = pin.trim();
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT id, pin_hash FROM staff_profiles WHERE is_active = 1 AND pin_hash IS NOT NULL")
            .ok()?;
        let rows: Vec<(String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .ok()?
            .filter_map(|r| r.ok())
            .collect();
        drop(stmt);

        for (staff_id, pin_hash) in rows {
            if Self::verify_argon2(clean, &pin_hash) {
                let token = format!("rst_{}", uuid::Uuid::now_v7().simple());
                let token_hash = Self::sha256_hex(&token);
                let _ = conn.execute(
                    "INSERT INTO staff_sessions (token_hash, staff_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)",
                    params![token_hash, staff_id, now_ts, now_ts + 12 * 3600],
                );
                return Self::build_staff_session_json(&conn, &staff_id, &token, now_ts).ok();
            }
        }
        None
    }

    pub fn verify_staff_pin_permission(&self, pin: &str, required_perm: Option<&str>) -> Option<serde_json::Value> {
        let clean = pin.trim();
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                r#"
                SELECT s.id, s.full_name, r.name, r.is_super_role, r.permissions_json, s.pin_hash
                FROM staff_profiles s
                JOIN roles r ON r.id = s.role_id
                WHERE s.is_active = 1 AND s.pin_hash IS NOT NULL
                "#,
            )
            .ok()?;
        let rows: Vec<(String, String, String, i64, String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))
            .ok()?
            .filter_map(|r| r.ok())
            .collect();
        drop(stmt);

        for (id, full_name, role_name, is_super, perms_raw, pin_hash) in rows {
            if !Self::verify_argon2(clean, &pin_hash) {
                continue;
            }
            if let Some(req) = required_perm {
                let perms: Vec<String> = serde_json::from_str(&perms_raw).unwrap_or_default();
                let allowed = is_super != 0 || perms.iter().any(|p| p == "*" || p == req);
                if !allowed {
                    continue;
                }
            }
            return Some(serde_json::json!({
                "staff_id": id,
                "name": full_name,
                "role_name": role_name,
                "is_super_role": is_super != 0,
            }));
        }
        None
    }

    pub fn active_staff_count(&self) -> i64 {
        let conn = self.conn.lock().unwrap();
        conn.query_row("SELECT COUNT(*) FROM staff_profiles WHERE is_active = 1", [], |r| r.get(0))
            .unwrap_or(0)
    }

    pub fn logout_staff_session(&self, token: &str) {
        let conn = self.conn.lock().unwrap();
        let token_hash = Self::sha256_hex(token);
        let _ = conn.execute("DELETE FROM staff_sessions WHERE token_hash = ?1", params![token_hash]);
    }

    pub fn file_size_bytes(&self) -> u64 {
        std::fs::metadata(&self.path).map(|m| m.len()).unwrap_or(0)
    }

    pub fn journal_mode(&self) -> String {
        let conn = self.conn.lock().unwrap();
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
            db.add_sync_log("HEARTBEAT", "SUCCESS", &format!("tick {i}"), 1_800_000_000 + i).unwrap();
        }
        assert_eq!(db.list_sync_logs(600).unwrap().len(), 500);

        let b = db.create_backup(&backup_dir, 2).unwrap();
        assert!(b.size_bytes > 0);
        assert!(db.latest_backup_info(&backup_dir).is_some());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
