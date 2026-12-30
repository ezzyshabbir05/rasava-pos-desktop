use anyhow::Result;
use argon2::password_hash::{PasswordHash, PasswordVerifier};
use argon2::Argon2;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::collections::BTreeSet;

use crate::permissions::ALL_PERMISSION_CODES;

use super::{sha256_hex, LocalDb};

const APPROVAL_TTL_SECS: i64 = 60;

#[derive(Debug, Clone, Serialize)]
pub struct EffectiveStaff {
    pub staff_member_id: String,
    pub username: String,
    pub name: String,
    pub role_id: String,
    pub role_name: String,
    pub is_owner_role: bool,
    pub permissions: Vec<String>,
    pub max_discount_bps: i64,
    pub max_void_minor: i64,
}

impl EffectiveStaff {
    pub fn has_permission(&self, perm: &str) -> bool {
        self.is_owner_role || self.permissions.iter().any(|p| p == perm)
    }

    pub fn has_any_permission(&self, perms: &[&str]) -> bool {
        self.is_owner_role || perms.iter().any(|p| self.has_permission(p))
    }

    pub fn display_label(&self) -> String {
        format!("{} ({})", self.name, self.role_name)
    }
}

#[derive(Debug, Clone)]
pub struct ConsumedApproval {
    pub approver_name: String,
    pub approver_role_name: String,
}

impl ConsumedApproval {
    pub fn display_label(&self) -> String {
        format!("{} ({})", self.approver_name, self.approver_role_name)
    }
}

impl LocalDb {
    pub fn save_staff_bundle(&self, bundle: &serde_json::Value) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        tx.execute_batch("PRAGMA defer_foreign_keys = ON;")?;

        let has_staff = bundle.get("staff").and_then(|v| v.as_array()).is_some();
        let has_roles = bundle.get("roles").and_then(|v| v.as_array()).is_some();

        if has_staff {
            tx.execute("DELETE FROM staff_members", [])?;
        }
        if has_roles {
            tx.execute("DELETE FROM staff_role_permissions", [])?;
            tx.execute("DELETE FROM staff_roles", [])?;
        }

        if let Some(roles) = bundle.get("roles").and_then(|v| v.as_array()) {
            for r in roles {
                let id = r.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = r.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                let is_owner = r.get("is_owner_role").and_then(|v| v.as_bool()).unwrap_or(false);
                tx.execute(
                    r#"
                    INSERT INTO staff_roles
                      (id, name, description, is_owner_role, max_discount_bps, max_void_minor)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                    "#,
                    params![
                        id,
                        name,
                        r.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                        i64::from(is_owner),
                        r.get("max_discount_bps").and_then(|v| v.as_i64()).unwrap_or(0),
                        r.get("max_void_minor").and_then(|v| v.as_i64()).unwrap_or(0),
                    ],
                )?;
                if !is_owner
                    && let Some(perms) = r.get("permissions").and_then(|v| v.as_array())
                {
                    for p in perms {
                        if let Some(code) = p.as_str() {
                            tx.execute(
                                "INSERT OR IGNORE INTO staff_role_permissions (role_id, permission_code) VALUES (?1, ?2)",
                                params![id, code],
                            )?;
                        }
                    }
                }
            }
        }

        if let Some(staff) = bundle.get("staff").and_then(|v| v.as_array()) {
            for s in staff {
                let id = s.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let username = s.get("username").and_then(|v| v.as_str()).unwrap_or("");
                let role_id = s.get("role_id").and_then(|v| v.as_str()).unwrap_or("");
                let password_hash = s.get("password_hash").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || username.is_empty() || role_id.is_empty() || password_hash.is_empty() {
                    continue;
                }
                tx.execute(
                    r#"
                    INSERT INTO staff_members (id, username, full_name, role_id, password_hash, is_active, version)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                    "#,
                    params![
                        id,
                        username,
                        s.get("full_name").and_then(|v| v.as_str()).unwrap_or(username),
                        role_id,
                        password_hash,
                        i64::from(s.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        s.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
            // Immediately invalidate local sessions & pending approvals for removed/inactive staff.
            tx.execute(
                "DELETE FROM staff_sessions WHERE staff_member_id NOT IN (SELECT id FROM staff_members WHERE is_active = 1)",
                [],
            )?;
            tx.execute(
                "DELETE FROM staff_approvals WHERE approver_staff_id NOT IN (SELECT id FROM staff_members WHERE is_active = 1)",
                [],
            )?;
        }

        tx.commit()?;
        Ok(())
    }

    fn verify_argon2(plain: &str, hash: &str) -> bool {
        let Ok(parsed) = PasswordHash::new(hash) else {
            return false;
        };
        Argon2::default()
            .verify_password(plain.as_bytes(), &parsed)
            .is_ok()
    }

    fn load_effective_staff(conn: &Connection, staff_id: &str) -> Result<EffectiveStaff> {
        let (username, full_name, role_id, role_name, owner, disc, void_lim): (
            String,
            String,
            String,
            String,
            i64,
            i64,
            i64,
        ) = conn.query_row(
            r#"
            SELECT s.username, s.full_name, r.id, r.name, r.is_owner_role,
                   r.max_discount_bps, r.max_void_minor
            FROM staff_members s
            JOIN staff_roles r ON r.id = s.role_id
            WHERE s.id = ?1 AND s.is_active = 1
            "#,
            params![staff_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            },
        )?;

        let is_owner_role = owner != 0;
        let max_discount_bps = if is_owner_role { 10_000 } else { disc };
        let permissions: Vec<String> = if is_owner_role {
            ALL_PERMISSION_CODES.iter().map(|s| (*s).to_string()).collect()
        } else {
            let mut perm_stmt = conn.prepare(
                "SELECT permission_code FROM staff_role_permissions WHERE role_id = ?1 ORDER BY permission_code ASC",
            )?;
            let set: BTreeSet<String> = perm_stmt
                .query_map(params![role_id], |r| r.get::<_, String>(0))?
                .collect::<std::result::Result<BTreeSet<_>, _>>()?;
            set.into_iter().collect()
        };

        Ok(EffectiveStaff {
            staff_member_id: staff_id.to_string(),
            username,
            name: full_name,
            role_id,
            role_name,
            is_owner_role,
            permissions,
            max_discount_bps,
            max_void_minor: void_lim,
        })
    }

    fn build_session_payload(eff: &EffectiveStaff, token: &str, now_ts: i64) -> serde_json::Value {
        serde_json::json!({
            "token": token,
            "staff_member_id": eff.staff_member_id,
            "username": eff.username,
            "name": eff.name,
            "role_id": eff.role_id,
            "role_name": eff.role_name,
            "is_owner_role": eff.is_owner_role,
            "permissions": eff.permissions,
            "max_discount_bps": eff.max_discount_bps,
            "max_void_minor": eff.max_void_minor,
            "logged_in_at": now_ts,
        })
    }

    pub fn login_staff_password(
        &self,
        username: &str,
        password: &str,
        now_ts: i64,
    ) -> Option<serde_json::Value> {
        let conn = self.conn();
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT id, password_hash FROM staff_members WHERE lower(username) = lower(?1) AND is_active = 1",
                params![username.trim()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .ok()?;
        let (staff_id, pw_hash) = row?;
        if !Self::verify_argon2(password, &pw_hash) {
            return None;
        }
        let eff = Self::load_effective_staff(&conn, &staff_id).ok()?;
        let token = format!("rst_{}", uuid::Uuid::now_v7().simple());
        let token_hash = sha256_hex(&token);
        let _ = conn.execute(
            "INSERT INTO staff_sessions (token_hash, staff_member_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)",
            params![token_hash, staff_id, now_ts, now_ts + 12 * 3600],
        );
        Some(Self::build_session_payload(&eff, &token, now_ts))
    }

    pub fn authenticate_staff_token(&self, token: &str, now_ts: i64) -> Option<EffectiveStaff> {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            return None;
        }
        let conn = self.conn();
        let token_hash = sha256_hex(trimmed);
        let staff_id: String = conn
            .query_row(
                r#"
                SELECT ss.staff_member_id
                FROM staff_sessions ss
                JOIN staff_members sm ON sm.id = ss.staff_member_id
                WHERE ss.token_hash = ?1 AND ss.expires_at > ?2 AND sm.is_active = 1
                "#,
                params![token_hash, now_ts],
                |r| r.get(0),
            )
            .optional()
            .ok()??;
        Self::load_effective_staff(&conn, &staff_id).ok()
    }

    pub fn create_staff_approval(
        &self,
        requester_staff_id: Option<&str>,
        username: &str,
        password: &str,
        required_permission: &str,
        requested_amount_minor: Option<i64>,
        requested_bps: Option<i64>,
        now_ts: i64,
    ) -> Result<Option<serde_json::Value>> {
        let conn = self.conn();
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT id, password_hash FROM staff_members WHERE lower(username) = lower(?1) AND is_active = 1",
                params![username.trim()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((approver_id, pw_hash)) = row else {
            return Ok(None);
        };
        if !Self::verify_argon2(password, &pw_hash) {
            return Ok(None);
        }
        let eff = Self::load_effective_staff(&conn, &approver_id)?;
        if !eff.has_permission(required_permission) {
            return Ok(None);
        }
        if !eff.is_owner_role {
            if let Some(req_bps) = requested_bps
                && req_bps > eff.max_discount_bps
            {
                return Ok(None);
            }
            if let Some(req_amt) = requested_amount_minor
                && req_amt > eff.max_void_minor
            {
                return Ok(None);
            }
        }

        let token = format!("rap_{}", uuid::Uuid::now_v7().simple());
        let token_hash = sha256_hex(&token);
        let max_amount = if eff.is_owner_role { i64::MAX / 2 } else { eff.max_void_minor };
        let max_bps = if eff.is_owner_role { 10_000 } else { eff.max_discount_bps };

        conn.execute(
            r#"
            INSERT INTO staff_approvals
              (token_hash, requester_staff_id, approver_staff_id, approver_name, approver_role_name,
               required_permission, max_amount_minor, max_bps, expires_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
            "#,
            params![
                token_hash,
                requester_staff_id,
                eff.staff_member_id,
                eff.name,
                eff.role_name,
                required_permission,
                max_amount,
                max_bps,
                now_ts + APPROVAL_TTL_SECS,
            ],
        )?;

        Ok(Some(serde_json::json!({
            "approval_token": token,
            "staff_member_id": eff.staff_member_id,
            "name": eff.name,
            "role_name": eff.role_name,
            "is_owner_role": eff.is_owner_role,
            "expires_at": now_ts + APPROVAL_TTL_SECS,
        })))
    }

    pub fn consume_staff_approval(
        &self,
        token: &str,
        required_permission: &str,
        amount_minor: Option<i64>,
        bps: Option<i64>,
        now_ts: i64,
    ) -> Option<ConsumedApproval> {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            return None;
        }
        let conn = self.conn();
        let token_hash = sha256_hex(trimmed);
        let (approver_name, approver_role_name, max_amount, max_bps): (String, String, i64, i64) =
            conn.query_row(
                r#"
                SELECT approver_name, approver_role_name, max_amount_minor, max_bps
                FROM staff_approvals
                WHERE token_hash = ?1
                  AND required_permission = ?2
                  AND used_at IS NULL
                  AND expires_at > ?3
                "#,
                params![token_hash, required_permission, now_ts],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .ok()??;
        if let Some(a) = amount_minor
            && a > max_amount
        {
            return None;
        }
        if let Some(b) = bps
            && b > max_bps
        {
            return None;
        }
        let updated = conn
            .execute(
                "UPDATE staff_approvals SET used_at = ?2 WHERE token_hash = ?1 AND used_at IS NULL",
                params![token_hash, now_ts],
            )
            .ok()?;
        if updated != 1 {
            return None;
        }
        Some(ConsumedApproval {
            approver_name,
            approver_role_name,
        })
    }

    pub fn active_staff_count(&self) -> i64 {
        let conn = self.conn();
        conn.query_row("SELECT COUNT(*) FROM staff_members WHERE is_active = 1", [], |r| r.get(0))
            .unwrap_or(0)
    }

    pub fn logout_staff_session(&self, token: &str) {
        let conn = self.conn();
        let token_hash = sha256_hex(token);
        let _ = conn.execute("DELETE FROM staff_sessions WHERE token_hash = ?1", params![token_hash]);
    }

    pub fn restore_staff_session(&self, token: &str, now_ts: i64) -> Option<serde_json::Value> {
        let eff = self.authenticate_staff_token(token, now_ts)?;
        Some(Self::build_session_payload(&eff, token.trim(), now_ts))
    }

    pub fn order_subtotal_minor(&self, order_id: &str) -> i64 {
        let conn = self.conn();
        conn.query_row(
            r#"
            SELECT COALESCE(SUM((unit_price_minor * quantity_thousandths + 500) / 1000), 0)
            FROM order_items
            WHERE order_id = ?1 AND is_complimentary = 0 AND is_discountable = 1 AND kitchen_status != 'VOID'
            "#,
            params![order_id],
            |r| r.get(0),
        )
        .unwrap_or(0)
    }

    pub fn order_item_void_amount_minor(&self, order_id: &str, order_item_id: &str, cancel_qty_th: i64) -> Option<i64> {
        let conn = self.conn();
        let unit: i64 = conn
            .query_row(
                "SELECT unit_price_minor FROM order_items WHERE id = ?1 AND order_id = ?2",
                params![order_item_id, order_id],
                |r| r.get(0),
            )
            .optional()
            .ok()??;
        Some(((unit as i128 * cancel_qty_th.max(0) as i128 + 500) / 1000) as i64)
    }

    pub fn invoice_has_been_printed(&self, invoice_id: &str) -> Option<bool> {
        let conn = self.conn();
        let printed_at: Option<i64> = conn
            .query_row(
                "SELECT original_printed_at FROM invoices WHERE id = ?1",
                params![invoice_id],
                |r| r.get(0),
            )
            .optional()
            .ok()??;
        Some(printed_at.is_some())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use argon2::password_hash::SaltString;
    use argon2::PasswordHasher;
    use rand::rngs::OsRng;

    fn hash_pw(pw: &str) -> String {
        let salt = SaltString::generate(&mut OsRng);
        Argon2::default()
            .hash_password(pw.as_bytes(), &salt)
            .unwrap()
            .to_string()
    }

    #[test]
    fn single_role_permissions_caps_owner_and_single_use_approvals() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-staff-test-{}", uuid::Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();
        let pw_hash = hash_pw("Secret123");
        let now = 1_800_000_000;

        db.save_staff_bundle(&serde_json::json!({
            "roles": [
                { "id": "r-own", "name": "Owner", "is_owner_role": true, "permissions": [], "max_discount_bps": 10000, "max_void_minor": 10000000 },
                { "id": "r-mgr", "name": "Manager", "is_owner_role": false, "permissions": ["pos.order", "pos.settle", "pos.void_item", "pos.discount"], "max_discount_bps": 5000, "max_void_minor": 50000 },
                { "id": "r-csh", "name": "Biller", "is_owner_role": false, "permissions": ["pos.order", "pos.settle", "pos.discount"], "max_discount_bps": 1000, "max_void_minor": 0 }
            ],
            "staff": [
                { "id": "s-own", "username": "owner", "full_name": "Aarav", "role_id": "r-own", "password_hash": pw_hash, "is_active": true, "version": 1 },
                { "id": "s-mgr", "username": "mgr", "full_name": "Priya", "role_id": "r-mgr", "password_hash": pw_hash, "is_active": true, "version": 1 },
                { "id": "s-csh", "username": "csh", "full_name": "Amit", "role_id": "r-csh", "password_hash": pw_hash, "is_active": true, "version": 1 }
            ]
        }))
        .unwrap();

        let login = db.login_staff_password("mgr", "Secret123", now).unwrap();
        let tok = login["token"].as_str().unwrap();
        let eff = db.authenticate_staff_token(tok, now).unwrap();
        assert_eq!(eff.role_name, "Manager");
        assert!(eff.has_permission("pos.void_item"));
        assert!(!eff.has_permission("pos.refund"));
        assert_eq!(eff.max_discount_bps, 5000);
        assert_eq!(eff.max_void_minor, 50000);

        let own_login = db.login_staff_password("owner", "Secret123", now).unwrap();
        let own_eff = db.authenticate_staff_token(own_login["token"].as_str().unwrap(), now).unwrap();
        assert!(own_eff.is_owner_role);
        assert!(own_eff.has_permission("pos.refund"));
        assert!(own_eff.has_permission("settings.manage"));

        assert!(db.create_staff_approval(Some("s-csh"), "csh", "Secret123", "pos.void_item", Some(1000), None, now).unwrap().is_none());
        assert!(db.create_staff_approval(Some("s-csh"), "csh", "Secret123", "pos.discount", None, Some(2000), now).unwrap().is_none());
        assert!(db.create_staff_approval(Some("s-csh"), "mgr", "Secret123", "pos.void_item", Some(60000), None, now).unwrap().is_none());

        let app = db.create_staff_approval(Some("s-csh"), "mgr", "Secret123", "pos.void_item", Some(25000), None, now).unwrap().unwrap();
        let atok = app["approval_token"].as_str().unwrap();
        assert!(db.consume_staff_approval(atok, "pos.refund", Some(25000), None, now).is_none());
        assert!(db.consume_staff_approval(atok, "pos.void_item", Some(25000), None, now).is_some());
        assert!(db.consume_staff_approval(atok, "pos.void_item", Some(25000), None, now).is_none());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
