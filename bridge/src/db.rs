use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Mutex;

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
    pub api_base_url: String,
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
              api_base_url         TEXT NOT NULL,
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
        tx.execute(
            r#"
            INSERT INTO local_device_identity
              (id, device_id, tenant_id, outlet_id, device_code, device_name, device_role, device_status,
               device_privkey_b64, device_pubkey_b64, device_token, api_base_url, server_kid, server_pubkey_b64, paired_at)
            VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
            ON CONFLICT(id) DO UPDATE SET
              device_id = excluded.device_id, tenant_id = excluded.tenant_id, outlet_id = excluded.outlet_id,
              device_code = excluded.device_code, device_name = excluded.device_name, device_role = excluded.device_role,
              device_status = excluded.device_status, device_privkey_b64 = excluded.device_privkey_b64,
              device_pubkey_b64 = excluded.device_pubkey_b64, device_token = excluded.device_token,
              api_base_url = excluded.api_base_url, server_kid = excluded.server_kid,
              server_pubkey_b64 = excluded.server_pubkey_b64, paired_at = excluded.paired_at
            "#,
            params![
                ident.device_id, ident.tenant_id, ident.outlet_id, ident.device_code, ident.device_name,
                ident.device_role, ident.device_status, ident.device_privkey_b64, ident.device_pubkey_b64,
                ident.device_token, ident.api_base_url, ident.server_kid, ident.server_pubkey_b64, ident.paired_at,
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

    pub fn load_identity(&self) -> Result<Option<LocalIdentity>> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .query_row(
                "SELECT device_id, tenant_id, outlet_id, device_code, device_name, device_role, device_status, device_privkey_b64, device_pubkey_b64, device_token, api_base_url, server_kid, server_pubkey_b64, paired_at FROM local_device_identity WHERE id = 1",
                [],
                |r| Ok(LocalIdentity {
                    device_id: r.get(0)?, tenant_id: r.get(1)?, outlet_id: r.get(2)?, device_code: r.get(3)?,
                    device_name: r.get(4)?, device_role: r.get(5)?, device_status: r.get(6)?,
                    device_privkey_b64: r.get(7)?, device_pubkey_b64: r.get(8)?, device_token: r.get(9)?,
                    api_base_url: r.get(10)?, server_kid: r.get(11)?, server_pubkey_b64: r.get(12)?,
                    paired_at: r.get(13)?,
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
        Ok(())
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
        tx.commit()?;
        Ok(())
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
