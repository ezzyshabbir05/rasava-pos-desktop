use anyhow::Result;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::LocalDb;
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

impl LocalDb {
    pub fn save_pair_state(&self, ident: &LocalIdentity, outlet: &LocalOutlet, lic: &LocalLicense) -> Result<()> {
        let mut conn = self.conn();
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
              device_status = excluded.device_status,
              device_privkey_b64 = excluded.device_privkey_b64,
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
        let mut conn = self.conn();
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
        let conn = self.conn();
        conn.execute(
            "UPDATE local_license_state SET last_seen_wall_utc = MAX(last_seen_wall_utc, ?1) WHERE id = 1",
            params![now_utc],
        )?;
        Ok(())
    }

    pub fn set_device_status(&self, device_status: &str) -> Result<()> {
        let conn = self.conn();
        conn.execute(
            "UPDATE local_device_identity SET device_status = ?1 WHERE id = 1",
            params![device_status],
        )?;
        Ok(())
    }

    pub fn update_device_token(&self, new_token: &str) -> Result<()> {
        let conn = self.conn();
        conn.execute(
            "UPDATE local_device_identity SET device_token = ?1 WHERE id = 1",
            params![new_token],
        )?;
        Ok(())
    }

    pub fn load_identity(&self) -> Result<Option<LocalIdentity>> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT device_id, tenant_id, outlet_id, device_code, device_name, device_role, device_status, device_privkey_b64, device_pubkey_b64, device_token, server_kid, server_pubkey_b64, paired_at FROM local_device_identity WHERE id = 1",
                [],
                |r| Ok(LocalIdentity {
                    device_id: r.get(0)?, tenant_id: r.get(1)?, outlet_id: r.get(2)?, device_code: r.get(3)?,
                    device_name: r.get(4)?, device_role: r.get(5)?, device_status: r.get(6)?,
                    device_privkey_b64: unprotect_secret(&r.get::<_, String>(7)?), device_pubkey_b64: r.get(8)?,
                    device_token: r.get(9)?, server_kid: r.get(10)?, server_pubkey_b64: r.get(11)?,
                    paired_at: r.get(12)?,
                }),
            )
            .optional()?)
    }

    pub fn load_outlet(&self) -> Result<Option<LocalOutlet>> {
        let conn = self.conn();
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
        let conn = self.conn();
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

    pub fn latest_revoked_reason(&self) -> Option<String> {
        let conn = self.conn();
        conn.query_row(
            "SELECT message FROM local_sync_log WHERE status = 'REVOKED' ORDER BY id DESC LIMIT 1",
            [],
            |r| r.get::<_, String>(0),
        )
        .ok()
    }

    pub fn load_cursors(&self) -> (i64, i64, i64, i64) {
        let conn = self.conn();
        conn.query_row(
            "SELECT settings_version, staff_version, catalog_version, tables_version FROM sync_cursors WHERE id = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap_or((0, 0, 0, 0))
    }

    pub fn save_cursors(&self, settings: i64, staff: i64, catalog: i64, tables: i64) -> Result<()> {
        let conn = self.conn();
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
        let mut conn = self.conn();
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

    pub fn load_config_payload(&self) -> serde_json::Value {
        let conn = self.conn();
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
}
