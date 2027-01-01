'use strict';

const { parseJsonSafe } = require('../../utils.cjs');

function outboxStatsInner(conn) {
  const pending = Number(conn.prepare("SELECT COUNT(*) AS c FROM sync_outbox WHERE status = 'PENDING'").get()?.c) || 0;
  const synced = Number(conn.prepare("SELECT COUNT(*) AS c FROM sync_outbox WHERE status = 'SYNCED'").get()?.c) || 0;
  const quarantined = Number(conn.prepare("SELECT COUNT(*) AS c FROM sync_outbox WHERE status = 'QUARANTINED'").get()?.c) || 0;
  return { pending, synced, quarantined };
}

function attachOutboxMethods(LocalDb) {
  const p = LocalDb.prototype;

  p.outboxStats = function outboxStats() {
    return outboxStatsInner(this.conn);
  };

  p.outboxPendingCount = function outboxPendingCount() {
    return Number(this.conn.prepare("SELECT COUNT(*) AS c FROM sync_outbox WHERE status = 'PENDING'").get()?.c) || 0;
  };

  p.pendingOutboxBatch = function pendingOutboxBatch(limit = 50) {
    const rows = this.conn.prepare(
      "SELECT event_id, event_type, payload_json, created_at FROM sync_outbox WHERE status = 'PENDING' ORDER BY seq_id ASC LIMIT ?",
    ).all(limit);
    const out = [];
    for (const r of rows) {
      try {
        const payload = JSON.parse(r.payload_json);
        out.push({
          event_id: r.event_id,
          event_type: r.event_type,
          event_version: 1,
          occurred_at: r.created_at,
          payload,
        });
      } catch (err) {
        this.conn.prepare(
          "UPDATE sync_outbox SET status = 'QUARANTINED', attempts = attempts + 1, last_error = ? WHERE event_id = ?",
        ).run(`Corrupted local outbox JSON: ${err.message}`, r.event_id);
      }
    }
    return out;
  };

  p.markOutboxSynced = function markOutboxSynced(eventId, nowTs) {
    const row = this.conn.prepare('SELECT event_type, payload_json FROM sync_outbox WHERE event_id = ?').get(eventId);
    if (row && row.event_type === 'STOCK_LEDGER_ENTRY') {
      const v = parseJsonSafe(row.payload_json, null);
      if (v && v.id) {
        this.conn.prepare('UPDATE local_stock_ledger SET synced = 1 WHERE id = ?').run(v.id);
      }
    }
    this.conn.prepare(
      "UPDATE sync_outbox SET status = 'SYNCED', attempts = attempts + 1, synced_at = ?, last_error = NULL WHERE event_id = ?",
    ).run(nowTs, eventId);
  };

  p.markOutboxQuarantined = function markOutboxQuarantined(eventId, err) {
    const row = this.conn.prepare('SELECT event_type, payload_json FROM sync_outbox WHERE event_id = ?').get(eventId);
    if (row && row.event_type === 'STOCK_LEDGER_ENTRY') {
      const v = parseJsonSafe(row.payload_json, null);
      if (v && v.id) {
        this.conn.prepare('UPDATE local_stock_ledger SET synced = -1 WHERE id = ?').run(v.id);
      }
    }
    this.conn.prepare(
      "UPDATE sync_outbox SET status = 'QUARANTINED', attempts = attempts + 1, last_error = ? WHERE event_id = ?",
    ).run(String(err || ''), eventId);
  };

  p.markOutboxDeferred = function markOutboxDeferred(eventId, err) {
    this.conn.prepare(
      "UPDATE sync_outbox SET status = 'PENDING', attempts = attempts + 1, last_error = ? WHERE event_id = ?",
    ).run(String(err || ''), eventId);
  };

  p.listOutboxEntries = function listOutboxEntries(limit = 100) {
    return this.conn.prepare(
      'SELECT seq_id, event_id, event_type, status, attempts, last_error, created_at, synced_at FROM sync_outbox ORDER BY seq_id DESC LIMIT ?',
    ).all(limit);
  };
}

attachOutboxMethods.outboxStatsInner = outboxStatsInner;

module.exports = attachOutboxMethods;
