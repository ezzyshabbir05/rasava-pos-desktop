use anyhow::Result;
use argon2::password_hash::{PasswordHash, PasswordVerifier};
use argon2::Argon2;
use rusqlite::{params, Connection, OptionalExtension};

use super::{sha256_hex, LocalDb};

impl LocalDb {
    pub fn save_staff_bundle(&self, bundle: &serde_json::Value) -> Result<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        tx.execute_batch("PRAGMA defer_foreign_keys = ON;")?;
        if bundle.get("staff").and_then(|v| v.as_array()).is_some() {
            tx.execute("DELETE FROM staff_members", [])?;
        }
        if bundle.get("roles").and_then(|v| v.as_array()).is_some() {
            tx.execute("DELETE FROM staff_roles", [])?;
        }
        if let Some(roles) = bundle.get("roles").and_then(|v| v.as_array()) {
            for r in roles {
                let id = r.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let name = r.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || name.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO staff_roles (id, name, description, is_super_role, permissions, max_discount_bps, max_void_minor) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        id,
                        name,
                        r.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                        i64::from(r.get("is_super_role").and_then(|v| v.as_bool()).unwrap_or(false)),
                        r.get("permissions").map(|v| v.to_string()).unwrap_or_else(|| "[]".into()),
                        r.get("max_discount_bps").and_then(|v| v.as_i64()).unwrap_or(0),
                        r.get("max_void_minor").and_then(|v| v.as_i64()).unwrap_or(0),
                    ],
                )?;
            }
        }
        if let Some(staff) = bundle.get("staff").and_then(|v| v.as_array()) {
            for s in staff {
                let id = s.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let username = s.get("username").and_then(|v| v.as_str()).unwrap_or("");
                let password_hash = s.get("password_hash").and_then(|v| v.as_str()).unwrap_or("");
                if id.is_empty() || username.is_empty() || password_hash.is_empty() {
                    continue;
                }
                tx.execute(
                    "INSERT INTO staff_members (id, username, full_name, role_id, password_hash, permission_overrides, is_active, version) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        id,
                        username,
                        s.get("full_name").and_then(|v| v.as_str()).unwrap_or(username),
                        s.get("role_id").and_then(|v| v.as_str()).unwrap_or(""),
                        password_hash,
                        s.get("permission_overrides").map(|v| v.to_string()).unwrap_or_else(|| "[]".into()),
                        i64::from(s.get("is_active").and_then(|v| v.as_bool()).unwrap_or(true)),
                        s.get("version").and_then(|v| v.as_i64()).unwrap_or(1),
                    ],
                )?;
            }
            // Immediately invalidate local sessions for removed or deactivated staff accounts.
            tx.execute(
                "DELETE FROM staff_sessions WHERE staff_member_id NOT IN (SELECT id FROM staff_members WHERE is_active = 1)",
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

    fn build_staff_session_json(
        conn: &Connection,
        staff_id: &str,
        token: &str,
        now_ts: i64,
    ) -> Result<serde_json::Value> {
        let row: (String, String, String, String, i64, String, i64, i64) = conn.query_row(
            r#"
            SELECT s.username, s.full_name, s.role_id, r.name, r.is_super_role,
                   r.permissions, r.max_discount_bps, r.max_void_minor
            FROM staff_members s
            JOIN staff_roles r ON r.id = s.role_id
            WHERE s.id = ?1
            "#,
            params![staff_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)),
        )?;
        let permissions: serde_json::Value =
            serde_json::from_str(&row.5).unwrap_or_else(|_| serde_json::json!([]));
        Ok(serde_json::json!({
            "token": token,
            "staff_member_id": staff_id,
            "username": row.0,
            "name": row.1,
            "role_id": row.2,
            "role_name": row.3,
            "is_super_role": row.4 != 0,
            "permissions": permissions,
            "max_discount_bps": row.6,
            "max_void_minor": row.7,
            "logged_in_at": now_ts,
        }))
    }

    pub fn login_staff_password(&self, username: &str, password: &str, now_ts: i64) -> Option<serde_json::Value> {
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
        let token = format!("rst_{}", uuid::Uuid::now_v7().simple());
        let token_hash = sha256_hex(&token);
        let _ = conn.execute(
            "INSERT INTO staff_sessions (token_hash, staff_member_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)",
            params![token_hash, staff_id, now_ts, now_ts + 12 * 3600],
        );
        Self::build_staff_session_json(&conn, &staff_id, &token, now_ts).ok()
    }

    /// O(1) indexed lookup + Argon2 verification for manager override approvals.
    pub fn verify_staff_approval(
        &self,
        username: &str,
        password: &str,
        required_perm: Option<&str>,
    ) -> Option<serde_json::Value> {
        let conn = self.conn();
        let row: Option<(String, String, String, i64, String, String)> = conn
            .query_row(
                r#"
                SELECT s.id, s.full_name, r.name, r.is_super_role, r.permissions, s.password_hash
                FROM staff_members s
                JOIN staff_roles r ON r.id = s.role_id
                WHERE lower(s.username) = lower(?1) AND s.is_active = 1
                "#,
                params![username.trim()],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .optional()
            .ok()?;
        let (id, full_name, role_name, is_super, perms_raw, pw_hash) = row?;
        if !Self::verify_argon2(password, &pw_hash) {
            return None;
        }
        if let Some(req) = required_perm {
            let perms: Vec<String> = serde_json::from_str(&perms_raw).unwrap_or_default();
            let allowed = is_super != 0 || perms.iter().any(|p| p == "*" || p == req);
            if !allowed {
                return None;
            }
        }
        Some(serde_json::json!({
            "staff_member_id": id,
            "name": full_name,
            "role_name": role_name,
            "is_super_role": is_super != 0,
        }))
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

    /// Re-validates an opaque session token against `staff_sessions` (expiry + active account)
    /// and returns a fresh session payload with up-to-date role and permissions.
    pub fn restore_staff_session(&self, token: &str, now_ts: i64) -> Option<serde_json::Value> {
        let conn = self.conn();
        let token_hash = sha256_hex(token.trim());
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
        Self::build_staff_session_json(&conn, &staff_id, token.trim(), now_ts).ok()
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
    fn verifies_password_login_and_manager_approval_permissions() {
        let tmp_dir = std::env::temp_dir().join(format!("rasava-staff-test-{}", uuid::Uuid::now_v7()));
        let db = LocalDb::open(&tmp_dir.join("local.sqlite")).unwrap();
        let pw_hash = hash_pw("Secret123");

        db.save_staff_bundle(&serde_json::json!({
            "roles": [
                { "id": "r-mgr", "name": "Manager", "is_super_role": false, "permissions": ["pos.void_item"] },
                { "id": "r-csh", "name": "Cashier", "is_super_role": false, "permissions": ["pos.bill"] }
            ],
            "staff": [
                { "id": "s-mgr", "username": "mgr", "full_name": "Priya", "role_id": "r-mgr", "password_hash": pw_hash, "is_active": true, "version": 1 },
                { "id": "s-csh", "username": "csh", "full_name": "Amit", "role_id": "r-csh", "password_hash": pw_hash, "is_active": true, "version": 1 }
            ]
        }))
        .unwrap();

        assert!(db.login_staff_password("mgr", "Secret123", 1_800_000_000).is_some());
        assert!(db.login_staff_password("mgr", "Wrong", 1_800_000_000).is_none());
        assert!(db.verify_staff_approval("mgr", "Secret123", Some("pos.void_item")).is_some());
        assert!(db.verify_staff_approval("csh", "Secret123", Some("pos.void_item")).is_none());
        assert!(db.verify_staff_approval("mgr", "Wrong", Some("pos.void_item")).is_none());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
