use anyhow::{bail, Result};
use chrono::Utc;
use rusqlite::{params, Connection};
use std::path::Path;

use crate::db::sha256_hex;
use crate::protocol::{LATEST_SCHEMA_VERSION, PROTOCOL_VERSION};

const BASELINE_SQL: &str = include_str!("schema.sql");

struct Migration {
    version: i64,
    name: &'static str,
    run: fn(&mut Connection) -> Result<()>,
    checksum_seed: &'static str,
}

const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "baseline_schema",
        run: migrate_v1_baseline,
        checksum_seed: BASELINE_SQL,
    },
    Migration {
        version: 2,
        name: "versioning_lan_idempotency_and_quarantine",
        run: migrate_v2_versioning_and_fixes,
        checksum_seed: "v2:lan_clients_versions+lan_idempotency_keys+pending_avail_attempts+recipes_addon_option+stock_ledger_quarantine",
    },
];

#[derive(Debug)]
pub struct MigrationReport {
    pub from_version: i64,
    pub to_version: i64,
    pub pending_full_resync: bool,
}

fn ensure_meta_tables(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version    INTEGER PRIMARY KEY,
          name       TEXT NOT NULL,
          checksum   TEXT NOT NULL,
          applied_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        "#,
    )?;
    Ok(())
}

fn column_exists(conn: &Connection, table: &str, col: &str) -> Result<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(1)?;
        if name.eq_ignore_ascii_case(col) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn add_column_if_missing(conn: &Connection, table: &str, col: &str, ddl_type: &str) -> Result<()> {
    if !column_exists(conn, table, col)? {
        conn.execute(&format!("ALTER TABLE {table} ADD COLUMN {col} {ddl_type}"), [])?;
    }
    Ok(())
}

fn migrate_v1_baseline(conn: &mut Connection) -> Result<()> {
    conn.execute_batch(BASELINE_SQL)?;
    Ok(())
}

fn migrate_v2_versioning_and_fixes(conn: &mut Connection) -> Result<()> {
    // 1. Track Secondary terminal versions & compatibility status on LAN hub
    add_column_if_missing(conn, "lan_clients", "app_version", "TEXT")?;
    add_column_if_missing(conn, "lan_clients", "protocol_version", "INTEGER")?;
    add_column_if_missing(conn, "lan_clients", "last_compat_status", "TEXT")?;

    // 2. Track retry/error state for offline menu availability queue (no head-of-line stall)
    add_column_if_missing(conn, "pending_availability_updates", "attempts", "INTEGER NOT NULL DEFAULT 0")?;
    add_column_if_missing(conn, "pending_availability_updates", "last_error", "TEXT")?;

    // 3. Real SQLite backing for `lan_idempotency_v1`
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS lan_idempotency_keys (
          idempotency_key TEXT NOT NULL,
          lan_client_id   TEXT NOT NULL,
          method          TEXT NOT NULL,
          path            TEXT NOT NULL,
          status_code     INTEGER NOT NULL,
          response_body   TEXT NOT NULL,
          created_at      INTEGER NOT NULL,
          PRIMARY KEY (lan_client_id, idempotency_key)
        );
        CREATE INDEX IF NOT EXISTS idx_lan_idem_created ON lan_idempotency_keys(created_at);
        "#,
    )?;

    // 4. Repair legacy `recipes` table CHECK ('ADDON' -> 'ADDON_OPTION') if present
    let recipes_sql: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'recipes'",
            [],
            |r| r.get(0),
        )
        .ok();
    if let Some(sql) = recipes_sql
        && sql.contains("'ADDON'")
        && !sql.contains("'ADDON_OPTION'")
    {
        conn.execute_batch(
            r#"
            PRAGMA foreign_keys = OFF;
            CREATE TABLE recipes_new (
              id              TEXT PRIMARY KEY,
              target_type     TEXT NOT NULL CHECK (target_type IN ('MENU_ITEM', 'VARIATION', 'ADDON_OPTION', 'INVENTORY_ITEM')),
              target_id       TEXT NOT NULL,
              yield_qty_th    INTEGER NOT NULL DEFAULT 1000,
              yield_unit_code TEXT NOT NULL DEFAULT 'pcs',
              version         INTEGER NOT NULL DEFAULT 1
            );
            INSERT INTO recipes_new (id, target_type, target_id, yield_qty_th, yield_unit_code, version)
            SELECT id, CASE WHEN target_type = 'ADDON' THEN 'ADDON_OPTION' ELSE target_type END,
                   target_id, yield_qty_th, yield_unit_code, version
            FROM recipes;
            DROP TABLE recipes;
            ALTER TABLE recipes_new RENAME TO recipes;
            CREATE INDEX IF NOT EXISTS idx_local_recipes_target ON recipes(target_type, target_id);
            PRAGMA foreign_keys = ON;
            "#,
        )?;
    }

    // 5. Repair legacy `local_stock_ledger` CHECK (`synced IN (0, 1)` -> `IN (-1, 0, 1)`)
    let ledger_sql: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'local_stock_ledger'",
            [],
            |r| r.get(0),
        )
        .ok();
    if let Some(sql) = ledger_sql
        && !sql.contains("-1")
    {
        conn.execute_batch(
            r#"
            CREATE TABLE local_stock_ledger_new (
              id                TEXT PRIMARY KEY,
              idempotency_key   TEXT NOT NULL UNIQUE,
              inventory_item_id TEXT NOT NULL,
              movement_type     TEXT NOT NULL,
              unit_code         TEXT NOT NULL,
              input_qty_th      INTEGER NOT NULL,
              base_delta_th     INTEGER NOT NULL,
              unit_cost_mp      INTEGER NOT NULL DEFAULT 0,
              total_cost_minor  INTEGER NOT NULL DEFAULT 0,
              reference_type    TEXT NOT NULL DEFAULT 'MANUAL',
              reference_id      TEXT,
              notes             TEXT NOT NULL DEFAULT '',
              actor_name        TEXT NOT NULL DEFAULT '',
              synced            INTEGER NOT NULL DEFAULT 0 CHECK (synced IN (-1, 0, 1)),
              created_at        INTEGER NOT NULL
            );
            INSERT INTO local_stock_ledger_new SELECT * FROM local_stock_ledger;
            DROP TABLE local_stock_ledger;
            ALTER TABLE local_stock_ledger_new RENAME TO local_stock_ledger;
            CREATE INDEX IF NOT EXISTS idx_local_stock_ledger_item ON local_stock_ledger(inventory_item_id, synced);
            CREATE INDEX IF NOT EXISTS idx_local_stock_ledger_ref ON local_stock_ledger(reference_id);
            "#,
        )?;
    }

    Ok(())
}

fn backup_before_migration(conn: &Connection, db_path: &Path, from_v: i64, to_v: i64) -> Result<()> {
    let Some(parent) = db_path.parent() else {
        return Ok(());
    };
    let backup_dir = parent.join("backups");
    std::fs::create_dir_all(&backup_dir)?;
    let ts = Utc::now().format("%Y%m%dT%H%M%SZ");
    let dest = backup_dir.join(format!("pre-migrate-v{from_v}-to-v{to_v}-{ts}.db"));
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    let escaped = dest.to_string_lossy().replace('\'', "''");
    conn.execute_batch(&format!("VACUUM INTO '{escaped}';"))?;
    tracing::info!(from_v, to_v, backup = %dest.display(), "Created pre-migration SQLite backup");
    Ok(())
}

pub fn get_meta(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| r.get(0))
        .ok()
}

pub fn set_meta(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

/// Runs tracked forward-only SQLite migrations with downgrade protection and pre-migration backup.
pub fn run_migrations(conn: &mut Connection, db_path: &Path) -> Result<MigrationReport> {
    ensure_meta_tables(conn)?;

    let user_ver: i64 = conn.query_row("PRAGMA user_version;", [], |r| r.get(0)).unwrap_or(0);
    let recorded_max: i64 = conn
        .query_row("SELECT COALESCE(MAX(version), 0) FROM schema_migrations", [], |r| r.get(0))
        .unwrap_or(0);
    let current_ver = user_ver.max(recorded_max);

    // Refuse to open a DB created by a strictly newer binary (prevents silent corruption on rollback).
    if current_ver > LATEST_SCHEMA_VERSION {
        bail!(
            "SCHEMA_NEWER_THAN_BINARY: Local database schema v{current_ver} is newer than this app supports (v{LATEST_SCHEMA_VERSION}). Please install the latest version of Rasava POS."
        );
    }

    // Create a WAL-safe backup before upgrading an existing database.
    if current_ver > 0 && current_ver < LATEST_SCHEMA_VERSION {
        if let Err(err) = backup_before_migration(conn, db_path, current_ver, LATEST_SCHEMA_VERSION) {
            tracing::warn!(error = %err, "Pre-migration backup failed; proceeding cautiously");
        }
    }

    let now_ts = Utc::now().timestamp();
    for m in MIGRATIONS {
        if m.version <= current_ver {
            continue;
        }
        tracing::info!(version = m.version, name = m.name, "Applying SQLite migration");
        (m.run)(conn)?;
        let checksum = sha256_hex(m.checksum_seed);
        conn.execute(
            "INSERT OR REPLACE INTO schema_migrations (version, name, checksum, applied_at) VALUES (?1, ?2, ?3, ?4)",
            params![m.version, m.name, checksum, now_ts],
        )?;
        conn.execute_batch(&format!("PRAGMA user_version = {};", m.version))?;
    }

    // Detect app or schema upgrades so the next cloud pull performs one full bundle refresh
    // (picking up any newly parsed fields that an older binary dropped while advancing cursors).
    let current_app_ver = env!("CARGO_PKG_VERSION");
    let prev_app_ver = get_meta(conn, "last_app_version");
    let prev_schema_ver = get_meta(conn, "last_schema_version").and_then(|s| s.parse::<i64>().ok());
    let upgraded = matches!(prev_app_ver.as_deref(), Some(prev) if prev != current_app_ver)
        || matches!(prev_schema_ver, Some(prev) if prev < LATEST_SCHEMA_VERSION);

    if upgraded {
        set_meta(conn, "pending_full_resync", "1")?;
    }
    set_meta(conn, "last_app_version", current_app_ver)?;
    set_meta(conn, "last_protocol_version", &PROTOCOL_VERSION.to_string())?;
    set_meta(conn, "last_schema_version", &LATEST_SCHEMA_VERSION.to_string())?;

    let pending_full_resync = get_meta(conn, "pending_full_resync").as_deref() == Some("1");

    Ok(MigrationReport {
        from_version: current_ver,
        to_version: LATEST_SCHEMA_VERSION,
        pending_full_resync,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fresh_db_migrates_to_latest_and_tracks_meta() {
        let dir = std::env::temp_dir().join(format!("rasava-mig-fresh-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("test.db");
        let mut conn = Connection::open(&db_path).unwrap();

        let report = run_migrations(&mut conn, &db_path).unwrap();
        assert_eq!(report.from_version, 0);
        assert_eq!(report.to_version, LATEST_SCHEMA_VERSION);
        let uv: i64 = conn.query_row("PRAGMA user_version;", [], |r| r.get(0)).unwrap();
        assert_eq!(uv, LATEST_SCHEMA_VERSION);
        assert_eq!(get_meta(&conn, "last_app_version").as_deref(), Some(env!("CARGO_PKG_VERSION")));
        assert!(column_exists(&conn, "lan_clients", "app_version").unwrap());
        assert!(column_exists(&conn, "lan_clients", "protocol_version").unwrap());
        assert!(column_exists(&conn, "pending_availability_updates", "attempts").unwrap());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_to_open_newer_schema_version() {
        let dir = std::env::temp_dir().join(format!("rasava-mig-new-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("test.db");
        let mut conn = Connection::open(&db_path).unwrap();
        conn.execute_batch("PRAGMA user_version = 99;").unwrap();

        let err = run_migrations(&mut conn, &db_path).unwrap_err();
        assert!(err.to_string().contains("SCHEMA_NEWER_THAN_BINARY"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn upgrades_v1_db_creating_backup_and_flagging_resync() {
        let dir = std::env::temp_dir().join(format!("rasava-mig-up-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("test.db");
        let mut conn = Connection::open(&db_path).unwrap();
        ensure_meta_tables(&conn).unwrap();
        migrate_v1_baseline(&mut conn).unwrap();
        conn.execute_batch("PRAGMA user_version = 1;").unwrap();
        set_meta(&conn, "last_schema_version", "1").unwrap();
        set_meta(&conn, "last_app_version", "0.0.1").unwrap();

        let report = run_migrations(&mut conn, &db_path).unwrap();
        assert_eq!(report.from_version, 1);
        assert_eq!(report.to_version, LATEST_SCHEMA_VERSION);
        assert!(report.pending_full_resync);
        let backups = std::fs::read_dir(dir.join("backups")).unwrap().count();
        assert!(backups >= 1);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
