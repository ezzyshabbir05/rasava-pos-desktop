use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::db::LocalDb;

impl LocalDb {
    pub(super) fn outbox_stats_inner(&self, conn: &Connection) -> Value {
        let pending: i64 = conn
            .query_row("SELECT COUNT(*) FROM sync_outbox WHERE status = 'PENDING'", [], |r| r.get(0))
            .unwrap_or(0);
        let synced: i64 = conn
            .query_row("SELECT COUNT(*) FROM sync_outbox WHERE status = 'SYNCED'", [], |r| r.get(0))
            .unwrap_or(0);
        let quarantined: i64 = conn
            .query_row("SELECT COUNT(*) FROM sync_outbox WHERE status = 'QUARANTINED'", [], |r| r.get(0))
            .unwrap_or(0);
        json!({ "pending": pending, "synced": synced, "quarantined": quarantined })
    }

    pub fn outbox_stats(&self) -> Value {
        let conn = self.conn();
        self.outbox_stats_inner(&conn)
    }

    pub fn outbox_pending_count(&self) -> i64 {
        let conn = self.conn();
        conn.query_row("SELECT COUNT(*) FROM sync_outbox WHERE status = 'PENDING'", [], |r| r.get(0))
            .unwrap_or(0)
    }

    pub fn pending_outbox_batch(&self, limit: i64) -> Vec<Value> {
        let conn = self.conn();
        let mut out = Vec::new();
        let mut corrupted = Vec::new();
        if let Ok(mut s) = conn.prepare(
            "SELECT event_id, event_type, payload_json, created_at FROM sync_outbox WHERE status = 'PENDING' ORDER BY seq_id ASC LIMIT ?1",
        )
            && let Ok(rows) = s.query_map(params![limit], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })
        {
            for row in rows.flatten() {
                let (eid, etype, raw, created_at) = row;
                match serde_json::from_str::<Value>(&raw) {
                    Ok(payload) => out.push(json!({
                        "event_id": eid,
                        "event_type": etype,
                        "event_version": 1,
                        "occurred_at": created_at,
                        "payload": payload,
                    })),
                    Err(err) => {
                        corrupted.push((eid, format!("Corrupted local outbox JSON: {err}")));
                    }
                }
            }
        }
        for (eid, msg) in corrupted {
            let _ = conn.execute(
                "UPDATE sync_outbox SET status = 'QUARANTINED', attempts = attempts + 1, last_error = ?2 WHERE event_id = ?1",
                params![eid, msg],
            );
        }
        out
    }

    pub fn mark_outbox_synced(&self, event_id: &str, now_ts: i64) {
        let conn = self.conn();
        if let Ok((etype, raw)) = conn.query_row(
            "SELECT event_type, payload_json FROM sync_outbox WHERE event_id = ?1",
            params![event_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        ) && etype == "STOCK_LEDGER_ENTRY"
            && let Ok(v) = serde_json::from_str::<Value>(&raw)
            && let Some(id) = v.get("id").and_then(|x| x.as_str())
        {
            let _ = conn.execute("UPDATE local_stock_ledger SET synced = 1 WHERE id = ?1", params![id]);
        }
        let _ = conn.execute(
            "UPDATE sync_outbox SET status = 'SYNCED', attempts = attempts + 1, synced_at = ?2, last_error = NULL WHERE event_id = ?1",
            params![event_id, now_ts],
        );
    }

    pub fn mark_outbox_quarantined(&self, event_id: &str, err: &str) {
        let conn = self.conn();
        if let Ok((etype, raw)) = conn.query_row(
            "SELECT event_type, payload_json FROM sync_outbox WHERE event_id = ?1",
            params![event_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        ) && etype == "STOCK_LEDGER_ENTRY"
            && let Ok(v) = serde_json::from_str::<Value>(&raw)
            && let Some(id) = v.get("id").and_then(|x| x.as_str())
        {
            // -1 marks quarantined so live stock calculation never stays stuck on un-syncable deltas forever.
            let _ = conn.execute("UPDATE local_stock_ledger SET synced = -1 WHERE id = ?1", params![id]);
        }
        let _ = conn.execute(
            "UPDATE sync_outbox SET status = 'QUARANTINED', attempts = attempts + 1, last_error = ?2 WHERE event_id = ?1",
            params![event_id, err],
        );
    }

    pub fn mark_outbox_deferred(&self, event_id: &str, err: &str) {
        let conn = self.conn();
        let _ = conn.execute(
            "UPDATE sync_outbox SET status = 'PENDING', attempts = attempts + 1, last_error = ?2 WHERE event_id = ?1",
            params![event_id, err],
        );
    }

    pub fn list_outbox_entries(&self, limit: i64) -> Vec<Value> {
        let conn = self.conn();
        conn.prepare(
            "SELECT seq_id, event_id, event_type, status, attempts, last_error, created_at, synced_at FROM sync_outbox ORDER BY seq_id DESC LIMIT ?1",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map(params![limit], |r| {
                Ok(json!({
                    "seq_id": r.get::<_, i64>(0)?,
                    "event_id": r.get::<_, String>(1)?,
                    "event_type": r.get::<_, String>(2)?,
                    "status": r.get::<_, String>(3)?,
                    "attempts": r.get::<_, i64>(4)?,
                    "last_error": r.get::<_, Option<String>>(5)?,
                    "created_at": r.get::<_, i64>(6)?,
                    "synced_at": r.get::<_, Option<i64>>(7)?,
                }))
            })
            .ok()
            .map(|rows| rows.filter_map(|x| x.ok()).collect())
        })
        .unwrap_or_default()
    }
}
