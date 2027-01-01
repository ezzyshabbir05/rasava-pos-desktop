PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;
PRAGMA wal_autocheckpoint = 1000;

-- =====================================================================
-- Local Device Identity, Outlet Snapshot, License Lease & Sync Logs
-- =====================================================================

CREATE TABLE IF NOT EXISTS device_identity (
  id                 INTEGER PRIMARY KEY CHECK (id = 1),
  device_id          TEXT NOT NULL,
  tenant_id          TEXT NOT NULL,
  outlet_id          TEXT NOT NULL,
  device_code        TEXT NOT NULL,
  device_name        TEXT NOT NULL,
  device_role        TEXT NOT NULL,
  device_status      TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (device_status IN ('ACTIVE', 'REVOKED', 'UNLINKED')),
  device_privkey_b64 TEXT NOT NULL,
  device_pubkey_b64  TEXT NOT NULL,
  device_token       TEXT NOT NULL,
  server_kid         TEXT NOT NULL,
  server_pubkey_b64  TEXT NOT NULL,
  paired_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outlet_snapshot (
  outlet_id               TEXT PRIMARY KEY,
  tenant_id               TEXT NOT NULL,
  outlet_code             TEXT NOT NULL,
  trade_name              TEXT NOT NULL,
  legal_name              TEXT NOT NULL,
  gstin                   TEXT,
  gst_state_code          TEXT,
  fssai_number            TEXT,
  address_line1           TEXT NOT NULL,
  city                    TEXT NOT NULL,
  state_name              TEXT NOT NULL,
  pincode                 TEXT NOT NULL,
  phone                   TEXT NOT NULL,
  day_cutoff_hour         INTEGER NOT NULL DEFAULT 4 CHECK (day_cutoff_hour BETWEEN 0 AND 12),
  synced_at               INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS license_state (
  id                  INTEGER PRIMARY KEY CHECK (id = 1),
  license_lease_jwt   TEXT NOT NULL,
  plan_code           TEXT,
  plan_name           TEXT,
  status              TEXT NOT NULL,
  valid_until_utc     INTEGER NOT NULL,
  grace_until_utc     INTEGER NOT NULL,
  license_version     INTEGER NOT NULL,
  last_cloud_sync_utc INTEGER NOT NULL,
  last_seen_wall_utc  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  status     TEXT NOT NULL,
  message    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sync_logs_created ON sync_logs(created_at DESC);

-- =====================================================================
-- Cloud -> Master PC Delta Sync Cursors, Settings & Staff
-- =====================================================================

CREATE TABLE IF NOT EXISTS sync_cursors (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  settings_version INTEGER NOT NULL DEFAULT 0,
  staff_version    INTEGER NOT NULL DEFAULT 0,
  catalog_version  INTEGER NOT NULL DEFAULT 0,
  tables_version    INTEGER NOT NULL DEFAULT 0,
  inventory_version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS outlet_settings (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  payload    TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reference_bundles (
  bundle_key TEXT PRIMARY KEY,
  payload    TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS staff_roles (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  is_owner_role    INTEGER NOT NULL DEFAULT 0 CHECK (is_owner_role IN (0, 1)),
  max_discount_bps INTEGER NOT NULL DEFAULT 0 CHECK (max_discount_bps BETWEEN 0 AND 10000),
  max_void_minor   INTEGER NOT NULL DEFAULT 0 CHECK (max_void_minor >= 0)
);

CREATE TABLE IF NOT EXISTS staff_role_permissions (
  role_id         TEXT NOT NULL REFERENCES staff_roles(id) ON DELETE CASCADE,
  permission_code TEXT NOT NULL,
  PRIMARY KEY (role_id, permission_code)
);

CREATE TABLE IF NOT EXISTS staff_members (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  full_name     TEXT NOT NULL,
  role_id       TEXT NOT NULL REFERENCES staff_roles(id) ON DELETE RESTRICT,
  pos_pin_hash  TEXT NOT NULL,
  is_active     INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  version       INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_staff_members_role ON staff_members(role_id);

CREATE TABLE IF NOT EXISTS staff_sessions (
  token_hash      TEXT PRIMARY KEY,
  staff_member_id TEXT NOT NULL REFERENCES staff_members(id) ON DELETE CASCADE,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_staff_sessions_member ON staff_sessions(staff_member_id);

-- =====================================================================
-- Floorplan Mirror (Sections & Dining Tables)
-- =====================================================================

CREATE TABLE IF NOT EXISTS floor_sections (
  id            TEXT PRIMARY KEY,
  outlet_id     TEXT NOT NULL,
  name          TEXT NOT NULL,
  display_order INTEGER NOT NULL DEFAULT 1,
  is_active     INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  version       INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_floor_sections_order ON floor_sections(is_active, display_order);

CREATE TABLE IF NOT EXISTS dining_tables (
  id            TEXT PRIMARY KEY,
  outlet_id     TEXT NOT NULL,
  section_id    TEXT REFERENCES floor_sections(id) ON DELETE RESTRICT,
  table_code    TEXT NOT NULL,
  seat_capacity INTEGER CHECK (seat_capacity IS NULL OR seat_capacity BETWEEN 1 AND 500),
  display_order INTEGER NOT NULL DEFAULT 1,
  is_active     INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  version       INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_dining_tables_section ON dining_tables(section_id, is_active, display_order);

-- Live pre-order seating state (Petpooja-style).
-- Kept separate from dining_tables so cloud floorplan sync (`DELETE FROM dining_tables`) never wipes seated guests.
CREATE TABLE IF NOT EXISTS table_sessions (
  table_id        TEXT PRIMARY KEY,
  customer_id     TEXT,
  guest_name      TEXT NOT NULL DEFAULT '',
  guest_phone     TEXT NOT NULL DEFAULT '',
  party_size      INTEGER NOT NULL DEFAULT 2 CHECK (party_size BETWEEN 1 AND 50),
  waiter_name     TEXT NOT NULL DEFAULT '',
  notes           TEXT NOT NULL DEFAULT '',
  active_order_id TEXT,
  seated_at       INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_table_sessions_order
  ON table_sessions(active_order_id) WHERE active_order_id IS NOT NULL;

-- =====================================================================
-- Outlet-Owned Menu Mirror (Schedules, Variation Library, Overrides)
-- =====================================================================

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

CREATE TABLE IF NOT EXISTS menu_categories (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  image_url     TEXT,
  schedule_id   TEXT REFERENCES menu_schedules(id) ON DELETE SET NULL,
  display_order INTEGER NOT NULL DEFAULT 1,
  is_active     INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  version       INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_menu_categories_order ON menu_categories(is_active, display_order);

CREATE TABLE IF NOT EXISTS menu_items (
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
CREATE INDEX IF NOT EXISTS idx_menu_items_category ON menu_items(category_id, is_active, display_order);
CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_items_short_code
  ON menu_items(lower(short_code)) WHERE short_code IS NOT NULL AND is_active = 1;
CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_items_barcode
  ON menu_items(lower(barcode)) WHERE barcode IS NOT NULL AND is_active = 1;
CREATE INDEX IF NOT EXISTS idx_menu_items_avail ON menu_items(is_active, is_available);
CREATE INDEX IF NOT EXISTS idx_menu_items_unavailable_expiry ON menu_items(auto_turn_on_at) WHERE is_available = 0 AND auto_turn_on_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS menu_item_variations (
  id                   TEXT PRIMARY KEY,
  menu_item_id         TEXT NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  template_id          TEXT REFERENCES variation_templates(id) ON DELETE SET NULL,
  department           TEXT,
  name                 TEXT NOT NULL,
  short_code           TEXT,
  barcode              TEXT,
  mrp_minor            INTEGER CHECK (mrp_minor IS NULL OR mrp_minor >= 0),
  price_minor          INTEGER NOT NULL DEFAULT 0 CHECK (price_minor >= 0),
  packing_charge_minor INTEGER CHECK (packing_charge_minor IS NULL OR packing_charge_minor >= 0),
  gst_rate_bps         INTEGER CHECK (gst_rate_bps IS NULL OR gst_rate_bps BETWEEN 0 AND 10000),
  kitchen_station      TEXT,
  schedule_id          TEXT REFERENCES menu_schedules(id) ON DELETE SET NULL,
  is_default           INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  is_available         INTEGER NOT NULL DEFAULT 1 CHECK (is_available IN (0, 1)),
  auto_turn_on_at      TEXT,
  is_active            INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  display_order        INTEGER NOT NULL DEFAULT 1,
  version              INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_menu_item_variations_item ON menu_item_variations(menu_item_id, is_active, display_order);
CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_item_variations_short_code
  ON menu_item_variations(lower(short_code)) WHERE short_code IS NOT NULL AND is_active = 1;
CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_item_variations_barcode
  ON menu_item_variations(lower(barcode)) WHERE barcode IS NOT NULL AND is_active = 1;
CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_item_variations_one_default
  ON menu_item_variations(menu_item_id) WHERE is_default = 1 AND is_active = 1;
CREATE INDEX IF NOT EXISTS idx_menu_item_variations_unavailable_expiry ON menu_item_variations(auto_turn_on_at) WHERE is_available = 0 AND auto_turn_on_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS addon_groups (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  description        TEXT NOT NULL DEFAULT '',
  is_required        INTEGER NOT NULL DEFAULT 0 CHECK (is_required IN (0, 1)),
  min_choices        INTEGER NOT NULL DEFAULT 0 CHECK (min_choices >= 0),
  max_choices        INTEGER CHECK (max_choices IS NULL OR max_choices >= 1),
  allow_repeat       INTEGER NOT NULL DEFAULT 0 CHECK (allow_repeat IN (0, 1)),
  max_qty_per_option INTEGER CHECK (max_qty_per_option IS NULL OR (max_qty_per_option >= 1 AND max_qty_per_option <= 50)),
  display_order      INTEGER NOT NULL DEFAULT 1,
  is_active          INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  version            INTEGER NOT NULL DEFAULT 1,
  CHECK (max_choices IS NULL OR min_choices <= max_choices)
);
CREATE INDEX IF NOT EXISTS idx_addon_groups_name ON addon_groups(is_active, name);

CREATE TABLE IF NOT EXISTS addon_options (
  id              TEXT PRIMARY KEY,
  addon_group_id  TEXT NOT NULL REFERENCES addon_groups(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  short_code      TEXT,
  dietary_type    TEXT NOT NULL DEFAULT 'VEG' CHECK (dietary_type IN ('VEG', 'NON_VEG', 'EGG')),
  price_minor     INTEGER NOT NULL DEFAULT 0 CHECK (price_minor >= 0),
  is_default      INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  is_available    INTEGER NOT NULL DEFAULT 1 CHECK (is_available IN (0, 1)),
  auto_turn_on_at TEXT,
  is_active       INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  display_order   INTEGER NOT NULL DEFAULT 1,
  version         INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_addon_options_group ON addon_options(addon_group_id, is_active, display_order);
CREATE INDEX IF NOT EXISTS idx_addon_options_unavailable_expiry ON addon_options(auto_turn_on_at) WHERE is_available = 0 AND auto_turn_on_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS menu_item_addon_groups (
  id                     TEXT PRIMARY KEY,
  menu_item_id           TEXT NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  menu_item_variation_id TEXT REFERENCES menu_item_variations(id) ON DELETE CASCADE,
  addon_group_id         TEXT NOT NULL REFERENCES addon_groups(id) ON DELETE CASCADE,
  min_choices_override   INTEGER CHECK (min_choices_override IS NULL OR min_choices_override >= 0),
  max_choices_override   INTEGER CHECK (max_choices_override IS NULL OR max_choices_override >= 1),
  allow_repeat_override  INTEGER CHECK (allow_repeat_override IS NULL OR allow_repeat_override IN (0, 1)),
  display_order          INTEGER NOT NULL DEFAULT 1,
  CHECK (min_choices_override IS NULL OR max_choices_override IS NULL OR min_choices_override <= max_choices_override)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_item_addon_groups_unique
  ON menu_item_addon_groups(menu_item_id, COALESCE(menu_item_variation_id, ''), addon_group_id);
CREATE INDEX IF NOT EXISTS idx_menu_item_addon_groups_item ON menu_item_addon_groups(menu_item_id, display_order);

CREATE TABLE IF NOT EXISTS pending_availability_updates (
  target_type     TEXT NOT NULL CHECK (target_type IN ('ITEM', 'VARIATION', 'ADDON_OPTION')),
  target_id       TEXT NOT NULL,
  is_available    INTEGER NOT NULL CHECK (is_available IN (0, 1)),
  auto_turn_on_at TEXT,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (target_type, target_id)
);

CREATE TABLE IF NOT EXISTS menu_item_price_overrides (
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
CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_item_price_overrides_unique
  ON menu_item_price_overrides(
    menu_item_id,
    COALESCE(menu_item_variation_id, ''),
    COALESCE(section_id, ''),
    COALESCE(channel_code, '')
  );
CREATE INDEX IF NOT EXISTS idx_menu_item_price_overrides_lookup ON menu_item_price_overrides(menu_item_id, menu_item_variation_id);

-- =====================================================================
-- Offline-First Operational Tables (Orders, KOTs, Billing, Khata, Outbox)
-- =====================================================================

CREATE TABLE IF NOT EXISTS sequence_counters (
  counter_key   TEXT PRIMARY KEY,
  last_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_sequence >= 0)
);

CREATE TABLE IF NOT EXISTS customers (
  id                   TEXT PRIMARY KEY,
  display_name         TEXT NOT NULL,
  phone                TEXT NOT NULL,
  email                TEXT,
  gstin                TEXT,
  credit_limit_minor   INTEGER NOT NULL DEFAULT 0 CHECK (credit_limit_minor >= 0),
  credit_balance_minor INTEGER NOT NULL DEFAULT 0,
  is_credit_allowed    INTEGER NOT NULL DEFAULT 0 CHECK (is_credit_allowed IN (0, 1)),
  is_blocked           INTEGER NOT NULL DEFAULT 0 CHECK (is_blocked IN (0, 1)),
  notes                TEXT NOT NULL DEFAULT '',
  updated_at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone);

CREATE TABLE IF NOT EXISTS customer_ledger_entries (
  id              TEXT PRIMARY KEY,
  customer_id     TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  entry_type      TEXT NOT NULL CHECK (entry_type IN ('DEBIT_SALE', 'CREDIT_PAYMENT', 'ADJUSTMENT')),
  amount_minor    INTEGER NOT NULL CHECK (entry_type = 'ADJUSTMENT' OR amount_minor > 0),
  reference_id    TEXT,
  notes           TEXT NOT NULL DEFAULT '',
  created_by_name TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_customer_ledger_customer ON customer_ledger_entries(customer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS reservations (
  id           TEXT PRIMARY KEY,
  guest_name   TEXT NOT NULL,
  guest_phone  TEXT NOT NULL DEFAULT '',
  party_size   INTEGER NOT NULL DEFAULT 2 CHECK (party_size > 0),
  reserved_for INTEGER NOT NULL,
  table_id     TEXT,
  status       TEXT NOT NULL DEFAULT 'BOOKED' CHECK (status IN ('BOOKED', 'SEATED', 'COMPLETED', 'CANCELLED', 'NO_SHOW')),
  notes        TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reservations_time ON reservations(reserved_for DESC);

CREATE TABLE IF NOT EXISTS waitlist_entries (
  id                  TEXT PRIMARY KEY,
  guest_name          TEXT NOT NULL,
  guest_phone         TEXT NOT NULL DEFAULT '',
  party_size          INTEGER NOT NULL DEFAULT 2 CHECK (party_size > 0),
  quoted_wait_minutes INTEGER NOT NULL DEFAULT 15 CHECK (quoted_wait_minutes >= 0),
  table_id            TEXT,
  status              TEXT NOT NULL DEFAULT 'WAITING' CHECK (status IN ('WAITING', 'SEATED', 'LEFT', 'CANCELLED')),
  notes               TEXT NOT NULL DEFAULT '',
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_waitlist_status ON waitlist_entries(status, created_at DESC);

CREATE TABLE IF NOT EXISTS orders (
  id                   TEXT PRIMARY KEY,
  order_number         TEXT NOT NULL UNIQUE,
  order_channel_code   TEXT NOT NULL DEFAULT 'DINE_IN' CHECK (order_channel_code = upper(order_channel_code)),
  table_id             TEXT,
  table_code           TEXT,
  customer_id          TEXT,
  guest_name           TEXT NOT NULL DEFAULT '',
  guest_phone          TEXT NOT NULL DEFAULT '',
  delivery_address     TEXT NOT NULL DEFAULT '',
  status               TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('HOLD', 'OPEN', 'BILLED', 'CLOSED', 'CANCELLED')),
  parent_order_id      TEXT,
  merged_into_order_id TEXT,
  discount_minor       INTEGER NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  charges_minor        INTEGER NOT NULL DEFAULT 0 CHECK (charges_minor >= 0),
  applied_charges      TEXT NOT NULL DEFAULT '[]',
  packing_waived       INTEGER NOT NULL DEFAULT 0 CHECK (packing_waived IN (0, 1)),
  estimate_print_count INTEGER NOT NULL DEFAULT 0 CHECK (estimate_print_count >= 0),
  notes                TEXT NOT NULL DEFAULT '',
  created_by_name      TEXT NOT NULL DEFAULT '',
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_status_updated ON orders(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_table_active ON orders(table_id) WHERE table_id IS NOT NULL AND status IN ('HOLD', 'OPEN', 'BILLED');

CREATE TABLE IF NOT EXISTS order_items (
  id                            TEXT PRIMARY KEY,
  order_id                      TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_item_id                  TEXT,
  menu_item_variation_id        TEXT,
  variation_name                TEXT,
  item_name                     TEXT NOT NULL,
  kot_print_name                TEXT,
  hsn_sac_code                  TEXT,
  category_name                 TEXT NOT NULL DEFAULT '',
  dietary_type                  TEXT NOT NULL DEFAULT 'VEG' CHECK (dietary_type IN ('VEG', 'NON_VEG', 'EGG')),
  kitchen_station               TEXT NOT NULL DEFAULT 'KITCHEN',
  unit_price_minor              INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  packing_charge_minor          INTEGER NOT NULL DEFAULT 0 CHECK (packing_charge_minor >= 0),
  packing_charge_mode           TEXT NOT NULL DEFAULT 'PER_ITEM' CHECK (packing_charge_mode IN ('PER_ITEM', 'FLAT')),
  quantity_thousandths          INTEGER NOT NULL CHECK (quantity_thousandths >= 0),
  tax_rate_bps                  INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bps BETWEEN 0 AND 10000),
  is_tax_inclusive              INTEGER CHECK (is_tax_inclusive IS NULL OR is_tax_inclusive IN (0, 1)),
  is_discountable               INTEGER NOT NULL DEFAULT 1 CHECK (is_discountable IN (0, 1)),
  selected_modifiers            TEXT NOT NULL DEFAULT '[]',
  note                          TEXT NOT NULL DEFAULT '',
  is_complimentary              INTEGER NOT NULL DEFAULT 0 CHECK (is_complimentary IN (0, 1)),
  kitchen_status                TEXT NOT NULL DEFAULT 'STAGED'
                                CHECK (kitchen_status IN ('STAGED', 'PENDING', 'PREPARING', 'READY', 'SERVED', 'VOID')),
  void_reason                   TEXT,
  approved_by_name              TEXT,
  kot_id                        TEXT,
  created_at                    INTEGER NOT NULL,
  updated_at                    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_items_order_status ON order_items(order_id, kitchen_status);
CREATE INDEX IF NOT EXISTS idx_order_items_kot ON order_items(kot_id) WHERE kot_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS kitchen_order_tickets (
  id              TEXT PRIMARY KEY,
  order_id        TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kot_number      TEXT NOT NULL UNIQUE,
  station_code    TEXT NOT NULL DEFAULT 'KITCHEN' CHECK (station_code = upper(station_code)),
  kot_type        TEXT NOT NULL CHECK (kot_type IN ('NEW', 'ADDON', 'VOID')),
  kitchen_status  TEXT NOT NULL DEFAULT 'PENDING' CHECK (kitchen_status IN ('PENDING', 'PREPARING', 'READY', 'SERVED', 'VOID')),
  reprint_count   INTEGER NOT NULL DEFAULT 0 CHECK (reprint_count >= 0),
  items           TEXT NOT NULL DEFAULT '[]',
  created_by_name TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kot_order ON kitchen_order_tickets(order_id);
CREATE INDEX IF NOT EXISTS idx_kot_station_status ON kitchen_order_tickets(station_code, kitchen_status, created_at DESC)
  WHERE kitchen_status IN ('PENDING', 'PREPARING', 'READY');
CREATE INDEX IF NOT EXISTS idx_kot_active_status ON kitchen_order_tickets(kitchen_status, created_at DESC)
  WHERE kitchen_status IN ('PENDING', 'PREPARING', 'READY');

CREATE TABLE IF NOT EXISTS invoices (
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
  status              TEXT NOT NULL DEFAULT 'UNPAID' CHECK (status IN ('UNPAID', 'PARTIAL', 'PAID', 'CANCELLED')),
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
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_one_active_per_order
  ON invoices(order_id)
  WHERE status != 'CANCELLED' AND invoice_type != 'CREDIT_NOTE';
CREATE INDEX IF NOT EXISTS idx_invoices_order_status ON invoices(order_id, status);
CREATE INDEX IF NOT EXISTS idx_invoices_created ON invoices(created_at DESC);

CREATE TABLE IF NOT EXISTS payments (
  id              TEXT PRIMARY KEY,
  invoice_id      TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  order_id        TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  payment_type    TEXT NOT NULL DEFAULT 'PAYMENT' CHECK (payment_type IN ('PAYMENT', 'REFUND')),
  tender_type     TEXT NOT NULL CHECK (tender_type = upper(tender_type)),
  amount_minor    INTEGER NOT NULL CHECK (amount_minor >= 0),
  tendered_minor  INTEGER CHECK (tendered_minor IS NULL OR tendered_minor >= 0),
  tip_minor       INTEGER NOT NULL DEFAULT 0 CHECK (tip_minor >= 0),
  psp_ref         TEXT,
  customer_id     TEXT,
  created_by_name TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_invoice ON payments(invoice_id);
CREATE INDEX IF NOT EXISTS idx_payments_order ON payments(order_id);

CREATE TABLE IF NOT EXISTS pos_audit_logs (
  id               TEXT PRIMARY KEY,
  action           TEXT NOT NULL,
  entity_type      TEXT NOT NULL,
  entity_id        TEXT,
  actor_name       TEXT NOT NULL DEFAULT '',
  approved_by_name TEXT,
  reason           TEXT NOT NULL DEFAULT '',
  metadata         TEXT NOT NULL DEFAULT '{}',
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pos_audit_logs_created ON pos_audit_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS sync_outbox (
  seq_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id     TEXT NOT NULL UNIQUE,
  event_type   TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SYNCED', 'QUARANTINED')),
  attempts     INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error   TEXT,
  created_at   INTEGER NOT NULL,
  synced_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sync_outbox_status_seq ON sync_outbox(status, seq_id ASC);

-- =====================================================================
-- Printers, Shifts, Day-End Z-Reports & LAN Hub
-- =====================================================================

CREATE TABLE IF NOT EXISTS printers (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  connection_type     TEXT NOT NULL DEFAULT 'TCP_9100',
  address             TEXT NOT NULL DEFAULT '',
  port                INTEGER NOT NULL DEFAULT 9100 CHECK (port BETWEEN 1 AND 65535),
  paper_width_mm      INTEGER NOT NULL DEFAULT 80 CHECK (paper_width_mm BETWEEN 40 AND 120),
  fallback_printer_id TEXT REFERENCES printers(id) ON DELETE SET NULL,
  opens_cash_drawer   INTEGER NOT NULL DEFAULT 0 CHECK (opens_cash_drawer IN (0, 1)),
  print_roles         TEXT NOT NULL DEFAULT '["RECEIPT","KOT","VOID_KOT","Z_REPORT"]',
  station_codes       TEXT NOT NULL DEFAULT '[]',
  copies              INTEGER NOT NULL DEFAULT 1 CHECK (copies BETWEEN 1 AND 5),
  is_active           INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))
);

CREATE TABLE IF NOT EXISTS print_jobs (
  id            TEXT PRIMARY KEY,
  job_type      TEXT NOT NULL,
  printer_id    TEXT REFERENCES printers(id) ON DELETE SET NULL,
  reference_id  TEXT,
  payload_text  TEXT NOT NULL,
  raw_bytes_b64 TEXT,
  status        TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PRINTING', 'PRINTED', 'FAILED')),
  attempts      INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error    TEXT,
  created_at    INTEGER NOT NULL,
  printed_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_print_jobs_status_created ON print_jobs(status, created_at ASC);

CREATE TABLE IF NOT EXISTS cash_shifts (
  id                  TEXT PRIMARY KEY,
  opened_by_name      TEXT NOT NULL DEFAULT '',
  closed_by_name      TEXT,
  opening_cash_minor  INTEGER NOT NULL DEFAULT 0 CHECK (opening_cash_minor >= 0),
  cash_events         TEXT NOT NULL DEFAULT '[]',
  expected_cash_minor INTEGER,
  counted_cash_minor  INTEGER CHECK (counted_cash_minor IS NULL OR counted_cash_minor >= 0),
  variance_minor      INTEGER,
  status              TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
  opened_at           INTEGER NOT NULL,
  closed_at           INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cash_shifts_one_open ON cash_shifts(status) WHERE status = 'OPEN';

CREATE TABLE IF NOT EXISTS day_end_reports (
  id                    TEXT PRIMARY KEY,
  business_date         TEXT NOT NULL,
  bill_count            INTEGER NOT NULL DEFAULT 0 CHECK (bill_count >= 0),
  bill_seq_min          TEXT,
  bill_seq_max          TEXT,
  grand_total_sum_minor INTEGER NOT NULL DEFAULT 0,
  tax_total_minor       INTEGER NOT NULL DEFAULT 0,
  discount_total_minor  INTEGER NOT NULL DEFAULT 0,
  tender_breakdown      TEXT NOT NULL DEFAULT '{}',
  cash_denominations    TEXT NOT NULL DEFAULT '{}',
  expected_cash_minor   INTEGER NOT NULL DEFAULT 0,
  counted_cash_minor    INTEGER NOT NULL DEFAULT 0,
  variance_minor        INTEGER NOT NULL DEFAULT 0,
  closed_by_name        TEXT NOT NULL DEFAULT '',
  created_at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_day_end_reports_date ON day_end_reports(business_date DESC);

CREATE TABLE IF NOT EXISTS lan_clients (
  id           TEXT PRIMARY KEY,
  device_name  TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  status       TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
  paired_at    INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

-- =====================================================================
-- Track 2 v2: Decoupled Local Inventory Mirror & Append-Only Ledger
-- Live stock = cloud_stock_th + SUM(local_stock_ledger WHERE synced = 0)
-- =====================================================================

CREATE TABLE IF NOT EXISTS inventory_items (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  category          TEXT NOT NULL DEFAULT 'General',
  item_class        TEXT NOT NULL DEFAULT 'RAW'
                    CHECK (item_class IN ('RAW', 'SEMI_FINISHED', 'PACKAGED', 'CONSUMABLE')),
  base_unit_code    TEXT NOT NULL DEFAULT 'g',
  cloud_stock_th    INTEGER NOT NULL DEFAULT 0,
  reorder_level_th  INTEGER NOT NULL DEFAULT 0,
  avg_unit_cost_mp  INTEGER NOT NULL DEFAULT 0,
  track_expiry      INTEGER NOT NULL DEFAULT 0 CHECK (track_expiry IN (0, 1)),
  version           INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS inventory_item_units (
  inventory_item_id   TEXT NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  unit_code           TEXT NOT NULL,
  factor_to_base_th   INTEGER NOT NULL CHECK (factor_to_base_th >= 1),
  is_purchase_default INTEGER NOT NULL DEFAULT 0,
  is_recipe_default   INTEGER NOT NULL DEFAULT 0,
  is_count_default    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (inventory_item_id, unit_code)
);

CREATE TABLE IF NOT EXISTS recipes (
  id              TEXT PRIMARY KEY,
  target_type     TEXT NOT NULL CHECK (target_type IN ('MENU_ITEM', 'VARIATION', 'ADDON_OPTION', 'INVENTORY_ITEM')),
  target_id       TEXT NOT NULL,
  yield_qty_th    INTEGER NOT NULL DEFAULT 1000,
  yield_unit_code TEXT NOT NULL DEFAULT 'pcs',
  version         INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_local_recipes_target ON recipes(target_type, target_id);

CREATE TABLE IF NOT EXISTS recipe_lines (
  recipe_id         TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  inventory_item_id TEXT NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  unit_code         TEXT NOT NULL,
  input_qty_th      INTEGER NOT NULL,
  base_qty_th       INTEGER NOT NULL,
  yield_loss_bps    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (recipe_id, inventory_item_id)
);

CREATE TABLE IF NOT EXISTS local_stock_ledger (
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
CREATE INDEX IF NOT EXISTS idx_local_stock_ledger_item ON local_stock_ledger(inventory_item_id, synced);
CREATE INDEX IF NOT EXISTS idx_local_stock_ledger_ref ON local_stock_ledger(reference_id);
