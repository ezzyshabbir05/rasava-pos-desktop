'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sha256Hex, unixNow, formatUtcCompact } = require('../utils.cjs');
const { LATEST_SCHEMA_VERSION, PROTOCOL_VERSION } = require('../protocol.cjs');

const BASELINE_SQL = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');

function ensureMetaTables(conn) {
  conn.exec(`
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
  `);
}

function columnExists(conn, table, col) {
  const rows = conn.prepare(`PRAGMA table_info(${table})`).all();
  return rows.some((r) => String(r.name || '').toLowerCase() === String(col).toLowerCase());
}

function addColumnIfMissing(conn, table, col, ddlType) {
  if (!columnExists(conn, table, col)) {
    conn.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddlType}`);
  }
}

function getMeta(conn, key) {
  const row = conn.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? String(row.value) : null;
}

function setMeta(conn, key, value) {
  conn.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, String(value));
}

function migrateV1Baseline(conn) {
  conn.exec(BASELINE_SQL);
}

function migrateV2VersioningAndFixes(conn) {
  addColumnIfMissing(conn, 'lan_clients', 'app_version', 'TEXT');
  addColumnIfMissing(conn, 'lan_clients', 'protocol_version', 'INTEGER');
  addColumnIfMissing(conn, 'lan_clients', 'last_compat_status', 'TEXT');

  addColumnIfMissing(conn, 'pending_availability_updates', 'attempts', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(conn, 'pending_availability_updates', 'last_error', 'TEXT');

  conn.exec(`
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
  `);

  const recipesRow = conn.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'recipes'").get();
  if (recipesRow && recipesRow.sql && recipesRow.sql.includes("'ADDON'") && !recipesRow.sql.includes("'ADDON_OPTION'")) {
    conn.exec(`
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
    `);
  }

  const ledgerRow = conn.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'local_stock_ledger'").get();
  if (ledgerRow && ledgerRow.sql && !ledgerRow.sql.includes('-1')) {
    conn.exec(`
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
    `);
  }
}

function migrateV3DropCategoryDefaults(conn) {
  const hasStation = columnExists(conn, 'menu_categories', 'default_kitchen_station');
  const hasGst = columnExists(conn, 'menu_categories', 'default_gst_rate_bps');
  if (!hasStation && !hasGst) return;
  conn.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE menu_categories_new (
      id                      TEXT PRIMARY KEY,
      name                    TEXT NOT NULL,
      description             TEXT NOT NULL DEFAULT '',
      image_url               TEXT,
      availability_schedule   TEXT,
      display_order           INTEGER NOT NULL DEFAULT 1,
      is_active               INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      version                 INTEGER NOT NULL DEFAULT 1
    );
    INSERT INTO menu_categories_new
      (id, name, description, image_url, availability_schedule, display_order, is_active, version)
    SELECT id, name, description, image_url, availability_schedule, display_order, is_active, version
    FROM menu_categories;
    DROP TABLE menu_categories;
    ALTER TABLE menu_categories_new RENAME TO menu_categories;
    CREATE INDEX IF NOT EXISTS idx_menu_categories_order ON menu_categories(is_active, display_order);
    PRAGMA foreign_keys = ON;
  `);
}

function migrateV4MenuDomainRefactor(conn) {
  addColumnIfMissing(conn, 'addon_groups', 'min_choices', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(conn, 'addon_groups', 'display_order', 'INTEGER NOT NULL DEFAULT 1');
  try {
    conn.exec('UPDATE addon_groups SET min_choices = 1 WHERE is_required = 1 AND min_choices = 0');
  } catch {
    // ignore
  }

  addColumnIfMissing(conn, 'order_items', 'kot_print_name', 'TEXT');
  addColumnIfMissing(conn, 'order_items', 'hsn_sac_code', 'TEXT');

  if (!columnExists(conn, 'menu_item_price_overrides', 'is_visible')) {
    conn.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE menu_item_price_overrides_new (
        id                     TEXT PRIMARY KEY,
        outlet_id              TEXT NOT NULL,
        menu_item_id           TEXT NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
        menu_item_variation_id TEXT REFERENCES menu_item_variations(id) ON DELETE CASCADE,
        section_id             TEXT REFERENCES floor_sections(id) ON DELETE CASCADE,
        channel_code           TEXT CHECK (channel_code IS NULL OR channel_code = upper(channel_code)),
        price_minor            INTEGER CHECK (price_minor IS NULL OR price_minor >= 0),
        is_visible             INTEGER NOT NULL DEFAULT 1 CHECK (is_visible IN (0, 1)),
        CHECK (section_id IS NOT NULL OR channel_code IS NOT NULL),
        CHECK (price_minor IS NOT NULL OR is_visible = 0)
      );
      INSERT INTO menu_item_price_overrides_new
        (id, outlet_id, menu_item_id, menu_item_variation_id, section_id, channel_code, price_minor, is_visible)
      SELECT id, outlet_id, menu_item_id, menu_item_variation_id, section_id, channel_code, price_minor, 1
      FROM menu_item_price_overrides;
      DROP TABLE menu_item_price_overrides;
      ALTER TABLE menu_item_price_overrides_new RENAME TO menu_item_price_overrides;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_item_price_overrides_unique
        ON menu_item_price_overrides(
          menu_item_id,
          COALESCE(menu_item_variation_id, ''),
          COALESCE(section_id, ''),
          COALESCE(channel_code, '')
        );
      CREATE INDEX IF NOT EXISTS idx_menu_item_price_overrides_lookup
        ON menu_item_price_overrides(menu_item_id, menu_item_variation_id);
      PRAGMA foreign_keys = ON;
    `);
  }
}

function migrateV5BillingGstHardening(conn) {
  addColumnIfMissing(conn, 'invoices', 'z_report_id', 'TEXT');
  conn.exec('CREATE INDEX IF NOT EXISTS idx_invoices_z_report ON invoices(z_report_id) WHERE z_report_id IS NOT NULL');
  conn.exec(`
    UPDATE invoices
    SET z_report_id = (
      SELECT d.id
      FROM day_end_reports d
      WHERE d.created_at >= invoices.created_at
      ORDER BY d.created_at ASC
      LIMIT 1
    )
    WHERE z_report_id IS NULL
  `);
}

function migrateV6OutletCapabilities(conn) {
  addColumnIfMissing(conn, 'outlet_snapshot', 'outlet_type', "TEXT NOT NULL DEFAULT 'DINE_IN'");
  addColumnIfMissing(conn, 'menu_categories', 'default_course_code', 'TEXT');
  addColumnIfMissing(conn, 'orders', 'token_number', 'TEXT');
  addColumnIfMissing(conn, 'orders', 'token_date', 'TEXT');
  addColumnIfMissing(conn, 'orders', 'tab_label', 'TEXT');
  addColumnIfMissing(conn, 'orders', 'guest_count', 'INTEGER');
  addColumnIfMissing(conn, 'orders', 'scheduled_for', 'INTEGER');
  addColumnIfMissing(conn, 'orders', 'deposit_minor', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(conn, 'order_items', 'course_code', 'TEXT');
  addColumnIfMissing(conn, 'order_items', 'fire_status', "TEXT NOT NULL DEFAULT 'IMMEDIATE'");
  addColumnIfMissing(conn, 'order_items', 'seat_number', 'INTEGER');
  conn.exec(`
    CREATE TABLE IF NOT EXISTS terminal_profiles (
      id                    TEXT PRIMARY KEY,
      code                  TEXT NOT NULL UNIQUE,
      name                  TEXT NOT NULL,
      default_pos_mode      TEXT,
      default_channel_code  TEXT,
      allowed_routes        TEXT NOT NULL DEFAULT '[]',
      allowed_station_codes TEXT NOT NULL DEFAULT '[]',
      pos_density           TEXT,
      is_default            INTEGER NOT NULL DEFAULT 0,
      is_active             INTEGER NOT NULL DEFAULT 1,
      version               INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_orders_token_date
      ON orders(token_date, token_number)
      WHERE token_number IS NOT NULL;
  `);
}

function migrateV7Phase3VerticalModules(conn) {
  addColumnIfMissing(conn, 'menu_items', 'tax_regime', "TEXT NOT NULL DEFAULT 'GST'");
  addColumnIfMissing(conn, 'menu_items', 'vat_rate_bps', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(conn, 'menu_items', 'liquor_peg_ml', 'INTEGER');
  addColumnIfMissing(conn, 'orders', 'virtual_brand_id', 'TEXT');
  addColumnIfMissing(conn, 'orders', 'advance_notes', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(conn, 'orders', 'advance_status', "TEXT NOT NULL DEFAULT 'NONE'");
}

function migrateV8RefundedInvoiceStatus(conn) {
  conn.exec('PRAGMA foreign_keys = OFF;');
  try {
    conn.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE invoices_new (
        id                  TEXT PRIMARY KEY,
        order_id            TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        invoice_number      TEXT NOT NULL UNIQUE,
        invoice_type        TEXT NOT NULL DEFAULT 'BILL_OF_SUPPLY'
                            CHECK (invoice_type IN ('TAX_INVOICE', 'BILL_OF_SUPPLY', 'CREDIT_NOTE')),
        subtotal_minor      INTEGER NOT NULL DEFAULT 0 CHECK (subtotal_minor >= 0),
        discount_minor      INTEGER NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
        charges_minor       INTEGER NOT NULL DEFAULT 0 CHECK (charges_minor >= 0),
        charges_breakdown   TEXT NOT NULL DEFAULT '[]',
        tax_minor           INTEGER NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
        round_off_minor     INTEGER NOT NULL DEFAULT 0,
        grand_total_minor   INTEGER NOT NULL DEFAULT 0 CHECK (grand_total_minor >= 0),
        paid_minor          INTEGER NOT NULL DEFAULT 0 CHECK (paid_minor >= 0),
        refunded_minor      INTEGER NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
        tax_breakdown       TEXT NOT NULL DEFAULT '[]',
        line_items          TEXT NOT NULL DEFAULT '[]',
        status              TEXT NOT NULL DEFAULT 'UNPAID'
                            CHECK (status IN ('UNPAID', 'PARTIAL', 'PAID', 'REFUNDED', 'CANCELLED')),
        tax_regime          TEXT NOT NULL DEFAULT 'GST',
        seller_tax_snapshot TEXT NOT NULL DEFAULT '{}',
        supply_type         TEXT NOT NULL DEFAULT 'B2C' CHECK (supply_type IN ('B2C', 'B2B')),
        buyer_gstin         TEXT,
        customer_id         TEXT,
        original_invoice_id TEXT,
        refund_reason       TEXT,
        inventory_deducted  INTEGER NOT NULL DEFAULT 0 CHECK (inventory_deducted IN (0, 1)),
        reprint_count       INTEGER NOT NULL DEFAULT 0 CHECK (reprint_count >= 0),
        original_printed_at INTEGER,
        z_report_id         TEXT,
        created_by_name     TEXT NOT NULL DEFAULT '',
        created_at          INTEGER NOT NULL
      );
      INSERT INTO invoices_new (
        id, order_id, invoice_number, invoice_type, subtotal_minor, discount_minor,
        charges_minor, charges_breakdown, tax_minor, round_off_minor, grand_total_minor,
        paid_minor, refunded_minor, tax_breakdown, line_items, status, tax_regime,
        seller_tax_snapshot, supply_type, buyer_gstin, customer_id, original_invoice_id,
        refund_reason, inventory_deducted, reprint_count, original_printed_at,
        z_report_id, created_by_name, created_at
      )
      SELECT
        id, order_id, invoice_number, invoice_type, subtotal_minor, discount_minor,
        charges_minor, charges_breakdown, tax_minor, round_off_minor, grand_total_minor,
        paid_minor, refunded_minor, tax_breakdown, line_items, status, tax_regime,
        seller_tax_snapshot, supply_type, buyer_gstin, customer_id, original_invoice_id,
        refund_reason, inventory_deducted, reprint_count, original_printed_at,
        z_report_id, created_by_name, created_at
      FROM invoices;
      DROP TABLE invoices;
      ALTER TABLE invoices_new RENAME TO invoices;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_one_active_per_order
        ON invoices(order_id)
        WHERE invoice_type IN ('TAX_INVOICE', 'BILL_OF_SUPPLY') AND status <> 'CANCELLED';
      CREATE INDEX IF NOT EXISTS idx_invoices_created ON invoices(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_invoices_z_report ON invoices(z_report_id) WHERE z_report_id IS NOT NULL;
      COMMIT;
    `);
  } catch (err) {
    try { conn.exec('ROLLBACK;'); } catch { /* ignore */ }
    throw err;
  } finally {
    conn.exec('PRAGMA foreign_keys = ON;');
  }
}

function migrateV9MenuRefactor(conn) {
  conn.exec('PRAGMA foreign_keys = OFF;');
  try {
    conn.exec(`
      BEGIN;
      CREATE TABLE IF NOT EXISTS menu_schedules (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        windows    TEXT NOT NULL DEFAULT '[]',
        is_active  INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        version    INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_menu_schedules_active ON menu_schedules(is_active, name);

      CREATE TABLE IF NOT EXISTS variation_templates (
        id            TEXT PRIMARY KEY,
        department    TEXT NOT NULL DEFAULT 'Portion',
        name          TEXT NOT NULL,
        display_order INTEGER NOT NULL DEFAULT 1,
        is_active     INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        version       INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_variation_templates_dept ON variation_templates(is_active, department, display_order);

      CREATE TABLE menu_categories_new (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        description   TEXT NOT NULL DEFAULT '',
        image_url     TEXT,
        schedule_id   TEXT REFERENCES menu_schedules(id) ON DELETE SET NULL,
        display_order INTEGER NOT NULL DEFAULT 1,
        is_active     INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        version       INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO menu_categories_new (id, name, description, image_url, schedule_id, display_order, is_active, version)
      SELECT id, name, description, image_url, NULL, display_order, is_active, version FROM menu_categories;
      DROP TABLE menu_categories;
      ALTER TABLE menu_categories_new RENAME TO menu_categories;
      CREATE INDEX IF NOT EXISTS idx_menu_categories_order ON menu_categories(is_active, display_order);

      CREATE TABLE menu_items_new (
        id                       TEXT PRIMARY KEY,
        category_id              TEXT NOT NULL REFERENCES menu_categories(id) ON DELETE RESTRICT,
        category_name            TEXT NOT NULL,
        name                     TEXT NOT NULL,
        short_code               TEXT,
        kot_print_name           TEXT,
        barcode                  TEXT,
        mrp_minor                INTEGER CHECK (mrp_minor IS NULL OR mrp_minor >= 0),
        description              TEXT NOT NULL DEFAULT '',
        image_url                TEXT,
        dietary_type             TEXT NOT NULL DEFAULT 'VEG' CHECK (dietary_type IN ('VEG', 'NON_VEG', 'EGG')),
        tags                     TEXT NOT NULL DEFAULT '[]',
        prep_time_minutes        INTEGER,
        allow_decimals           INTEGER NOT NULL DEFAULT 0 CHECK (allow_decimals IN (0, 1)),
        base_price_minor         INTEGER NOT NULL DEFAULT 0 CHECK (base_price_minor >= 0),
        packing_charge_minor     INTEGER NOT NULL DEFAULT 0 CHECK (packing_charge_minor >= 0),
        packing_charge_mode      TEXT NOT NULL DEFAULT 'PER_ITEM' CHECK (packing_charge_mode IN ('PER_ITEM', 'FLAT')),
        gst_rate_bps             INTEGER NOT NULL DEFAULT 500 CHECK (gst_rate_bps BETWEEN 0 AND 10000),
        is_tax_inclusive         INTEGER CHECK (is_tax_inclusive IS NULL OR is_tax_inclusive IN (0, 1)),
        hsn_sac_code             TEXT,
        kitchen_station          TEXT NOT NULL DEFAULT 'KITCHEN',
        schedule_id              TEXT REFERENCES menu_schedules(id) ON DELETE SET NULL,
        has_variations           INTEGER NOT NULL DEFAULT 0 CHECK (has_variations IN (0, 1)),
        is_discountable          INTEGER NOT NULL DEFAULT 1 CHECK (is_discountable IN (0, 1)),
        is_open_price            INTEGER NOT NULL DEFAULT 0 CHECK (is_open_price IN (0, 1)),
        is_available             INTEGER NOT NULL DEFAULT 1 CHECK (is_available IN (0, 1)),
        auto_turn_on_at          TEXT,
        direct_inventory_item_id TEXT,
        display_order            INTEGER NOT NULL DEFAULT 1,
        is_active                INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        version                  INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO menu_items_new (
        id, category_id, category_name, name, short_code, kot_print_name, barcode, mrp_minor,
        description, image_url, dietary_type, tags, prep_time_minutes, allow_decimals,
        base_price_minor, packing_charge_minor, packing_charge_mode, gst_rate_bps,
        is_tax_inclusive, hsn_sac_code, kitchen_station, schedule_id, has_variations,
        is_discountable, is_open_price, is_available, auto_turn_on_at, direct_inventory_item_id,
        display_order, is_active, version
      )
      SELECT
        id, category_id, category_name, name, short_code, kot_print_name, barcode, mrp_minor,
        description, image_url, dietary_type, tags, prep_time_minutes, allow_decimals,
        base_price_minor, packing_charge_minor, packing_charge_mode, gst_rate_bps,
        is_tax_inclusive, hsn_sac_code, kitchen_station, NULL, has_variations,
        is_discountable, is_open_price, is_available, auto_turn_on_at, direct_inventory_item_id,
        display_order, is_active, version
      FROM menu_items;
      DROP TABLE menu_items;
      ALTER TABLE menu_items_new RENAME TO menu_items;
      CREATE INDEX IF NOT EXISTS idx_menu_items_category ON menu_items(category_id, is_active, display_order);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_items_short_code
        ON menu_items(lower(short_code)) WHERE short_code IS NOT NULL AND is_active = 1;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_items_barcode
        ON menu_items(lower(barcode)) WHERE barcode IS NOT NULL AND is_active = 1;
      CREATE INDEX IF NOT EXISTS idx_menu_items_avail ON menu_items(is_active, is_available);
      CREATE INDEX IF NOT EXISTS idx_menu_items_unavailable_expiry
        ON menu_items(auto_turn_on_at) WHERE is_available = 0 AND auto_turn_on_at IS NOT NULL;
      COMMIT;
    `);
  } catch (err) {
    try { conn.exec('ROLLBACK;'); } catch { /* ignore */ }
    throw err;
  } finally {
    conn.exec('PRAGMA foreign_keys = ON;');
  }

  addColumnIfMissing(conn, 'menu_item_variations', 'template_id', 'TEXT');
  addColumnIfMissing(conn, 'menu_item_variations', 'department', 'TEXT');
  addColumnIfMissing(conn, 'menu_item_variations', 'schedule_id', 'TEXT');
  addColumnIfMissing(conn, 'addon_groups', 'description', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(conn, 'addon_groups', 'max_qty_per_option', 'INTEGER');
  addColumnIfMissing(conn, 'addon_options', 'short_code', 'TEXT');
  addColumnIfMissing(conn, 'menu_item_addon_groups', 'min_choices_override', 'INTEGER');
  addColumnIfMissing(conn, 'menu_item_addon_groups', 'max_choices_override', 'INTEGER');
  addColumnIfMissing(conn, 'menu_item_addon_groups', 'allow_repeat_override', 'INTEGER');
}

function migrateV10InventoryUnitDefaults(conn) {
  addColumnIfMissing(conn, 'inventory_item_units', 'is_purchase_default', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(conn, 'inventory_item_units', 'is_recipe_default', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(conn, 'inventory_item_units', 'is_count_default', 'INTEGER NOT NULL DEFAULT 0');
}

function migrateV11PosPinCredentials(conn) {
  addColumnIfMissing(conn, 'staff_members', 'pos_pin_hash', 'TEXT');
}

const MIGRATIONS = [
  { version: 1, name: 'baseline_schema', run: migrateV1Baseline, checksumSeed: BASELINE_SQL },
  {
    version: 2,
    name: 'versioning_lan_idempotency_and_quarantine',
    run: migrateV2VersioningAndFixes,
    checksumSeed: 'v2:lan_clients_versions+lan_idempotency_keys+pending_avail_attempts+recipes_addon_option+stock_ledger_quarantine',
  },
  {
    version: 3,
    name: 'drop_category_defaults',
    run: migrateV3DropCategoryDefaults,
    checksumSeed: 'v3:menu_categories_drop_default_kitchen_station_and_default_gst_rate_bps',
  },
  {
    version: 4,
    name: 'menu_domain_refactor',
    run: migrateV4MenuDomainRefactor,
    checksumSeed: 'v4:overrides_nullable_price_is_visible+addon_groups_min_choices_display_order+order_items_snapshots',
  },
  {
    version: 5,
    name: 'billing_gst_hardening',
    run: migrateV5BillingGstHardening,
    checksumSeed: 'v5:invoices_z_report_id_lock',
  },
  {
    version: 6,
    name: 'outlet_capabilities_and_profiles',
    run: migrateV6OutletCapabilities,
    checksumSeed: 'v6:outlet_type+tokens+coursing+tab_label+guest_count+terminal_profiles',
  },
  {
    version: 7,
    name: 'phase3_vertical_modules',
    run: migrateV7Phase3VerticalModules,
    checksumSeed: 'v7:menu_items_vat_peg+orders_virtual_brand_advance',
  },
  {
    version: 8,
    name: 'invoices_refunded_status',
    run: migrateV8RefundedInvoiceStatus,
    checksumSeed: 'v8:invoices_status_allow_refunded',
  },
  {
    version: 9,
    name: 'menu_refactor_petpooja_style',
    run: migrateV9MenuRefactor,
    checksumSeed: 'v9:menu_schedules+variation_templates+addon_link_overrides-item_kind-order_types-unit_label-is_favorite',
  },
  {
    version: 10,
    name: 'inventory_supply_chain_unit_defaults',
    run: migrateV10InventoryUnitDefaults,
    checksumSeed: 'v10:inventory_item_units_defaults',
  },
  {
    version: 11,
    name: 'pos_pin_credentials_and_pure_rbac',
    run: migrateV11PosPinCredentials,
    checksumSeed: 'v11:staff_members_pos_pin_hash',
  },
];

function backupBeforeMigration(conn, dbPath, fromV, toV) {
  const parent = path.dirname(dbPath);
  const backupDir = path.join(parent, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const ts = formatUtcCompact().iso;
  const dest = path.join(backupDir, `pre-migrate-v${fromV}-to-v${toV}-${ts}.db`);
  try { conn.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* ignore */ }
  const escaped = dest.replace(/'/g, "''");
  conn.exec(`VACUUM INTO '${escaped}';`);
  console.info(`Created pre-migration SQLite backup: ${dest}`);
}

function runMigrations(conn, dbPath, appVersion = '0.1.0') {
  ensureMetaTables(conn);

  const uvRow = conn.prepare('PRAGMA user_version;').get();
  const userVer = uvRow ? Number(Object.values(uvRow)[0]) || 0 : 0;
  const recRow = conn.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get();
  const recordedMax = recRow ? Number(recRow.v) || 0 : 0;
  const currentVer = Math.max(userVer, recordedMax);

  if (currentVer > LATEST_SCHEMA_VERSION) {
    throw new Error(
      `SCHEMA_NEWER_THAN_BINARY: Local database schema v${currentVer} is newer than this app supports (v${LATEST_SCHEMA_VERSION}). Please install the latest version of Rasava POS.`,
    );
  }

  if (currentVer > 0 && currentVer < LATEST_SCHEMA_VERSION) {
    try {
      backupBeforeMigration(conn, dbPath, currentVer, LATEST_SCHEMA_VERSION);
    } catch (err) {
      console.warn('Pre-migration backup failed; proceeding cautiously:', err.message);
    }
  }

  const nowTs = unixNow();
  for (const m of MIGRATIONS) {
    if (m.version <= currentVer) continue;
    console.info(`Applying SQLite migration v${m.version} (${m.name})`);
    m.run(conn);
    const checksum = sha256Hex(m.checksumSeed);
    conn.prepare(
      'INSERT OR REPLACE INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
    ).run(m.version, m.name, checksum, nowTs);
    conn.exec(`PRAGMA user_version = ${m.version};`);
  }

  const prevAppVer = getMeta(conn, 'last_app_version');
  const prevSchemaRaw = getMeta(conn, 'last_schema_version');
  const prevSchemaVer = prevSchemaRaw !== null ? Number(prevSchemaRaw) : null;
  const upgraded =
    (prevAppVer !== null && prevAppVer !== appVersion) ||
    (prevSchemaVer !== null && Number.isFinite(prevSchemaVer) && prevSchemaVer < LATEST_SCHEMA_VERSION);

  if (upgraded) {
    setMeta(conn, 'pending_full_resync', '1');
  }
  setMeta(conn, 'last_app_version', appVersion);
  setMeta(conn, 'last_protocol_version', String(PROTOCOL_VERSION));
  setMeta(conn, 'last_schema_version', String(LATEST_SCHEMA_VERSION));

  return {
    fromVersion: currentVer,
    toVersion: LATEST_SCHEMA_VERSION,
    pendingFullResync: getMeta(conn, 'pending_full_resync') === '1',
  };
}

module.exports = {
  runMigrations,
  getMeta,
  setMeta,
  columnExists,
  addColumnIfMissing,
};
