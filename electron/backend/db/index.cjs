'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const migrations = require('./migrations.cjs');
const { newUuid, unixNow, formatUtcCompact } = require('../utils.cjs');

function enqueueOutboxTx(conn, eventType, payload, nowTs) {
  conn.prepare(
    "INSERT INTO sync_outbox (event_id, event_type, payload_json, status, attempts, created_at) VALUES (?, ?, ?, 'PENDING', 0, ?)",
  ).run(newUuid(), eventType, JSON.stringify(payload), nowTs);
}

class LocalDb {
  constructor(dbPath, appVersion = '0.1.0') {
    this.path = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.conn = new DatabaseSync(dbPath);
    const report = migrations.runMigrations(this.conn, dbPath, appVersion);
    this.conn.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -16000;
      PRAGMA wal_autocheckpoint = 1000;
    `);
    this._txDepth = 0;
    console.info(
      `SQLite local DB initialized (v${report.fromVersion} -> v${report.toVersion}, pendingFullResync=${report.pendingFullResync})`,
    );
  }

  close() {
    try {
      this.checkpointWal();
    } catch {
      // ignore
    }
    try {
      this.conn.close();
    } catch {
      // ignore
    }
  }

  withTx(fn) {
    const isOuter = this._txDepth === 0;
    const sp = `sp_${this._txDepth}`;
    this._txDepth += 1;
    if (isOuter) this.conn.exec('BEGIN IMMEDIATE;');
    else this.conn.exec(`SAVEPOINT ${sp};`);
    try {
      const result = fn(this.conn);
      if (isOuter) this.conn.exec('COMMIT;');
      else this.conn.exec(`RELEASE SAVEPOINT ${sp};`);
      return result;
    } catch (err) {
      try {
        if (isOuter) this.conn.exec('ROLLBACK;');
        else this.conn.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`);
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      this._txDepth -= 1;
    }
  }

  isPendingFullResync() {
    return migrations.getMeta(this.conn, 'pending_full_resync') === '1';
  }

  clearPendingFullResync() {
    migrations.setMeta(this.conn, 'pending_full_resync', '0');
  }

  schemaVersion() {
    const row = this.conn.prepare('PRAGMA user_version;').get();
    return row ? Number(Object.values(row)[0]) || 0 : 0;
  }

  addSyncLog(eventType, status, message, createdAt = unixNow()) {
    this.conn.prepare(
      'INSERT INTO sync_logs (event_type, status, message, created_at) VALUES (?, ?, ?, ?)',
    ).run(eventType, status, message, createdAt);
    this.conn.exec(
      'DELETE FROM sync_logs WHERE id NOT IN (SELECT id FROM sync_logs ORDER BY id DESC LIMIT 500)',
    );
  }

  listSyncLogs(limit = 50) {
    return this.conn.prepare(
      'SELECT id, event_type, status, message, created_at FROM sync_logs ORDER BY id DESC LIMIT ?',
    ).all(limit);
  }

  quickCheck() {
    try {
      const row = this.conn.prepare('PRAGMA quick_check(1);').get();
      return row ? String(Object.values(row)[0]) : 'unknown';
    } catch (err) {
      return `error: ${err.message}`;
    }
  }

  checkpointWal() {
    try {
      this.conn.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // ignore
    }
  }

  pruneStaleRecords(nowTs = unixNow()) {
    const outbox = this.conn.prepare(
      "DELETE FROM sync_outbox WHERE status = 'SYNCED' AND synced_at IS NOT NULL AND synced_at < ?",
    ).run(nowTs - 30 * 86400).changes;
    const prints = this.conn.prepare(
      "DELETE FROM print_jobs WHERE status = 'PRINTED' AND printed_at IS NOT NULL AND printed_at < ?",
    ).run(nowTs - 14 * 86400).changes;
    const sessions = this.conn.prepare('DELETE FROM staff_sessions WHERE expires_at < ?').run(nowTs).changes;
    this.conn.prepare('DELETE FROM lan_idempotency_keys WHERE created_at < ?').run(nowTs - 86400);
    return { outbox: Number(outbox) || 0, prints: Number(prints) || 0, sessions: Number(sessions) || 0 };
  }

  maybeVacuum() {
    const pc = Number(Object.values(this.conn.prepare('PRAGMA page_count;').get() || {})[0]) || 0;
    const fc = Number(Object.values(this.conn.prepare('PRAGMA freelist_count;').get() || {})[0]) || 0;
    const ps = Number(Object.values(this.conn.prepare('PRAGMA page_size;').get() || {})[0]) || 4096;
    if (pc * ps > 1024 * 1024 && fc * 4 >= pc) {
      try {
        this.conn.exec('VACUUM;');
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  createBackup(backupDir, keepCount = 7) {
    fs.mkdirSync(backupDir, { recursive: true });
    const now = new Date();
    const fileName = `rasava-backup-${formatUtcCompact(now).dash}.sqlite`;
    const dest = path.join(backupDir, fileName);
    const escaped = dest.replace(/'/g, "''");
    this.conn.exec(`VACUUM INTO '${escaped}';`);
    const sizeBytes = fs.statSync(dest).size;

    const files = fs
      .readdirSync(backupDir)
      .filter((n) => n.startsWith('rasava-backup-') && n.endsWith('.sqlite'))
      .sort();
    while (files.length > keepCount) {
      const oldest = files.shift();
      try { fs.unlinkSync(path.join(backupDir, oldest)); } catch { /* ignore */ }
    }
    return { file_name: fileName, size_bytes: sizeBytes, created_at: Math.floor(now.getTime() / 1000) };
  }

  latestBackupInfo(backupDir) {
    try {
      if (!fs.existsSync(backupDir)) return null;
      const files = fs
        .readdirSync(backupDir)
        .filter((n) => n.startsWith('rasava-backup-') && n.endsWith('.sqlite'))
        .sort();
      if (!files.length) return null;
      const latest = files[files.length - 1];
      const st = fs.statSync(path.join(backupDir, latest));
      return {
        file_name: latest,
        size_bytes: st.size,
        created_at: Math.floor(st.mtimeMs / 1000),
      };
    } catch {
      return null;
    }
  }

  wipePairing() {
    const tables = this.conn
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => String(r.name))
      .filter((n) => n !== 'schema_migrations' && n !== 'meta' && n !== 'sync_logs');
    this.withTx((tx) => {
      tx.exec('PRAGMA defer_foreign_keys = ON;');
      for (const t of tables) {
        tx.exec(`DELETE FROM "${t}"`);
      }
    });
  }

  fileSizeBytes() {
    try {
      return fs.statSync(this.path).size;
    } catch {
      return 0;
    }
  }

  journalMode() {
    try {
      const row = this.conn.prepare('PRAGMA journal_mode;').get();
      return row ? String(Object.values(row)[0]) : 'unknown';
    } catch {
      return 'unknown';
    }
  }
}

// Attach domain DAO mixins
require('./identity.cjs')(LocalDb);
require('./catalog.cjs')(LocalDb);
require('./staff.cjs')(LocalDb);
require('./inventory.cjs')(LocalDb);
require('./ops.cjs')(LocalDb);
require('./pos/index.cjs')(LocalDb);

module.exports = { LocalDb, enqueueOutboxTx };
