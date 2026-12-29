use anyhow::{anyhow, Result};
use rusqlite::params;
use serde_json::{json, Value};

use super::{load_customer_snapshot_tx, UpsertBookingInput, UpsertCustomerInput};
use crate::db::{enqueue_outbox_tx, new_uuid, LocalDb};

impl LocalDb {
    pub fn list_customers(&self) -> Vec<Value> {
        let conn = self.conn();
        conn.prepare(
            "SELECT id, display_name, phone, email, gstin, credit_limit_minor, credit_balance_minor, is_credit_allowed, is_blocked, notes, updated_at FROM customers ORDER BY display_name ASC",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "display_name": r.get::<_, String>(1)?,
                    "phone": r.get::<_, String>(2)?,
                    "email": r.get::<_, Option<String>>(3)?,
                    "gstin": r.get::<_, Option<String>>(4)?,
                    "credit_limit_minor": r.get::<_, i64>(5)?,
                    "credit_balance_minor": r.get::<_, i64>(6)?,
                    "is_credit_allowed": r.get::<_, i64>(7)? != 0,
                    "is_blocked": r.get::<_, i64>(8)? != 0,
                    "notes": r.get::<_, String>(9)?,
                    "updated_at": r.get::<_, i64>(10)?,
                }))
            })
            .ok()
            .map(|rows| rows.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default()
    }

    pub fn upsert_customer(&self, input: &UpsertCustomerInput<'_>) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let id = input.id.map(str::to_string).unwrap_or_else(new_uuid);
        let prev_bal: i64 = tx
            .query_row("SELECT credit_balance_minor FROM customers WHERE id = ?1", params![id], |r| r.get(0))
            .unwrap_or(0);
        tx.execute(
            r#"
            INSERT INTO customers (id, display_name, phone, email, gstin, credit_limit_minor, credit_balance_minor, is_credit_allowed, is_blocked, notes, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
            ON CONFLICT(id) DO UPDATE SET
              display_name = excluded.display_name, phone = excluded.phone, email = excluded.email,
              gstin = excluded.gstin, credit_limit_minor = excluded.credit_limit_minor,
              is_credit_allowed = excluded.is_credit_allowed, is_blocked = excluded.is_blocked,
              notes = excluded.notes, updated_at = excluded.updated_at
            "#,
            params![
                id, input.display_name.trim(), input.phone.trim(), input.email, input.gstin,
                input.credit_limit_minor.max(0), prev_bal, i64::from(input.is_credit_allowed),
                i64::from(input.is_blocked), input.notes.trim(), input.now_ts,
            ],
        )?;
        let out = load_customer_snapshot_tx(&tx, &id)?;
        enqueue_outbox_tx(&tx, "CUSTOMER_UPSERT", &out, input.now_ts)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn get_customer_ledger(&self, customer_id: &str) -> Vec<Value> {
        let conn = self.conn();
        conn.prepare(
            "SELECT id, entry_type, amount_minor, reference_id, notes, created_by_name, created_at FROM customer_ledger_entries WHERE customer_id = ?1 ORDER BY created_at DESC LIMIT 200",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map(params![customer_id], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "entry_type": r.get::<_, String>(1)?,
                    "amount_minor": r.get::<_, i64>(2)?,
                    "reference_id": r.get::<_, Option<String>>(3)?,
                    "notes": r.get::<_, String>(4)?,
                    "created_by_name": r.get::<_, String>(5)?,
                    "created_at": r.get::<_, i64>(6)?,
                }))
            })
            .ok()
            .map(|rows| rows.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default()
    }

    pub fn add_customer_payment(&self, customer_id: &str, amount_minor: i64, notes: &str, actor: &str, now_ts: i64) -> Result<Value> {
        if amount_minor <= 0 {
            return Err(anyhow!("Payment amount must be positive"));
        }
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let bal: i64 = tx
            .query_row("SELECT credit_balance_minor FROM customers WHERE id = ?1", params![customer_id], |r| r.get(0))
            .map_err(|_| anyhow!("Customer not found"))?;
        let next_bal = bal - amount_minor;
        tx.execute("UPDATE customers SET credit_balance_minor = ?2, updated_at = ?3 WHERE id = ?1", params![customer_id, next_bal, now_ts])?;
        let entry_id = new_uuid();
        tx.execute(
            "INSERT INTO customer_ledger_entries (id, customer_id, entry_type, amount_minor, notes, created_by_name, created_at) VALUES (?1, ?2, 'CREDIT_PAYMENT', ?3, ?4, ?5, ?6)",
            params![entry_id, customer_id, amount_minor, notes.trim(), actor, now_ts],
        )?;
        let cust_snap = load_customer_snapshot_tx(&tx, customer_id)?;
        enqueue_outbox_tx(&tx, "CUSTOMER_UPSERT", &cust_snap, now_ts)?;
        enqueue_outbox_tx(
            &tx,
            "CUSTOMER_LEDGER_ENTRY",
            &json!({
                "id": entry_id, "customer_id": customer_id, "entry_type": "CREDIT_PAYMENT",
                "amount_minor": amount_minor, "notes": notes.trim(), "created_by_name": actor, "created_at": now_ts,
            }),
            now_ts,
        )?;
        tx.commit()?;
        Ok(json!({ "ok": true, "credit_balance_minor": next_bal }))
    }

    pub fn list_reservations(&self) -> Vec<Value> {
        let conn = self.conn();
        conn.prepare(
            "SELECT id, guest_name, guest_phone, party_size, reserved_for, table_id, status, notes, created_at FROM reservations ORDER BY reserved_for DESC LIMIT 150",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "guest_name": r.get::<_, String>(1)?,
                    "guest_phone": r.get::<_, String>(2)?,
                    "party_size": r.get::<_, i64>(3)?,
                    "reserved_for": r.get::<_, i64>(4)?,
                    "table_id": r.get::<_, Option<String>>(5)?,
                    "status": r.get::<_, String>(6)?,
                    "notes": r.get::<_, String>(7)?,
                    "created_at": r.get::<_, i64>(8)?,
                }))
            })
            .ok()
            .map(|rows| rows.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default()
    }

    pub fn upsert_reservation(&self, input: &UpsertBookingInput<'_>) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let id = input.id.map(str::to_string).unwrap_or_else(new_uuid);
        let status = input.status.unwrap_or("BOOKED").to_ascii_uppercase();
        tx.execute(
            r#"
            INSERT INTO reservations (id, guest_name, guest_phone, party_size, reserved_for, table_id, status, notes, created_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
            ON CONFLICT(id) DO UPDATE SET
              guest_name = excluded.guest_name, guest_phone = excluded.guest_phone,
              party_size = excluded.party_size, reserved_for = excluded.reserved_for,
              table_id = excluded.table_id, status = excluded.status, notes = excluded.notes, updated_at = excluded.updated_at
            "#,
            params![id, input.guest_name.trim(), input.guest_phone.trim(), input.party_size.max(1), input.reserved_for_or_wait, input.table_id, status, input.notes.trim(), input.now_ts],
        )?;
        let out = json!({
            "id": id, "guest_name": input.guest_name.trim(), "guest_phone": input.guest_phone.trim(),
            "party_size": input.party_size.max(1), "reserved_for": input.reserved_for_or_wait,
            "table_id": input.table_id, "status": status, "notes": input.notes.trim(),
        });
        enqueue_outbox_tx(&tx, "RESERVATION_UPSERT", &out, input.now_ts)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn update_reservation_status(&self, id: &str, status: &str, table_id: Option<&str>, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let next = status.to_ascii_uppercase();
        tx.execute(
            "UPDATE reservations SET status = ?2, table_id = COALESCE(?3, table_id), updated_at = ?4 WHERE id = ?1",
            params![id, next, table_id, now_ts],
        )?;
        let out = tx.query_row(
            "SELECT guest_name, guest_phone, party_size, reserved_for, table_id, status, notes FROM reservations WHERE id = ?1",
            params![id],
            |r| Ok(json!({ "id": id, "guest_name": r.get::<_, String>(0)?, "guest_phone": r.get::<_, String>(1)?, "party_size": r.get::<_, i64>(2)?, "reserved_for": r.get::<_, i64>(3)?, "table_id": r.get::<_, Option<String>>(4)?, "status": r.get::<_, String>(5)?, "notes": r.get::<_, String>(6)? })),
        )?;
        if next == "SEATED"
            && let Some(tid) = out.get("table_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty())
        {
            tx.execute(
                r#"
                INSERT INTO table_sessions (table_id, guest_name, guest_phone, party_size, notes, seated_at, updated_at)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
                ON CONFLICT(table_id) DO UPDATE SET
                  guest_name = excluded.guest_name,
                  guest_phone = excluded.guest_phone,
                  party_size = excluded.party_size,
                  notes = excluded.notes,
                  updated_at = excluded.updated_at
                "#,
                params![
                    tid,
                    out.get("guest_name").and_then(|v| v.as_str()).unwrap_or(""),
                    out.get("guest_phone").and_then(|v| v.as_str()).unwrap_or(""),
                    out.get("party_size").and_then(|v| v.as_i64()).unwrap_or(2).clamp(1, 50),
                    out.get("notes").and_then(|v| v.as_str()).unwrap_or(""),
                    now_ts,
                ],
            )?;
        }
        enqueue_outbox_tx(&tx, "RESERVATION_UPSERT", &out, now_ts)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn list_waitlist(&self) -> Vec<Value> {
        let conn = self.conn();
        conn.prepare(
            "SELECT id, guest_name, guest_phone, party_size, quoted_wait_minutes, table_id, status, notes, created_at FROM waitlist_entries ORDER BY created_at DESC LIMIT 150",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "guest_name": r.get::<_, String>(1)?,
                    "guest_phone": r.get::<_, String>(2)?,
                    "party_size": r.get::<_, i64>(3)?,
                    "quoted_wait_minutes": r.get::<_, i64>(4)?,
                    "table_id": r.get::<_, Option<String>>(5)?,
                    "status": r.get::<_, String>(6)?,
                    "notes": r.get::<_, String>(7)?,
                    "created_at": r.get::<_, i64>(8)?,
                }))
            })
            .ok()
            .map(|rows| rows.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default()
    }

    pub fn upsert_waitlist(&self, input: &UpsertBookingInput<'_>) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let id = input.id.map(str::to_string).unwrap_or_else(new_uuid);
        let status = input.status.unwrap_or("WAITING").to_ascii_uppercase();
        tx.execute(
            r#"
            INSERT INTO waitlist_entries (id, guest_name, guest_phone, party_size, quoted_wait_minutes, table_id, status, notes, created_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
            ON CONFLICT(id) DO UPDATE SET
              guest_name = excluded.guest_name, guest_phone = excluded.guest_phone,
              party_size = excluded.party_size, quoted_wait_minutes = excluded.quoted_wait_minutes,
              table_id = excluded.table_id, status = excluded.status, notes = excluded.notes, updated_at = excluded.updated_at
            "#,
            params![id, input.guest_name.trim(), input.guest_phone.trim(), input.party_size.max(1), input.reserved_for_or_wait.max(0), input.table_id, status, input.notes.trim(), input.now_ts],
        )?;
        let out = json!({
            "id": id, "guest_name": input.guest_name.trim(), "guest_phone": input.guest_phone.trim(),
            "party_size": input.party_size.max(1), "quoted_wait_minutes": input.reserved_for_or_wait.max(0),
            "table_id": input.table_id, "status": status, "notes": input.notes.trim(),
        });
        enqueue_outbox_tx(&tx, "WAITLIST_UPSERT", &out, input.now_ts)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn update_waitlist_status(&self, id: &str, status: &str, table_id: Option<&str>, now_ts: i64) -> Result<Value> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let next = status.to_ascii_uppercase();
        tx.execute(
            "UPDATE waitlist_entries SET status = ?2, table_id = COALESCE(?3, table_id), updated_at = ?4 WHERE id = ?1",
            params![id, next, table_id, now_ts],
        )?;
        let out = tx.query_row(
            "SELECT guest_name, guest_phone, party_size, quoted_wait_minutes, table_id, status, notes FROM waitlist_entries WHERE id = ?1",
            params![id],
            |r| Ok(json!({ "id": id, "guest_name": r.get::<_, String>(0)?, "guest_phone": r.get::<_, String>(1)?, "party_size": r.get::<_, i64>(2)?, "quoted_wait_minutes": r.get::<_, i64>(3)?, "table_id": r.get::<_, Option<String>>(4)?, "status": r.get::<_, String>(5)?, "notes": r.get::<_, String>(6)? })),
        )?;
        if next == "SEATED"
            && let Some(tid) = out.get("table_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty())
        {
            tx.execute(
                r#"
                INSERT INTO table_sessions (table_id, guest_name, guest_phone, party_size, notes, seated_at, updated_at)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
                ON CONFLICT(table_id) DO UPDATE SET
                  guest_name = excluded.guest_name,
                  guest_phone = excluded.guest_phone,
                  party_size = excluded.party_size,
                  notes = excluded.notes,
                  updated_at = excluded.updated_at
                "#,
                params![
                    tid,
                    out.get("guest_name").and_then(|v| v.as_str()).unwrap_or(""),
                    out.get("guest_phone").and_then(|v| v.as_str()).unwrap_or(""),
                    out.get("party_size").and_then(|v| v.as_i64()).unwrap_or(2).clamp(1, 50),
                    out.get("notes").and_then(|v| v.as_str()).unwrap_or(""),
                    now_ts,
                ],
            )?;
        }
        enqueue_outbox_tx(&tx, "WAITLIST_UPSERT", &out, now_ts)?;
        tx.commit()?;
        Ok(out)
    }
}
