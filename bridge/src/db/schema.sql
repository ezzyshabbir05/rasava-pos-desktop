PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS local_device_identity (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  device_id            TEXT NOT NULL,
  tenant_id            TEXT NOT NULL,
  outlet_id            TEXT NOT NULL,
  device_code          TEXT NOT NULL,
  device_name          TEXT NOT NULL,
  device_role          TEXT NOT NULL,
  device_status        TEXT NOT NULL DEFAULT 'ACTIVE',
  device_privkey_b64   TEXT NOT NULL,
  device_pubkey_b64    TEXT NOT NULL,
  device_token         TEXT NOT NULL,
  server_kid           TEXT NOT NULL,
  server_pubkey_b64    TEXT NOT NULL,
  paired_at            INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS local_outlet_snapshot (
  outlet_id            TEXT PRIMARY KEY,
  tenant_id            TEXT NOT NULL,
  outlet_code          TEXT NOT NULL,
  trade_name           TEXT NOT NULL,
  legal_name           TEXT NOT NULL,
  gstin                TEXT,
  gst_state_code       TEXT,
  fssai_number         TEXT,
  address_line1        TEXT NOT NULL,
  city                 TEXT NOT NULL,
  state_name           TEXT NOT NULL,
  pincode              TEXT NOT NULL,
  phone                TEXT NOT NULL,
  timezone             TEXT NOT NULL,
  financial_year_start INTEGER NOT NULL,
  day_cutoff_hour      INTEGER NOT NULL,
  synced_at            INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS local_license_state (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  license_lease_jwt    TEXT NOT NULL,
  plan_code            TEXT,
  plan_name            TEXT,
  status               TEXT NOT NULL,
  valid_until_utc      INTEGER NOT NULL,
  grace_until_utc      INTEGER NOT NULL,
  license_version      INTEGER NOT NULL,
  last_cloud_sync_utc  INTEGER NOT NULL,
  last_seen_wall_utc   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS local_sync_log (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type           TEXT NOT NULL,
  status               TEXT NOT NULL,
  message              TEXT NOT NULL,
  created_at           INTEGER NOT NULL
);

-- Phase 2A Mirror Tables (Cloud -> Master PC Delta Sync)
CREATE TABLE IF NOT EXISTS sync_cursors (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  settings_version INTEGER NOT NULL DEFAULT 0,
  staff_version    INTEGER NOT NULL DEFAULT 0,
  catalog_version  INTEGER NOT NULL DEFAULT 0,
  tables_version   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS outlet_settings (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  payload_json TEXT NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ref_bundles (
  key          TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS roles (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  description      TEXT NOT NULL,
  is_super_role    INTEGER NOT NULL DEFAULT 0,
  permissions_json TEXT NOT NULL DEFAULT '[]',
  max_discount_pct REAL NOT NULL DEFAULT 0,
  max_void_minor   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS staff_profiles (
  id                      TEXT PRIMARY KEY,
  username                TEXT NOT NULL UNIQUE,
  full_name               TEXT NOT NULL,
  role_id                 TEXT NOT NULL,
  password_hash           TEXT NOT NULL,
  explicit_overrides_json TEXT NOT NULL DEFAULT '[]',
  is_active               INTEGER NOT NULL DEFAULT 1,
  version                 INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS staff_sessions (
  token_hash TEXT PRIMARY KEY,
  staff_id   TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Milestone 2B Mirror Tables (Outlet-Owned Petpooja 2-Tier Menu & Floorplan)
CREATE TABLE IF NOT EXISTS menu_categories (
  id            TEXT PRIMARY KEY,
  parent_id     TEXT,
  name          TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  image_url     TEXT,
  schedule_json TEXT,
  display_order INTEGER NOT NULL DEFAULT 1,
  is_active     INTEGER NOT NULL DEFAULT 1,
  version       INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS variation_groups (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  display_order INTEGER NOT NULL DEFAULT 1,
  is_active     INTEGER NOT NULL DEFAULT 1,
  version       INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS variation_group_options (
  id            TEXT PRIMARY KEY,
  group_id      TEXT NOT NULL,
  name          TEXT NOT NULL,
  display_order INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS addon_groups (
  id                        TEXT PRIMARY KEY,
  name                      TEXT NOT NULL,
  min_select                INTEGER NOT NULL DEFAULT 0,
  max_select                INTEGER NOT NULL DEFAULT 0,
  allow_multiple_per_option INTEGER NOT NULL DEFAULT 0,
  max_qty_per_option        INTEGER NOT NULL DEFAULT 1,
  display_order             INTEGER NOT NULL DEFAULT 1,
  is_active                 INTEGER NOT NULL DEFAULT 1,
  version                   INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS addon_items (
  id              TEXT PRIMARY KEY,
  group_id        TEXT NOT NULL,
  name            TEXT NOT NULL,
  dietary_type    TEXT NOT NULL DEFAULT 'VEG',
  price_minor     INTEGER NOT NULL DEFAULT 0,
  is_default      INTEGER NOT NULL DEFAULT 0,
  is_available    INTEGER NOT NULL DEFAULT 1,
  auto_turn_on_at TEXT,
  is_active       INTEGER NOT NULL DEFAULT 1,
  display_order   INTEGER NOT NULL DEFAULT 1,
  version         INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS menu_items (
  id                     TEXT PRIMARY KEY,
  category_id            TEXT NOT NULL,
  category_name          TEXT NOT NULL,
  name                   TEXT NOT NULL,
  short_code             TEXT,
  description            TEXT NOT NULL DEFAULT '',
  image_url              TEXT,
  item_type              TEXT NOT NULL DEFAULT 'SINGLE',
  item_kind              TEXT NOT NULL DEFAULT 'PREPARED',
  dietary_type           TEXT NOT NULL DEFAULT 'VEG',
  tags_json              TEXT NOT NULL DEFAULT '[]',
  order_types_json       TEXT NOT NULL DEFAULT '["DINE_IN","TAKEAWAY","DELIVERY"]',
  prep_time_min          INTEGER,
  allow_decimals         INTEGER NOT NULL DEFAULT 0,
  unit_label             TEXT NOT NULL DEFAULT 'pcs',
  base_price_minor       INTEGER NOT NULL DEFAULT 0,
  container_charge_minor INTEGER NOT NULL DEFAULT 0,
  container_charge_mode  TEXT NOT NULL DEFAULT 'PER_ITEM',
  tax_group_id           TEXT,
  tax_inclusive_override INTEGER,
  hsn_sac_code           TEXT,
  kitchen_station        TEXT NOT NULL DEFAULT 'KITCHEN',
  schedule_json          TEXT,
  external_code          TEXT,
  has_variations         INTEGER NOT NULL DEFAULT 0,
  is_favorite            INTEGER NOT NULL DEFAULT 0,
  is_discountable        INTEGER NOT NULL DEFAULT 1,
  is_open_price          INTEGER NOT NULL DEFAULT 0,
  is_available           INTEGER NOT NULL DEFAULT 1,
  auto_turn_on_at        TEXT,
  display_order          INTEGER NOT NULL DEFAULT 1,
  is_active              INTEGER NOT NULL DEFAULT 1,
  version                INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS item_variations (
  id                     TEXT PRIMARY KEY,
  item_id                TEXT NOT NULL,
  variation_group_id     TEXT,
  name                   TEXT NOT NULL,
  short_code             TEXT,
  sku                    TEXT,
  price_minor            INTEGER NOT NULL DEFAULT 0,
  container_charge_minor INTEGER NOT NULL DEFAULT 0,
  tax_group_id           TEXT,
  kitchen_station        TEXT,
  is_default             INTEGER NOT NULL DEFAULT 0,
  is_available           INTEGER NOT NULL DEFAULT 1,
  auto_turn_on_at        TEXT,
  is_active              INTEGER NOT NULL DEFAULT 1,
  display_order          INTEGER NOT NULL DEFAULT 1,
  version                INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS item_addon_groups (
  item_id        TEXT NOT NULL,
  addon_group_id TEXT NOT NULL,
  display_order  INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (item_id, addon_group_id)
);

CREATE TABLE IF NOT EXISTS item_variation_addon_groups (
  variation_id   TEXT NOT NULL,
  addon_group_id TEXT NOT NULL,
  display_order  INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (variation_id, addon_group_id)
);

CREATE TABLE IF NOT EXISTS combo_groups (
  id            TEXT PRIMARY KEY,
  combo_item_id TEXT NOT NULL,
  name          TEXT NOT NULL,
  min_select    INTEGER NOT NULL DEFAULT 1,
  max_select    INTEGER NOT NULL DEFAULT 1,
  display_order INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS combo_group_items (
  id                TEXT PRIMARY KEY,
  combo_group_id    TEXT NOT NULL,
  item_id           TEXT NOT NULL,
  variation_id      TEXT,
  price_delta_minor INTEGER NOT NULL DEFAULT 0,
  is_default        INTEGER NOT NULL DEFAULT 0,
  display_order     INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS pending_86_queue (
  target_type     TEXT NOT NULL,
  target_id       TEXT NOT NULL,
  is_available    INTEGER NOT NULL,
  auto_turn_on_at TEXT,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (target_type, target_id)
);

CREATE TABLE IF NOT EXISTS item_price_overrides (
  id           TEXT PRIMARY KEY,
  outlet_id    TEXT NOT NULL,
  item_id      TEXT NOT NULL,
  variation_id TEXT,
  section_id   TEXT,
  channel_code TEXT,
  price_minor  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS floor_sections (
  id                     TEXT PRIMARY KEY,
  outlet_id              TEXT NOT NULL,
  name                   TEXT NOT NULL,
  service_charge_enabled INTEGER NOT NULL DEFAULT 0,
  service_charge_bps     INTEGER NOT NULL DEFAULT 0,
  display_order          INTEGER NOT NULL DEFAULT 1,
  is_active              INTEGER NOT NULL DEFAULT 1,
  version                INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS dining_tables (
  id            TEXT PRIMARY KEY,
  outlet_id     TEXT NOT NULL,
  section_id    TEXT NOT NULL,
  table_code    TEXT NOT NULL,
  capacity      INTEGER NOT NULL DEFAULT 4,
  display_order INTEGER NOT NULL DEFAULT 1,
  is_active     INTEGER NOT NULL DEFAULT 1,
  version       INTEGER NOT NULL DEFAULT 1
);

-- Milestone 2C Operational Tables (Offline-First Orders, KOT, Billing, Khata, Outbox)
CREATE TABLE IF NOT EXISTS local_seq_counters (
  key      TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS customers (
  id                   TEXT PRIMARY KEY,
  display_name         TEXT NOT NULL,
  phone                TEXT NOT NULL,
  email                TEXT,
  gstin                TEXT,
  credit_limit_minor   INTEGER NOT NULL DEFAULT 0,
  credit_balance_minor INTEGER NOT NULL DEFAULT 0,
  is_credit_allowed    INTEGER NOT NULL DEFAULT 0,
  is_blocked           INTEGER NOT NULL DEFAULT 0,
  notes                TEXT NOT NULL DEFAULT '',
  updated_at           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS customer_ledger (
  id              TEXT PRIMARY KEY,
  customer_id     TEXT NOT NULL,
  entry_type      TEXT NOT NULL,
  amount_minor    INTEGER NOT NULL,
  reference_id    TEXT,
  notes           TEXT NOT NULL DEFAULT '',
  created_by_name TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reservations (
  id           TEXT PRIMARY KEY,
  guest_name   TEXT NOT NULL,
  guest_phone  TEXT NOT NULL DEFAULT '',
  party_size   INTEGER NOT NULL DEFAULT 2,
  reserved_for INTEGER NOT NULL,
  table_id     TEXT,
  status       TEXT NOT NULL DEFAULT 'BOOKED',
  notes        TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS waitlist_entries (
  id              TEXT PRIMARY KEY,
  guest_name      TEXT NOT NULL,
  guest_phone     TEXT NOT NULL DEFAULT '',
  party_size      INTEGER NOT NULL DEFAULT 2,
  quoted_wait_min INTEGER NOT NULL DEFAULT 15,
  table_id        TEXT,
  status          TEXT NOT NULL DEFAULT 'WAITING',
  notes           TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id                   TEXT PRIMARY KEY,
  order_number         TEXT NOT NULL,
  channel_code         TEXT NOT NULL DEFAULT 'DINE_IN',
  table_id             TEXT,
  table_code           TEXT,
  customer_id          TEXT,
  guest_name           TEXT NOT NULL DEFAULT '',
  guest_phone          TEXT NOT NULL DEFAULT '',
  delivery_address     TEXT NOT NULL DEFAULT '',
  status               TEXT NOT NULL DEFAULT 'OPEN',
  merged_into_order_id TEXT,
  discount_minor       INTEGER NOT NULL DEFAULT 0,
  charges_minor        INTEGER NOT NULL DEFAULT 0,
  notes                TEXT NOT NULL DEFAULT '',
  created_by_name      TEXT NOT NULL DEFAULT '',
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS order_items (
  id                     TEXT PRIMARY KEY,
  order_id               TEXT NOT NULL,
  item_id                TEXT,
  variation_id           TEXT,
  variation_name         TEXT,
  item_name              TEXT NOT NULL,
  category_name          TEXT NOT NULL DEFAULT '',
  dietary_type           TEXT NOT NULL DEFAULT 'VEG',
  kitchen_station        TEXT NOT NULL DEFAULT 'KITCHEN',
  unit_price_minor       INTEGER NOT NULL,
  packing_charge_minor   INTEGER NOT NULL DEFAULT 0,
  container_charge_mode  TEXT NOT NULL DEFAULT 'PER_ITEM',
  qty_thousandths        INTEGER NOT NULL,
  invoiced_qty_th        INTEGER NOT NULL DEFAULT 0,
  tax_group_id           TEXT,
  tax_rate_bps           INTEGER NOT NULL DEFAULT 0,
  tax_inclusive_override INTEGER,
  is_discountable        INTEGER NOT NULL DEFAULT 1,
  modifiers_json         TEXT NOT NULL DEFAULT '[]',
  note                   TEXT NOT NULL DEFAULT '',
  is_complimentary       INTEGER NOT NULL DEFAULT 0,
  kot_status             TEXT NOT NULL DEFAULT 'STAGED',
  void_reason            TEXT,
  approved_by_name       TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kots (
  id              TEXT PRIMARY KEY,
  order_id        TEXT NOT NULL,
  kot_number      TEXT NOT NULL,
  kot_type        TEXT NOT NULL,
  kds_status      TEXT NOT NULL DEFAULT 'PENDING',
  reprint_count   INTEGER NOT NULL DEFAULT 0,
  items_json      TEXT NOT NULL DEFAULT '[]',
  created_by_name TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS invoices (
  id                  TEXT PRIMARY KEY,
  order_id            TEXT NOT NULL,
  invoice_number      TEXT NOT NULL UNIQUE,
  invoice_type        TEXT NOT NULL DEFAULT 'BILL_OF_SUPPLY',
  split_group_id      TEXT,
  split_label         TEXT,
  subtotal_minor      INTEGER NOT NULL DEFAULT 0,
  discount_minor      INTEGER NOT NULL DEFAULT 0,
  charges_minor       INTEGER NOT NULL DEFAULT 0,
  tax_minor           INTEGER NOT NULL DEFAULT 0,
  round_off_minor     INTEGER NOT NULL DEFAULT 0,
  grand_total_minor   INTEGER NOT NULL DEFAULT 0,
  paid_minor          INTEGER NOT NULL DEFAULT 0,
  refunded_minor      INTEGER NOT NULL DEFAULT 0,
  tax_breakdown_json  TEXT NOT NULL DEFAULT '[]',
  lines_json          TEXT NOT NULL DEFAULT '[]',
  status              TEXT NOT NULL DEFAULT 'UNPAID',
  supply_type         TEXT NOT NULL DEFAULT 'B2C',
  buyer_tax_id        TEXT,
  customer_id         TEXT,
  reprint_count       INTEGER NOT NULL DEFAULT 0,
  original_printed_at INTEGER,
  created_by_name     TEXT NOT NULL DEFAULT '',
  created_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS payments (
  id              TEXT PRIMARY KEY,
  invoice_id      TEXT NOT NULL,
  order_id        TEXT NOT NULL,
  payment_type    TEXT NOT NULL DEFAULT 'PAYMENT',
  tender_type     TEXT NOT NULL,
  amount_minor    INTEGER NOT NULL,
  tendered_minor  INTEGER,
  tip_minor       INTEGER NOT NULL DEFAULT 0,
  psp_ref         TEXT,
  customer_id     TEXT,
  created_by_name TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pos_audit_logs (
  id               TEXT PRIMARY KEY,
  action           TEXT NOT NULL,
  entity_type      TEXT NOT NULL,
  entity_id        TEXT,
  actor_name       TEXT NOT NULL DEFAULT '',
  approved_by_name TEXT,
  reason           TEXT NOT NULL DEFAULT '',
  metadata_json    TEXT NOT NULL DEFAULT '{}',
  created_at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_outbox (
  seq_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id     TEXT NOT NULL UNIQUE,
  event_type   TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'PENDING',
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  created_at   INTEGER NOT NULL,
  synced_at    INTEGER
);

-- Milestone 2D Operational Tables (Printers, Print Jobs, Shifts, Z-Reports, LAN Hub)
CREATE TABLE IF NOT EXISTS printers (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  connection_type     TEXT NOT NULL DEFAULT 'TCP_9100',
  address             TEXT NOT NULL DEFAULT '',
  port                INTEGER NOT NULL DEFAULT 9100,
  paper_width_mm      INTEGER NOT NULL DEFAULT 80,
  fallback_printer_id TEXT,
  opens_cash_drawer   INTEGER NOT NULL DEFAULT 0,
  is_active           INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS print_jobs (
  id           TEXT PRIMARY KEY,
  job_type     TEXT NOT NULL,
  printer_id   TEXT,
  reference_id TEXT,
  payload_text TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'PENDING',
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  created_at   INTEGER NOT NULL,
  printed_at   INTEGER
);

CREATE TABLE IF NOT EXISTS cash_shifts (
  id                  TEXT PRIMARY KEY,
  opened_by_name      TEXT NOT NULL DEFAULT '',
  closed_by_name      TEXT,
  opening_cash_minor  INTEGER NOT NULL DEFAULT 0,
  cash_events_json    TEXT NOT NULL DEFAULT '[]',
  expected_cash_minor INTEGER,
  counted_cash_minor  INTEGER,
  variance_minor      INTEGER,
  status              TEXT NOT NULL DEFAULT 'OPEN',
  opened_at           INTEGER NOT NULL,
  closed_at           INTEGER
);

CREATE TABLE IF NOT EXISTS day_end_reports (
  id                    TEXT PRIMARY KEY,
  business_date         TEXT NOT NULL,
  bill_count            INTEGER NOT NULL DEFAULT 0,
  bill_seq_min          TEXT,
  bill_seq_max          TEXT,
  grand_total_sum_minor INTEGER NOT NULL DEFAULT 0,
  tax_total_minor       INTEGER NOT NULL DEFAULT 0,
  discount_total_minor  INTEGER NOT NULL DEFAULT 0,
  tender_breakdown_json TEXT NOT NULL DEFAULT '{}',
  denomination_json     TEXT NOT NULL DEFAULT '{}',
  expected_cash_minor   INTEGER NOT NULL DEFAULT 0,
  counted_cash_minor    INTEGER NOT NULL DEFAULT 0,
  variance_minor        INTEGER NOT NULL DEFAULT 0,
  closed_by_name        TEXT NOT NULL DEFAULT '',
  created_at            INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS lan_clients (
  id           TEXT PRIMARY KEY,
  device_name  TEXT NOT NULL,
  role         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  status       TEXT NOT NULL DEFAULT 'ACTIVE',
  paired_at    INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS lan_pairing_code (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  pairing_code TEXT NOT NULL,
  expires_at   INTEGER NOT NULL
);
