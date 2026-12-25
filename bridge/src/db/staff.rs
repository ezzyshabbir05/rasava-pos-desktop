use anyhow::Result;
use argon2::password_hash::{PasswordHash, PasswordVerifier};
use argon2::Argon2;
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};

use super::LocalDb;

impl LocalDb {
    pub fn save_staff_bundle(&self, bundle: &serde_json::Value) -> Result<()> {
        let mut conn = self.conn();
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
        let conn = self.conn();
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
        let conn = self.conn();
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
        let conn = self.conn();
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
        let conn = self.conn();
        conn.query_row("SELECT COUNT(*) FROM staff_profiles WHERE is_active = 1", [], |r| r.get(0))
            .unwrap_or(0)
    }

    pub fn logout_staff_session(&self, token: &str) {
        let conn = self.conn();
        let token_hash = Self::sha256_hex(token);
        let _ = conn.execute("DELETE FROM staff_sessions WHERE token_hash = ?1", params![token_hash]);
    }
}
