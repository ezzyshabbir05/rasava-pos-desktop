'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { hash: argon2Hash } = require('@node-rs/argon2');

const protocol = require('./protocol.cjs');
const dpapi = require('./dpapi.cjs');
const lease = require('./lease.cjs');
const escpos = require('./escpos.cjs');
const mdns = require('./mdns.cjs');
const migrations = require('./db/migrations.cjs');
const { LocalDb } = require('./db/index.cjs');
const helpers = require('./db/pos/helpers.cjs');
const ordersMod = require('./db/pos/orders.cjs');
const lanHub = require('./services/lan-hub.cjs');
const { PosRuntime } = require('./runtime.cjs');
const { newUuid, generateSecureToken, businessDateWithCutoff } = require('./utils.cjs');

function makeTempDir(prefix) {
  const dir = path.join(os.tmpdir(), `rasava-${prefix}-${newUuid()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function signTestLease(privateKey, kid, claims) {
  const header = { alg: 'EdDSA', typ: 'RASAVA-LEASE', kid };
  const hB64 = Buffer.from(JSON.stringify(header)).toString('base64url');
  const pB64 = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const input = `${hB64}.${pB64}`;
  const sig = crypto.sign(null, Buffer.from(input, 'utf8'), privateKey);
  return `${input}.${sig.toString('base64url')}`;
}

test('protocol validates LAN version and negotiates skew directions', () => {
  assert.equal(protocol.checkLanProtocolCompat(null).version, 1);
  assert.equal(protocol.checkLanProtocolCompat(1).version, 1);
  assert.equal(protocol.checkLanProtocolCompat(2).version, 2);
  assert.equal(protocol.checkLanProtocolCompat(0).ok, false);

  assert.equal(protocol.negotiateProtocol(1, 1, 1, 1), 'COMPATIBLE');
  assert.equal(protocol.negotiateProtocol(1, 1, 2, 1), 'SOFT_UPDATE');
  assert.equal(protocol.negotiateProtocol(1, 1, 3, 2), 'UPGRADE_REQUIRED');
  assert.equal(protocol.negotiateProtocol(3, 2, 1, 1), 'PEER_TOO_OLD');
});

test('dpapi round-trips device private key', () => {
  const sample = 'dGVzdC1lZDI1NTE5LXByaXZhdGUta2V5LTMydi1ieXRl';
  const wrapped = dpapi.protectSecret(sample);
  if (process.platform === 'win32') {
    assert.ok(wrapped.startsWith(dpapi.DPAPI_PREFIX), `Expected dpapi:v1: prefix, got ${wrapped.slice(0, 12)}`);
  }
  assert.equal(dpapi.unprotectSecret(wrapped), sample);
});

test('lease verifies active, grace, expired, tampered, rollback, binding, and pinned keys', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const pubB64 = spki.subarray(spki.length - 32).toString('base64url');
  const trusted = new Map([['k1', lease.verifyingKeyFromB64Url(pubB64)]]);

  const now = 1800000000;
  const claims = {
    iss: lease.DEFAULT_API_BASE_URL,
    station_id: newUuid(),
    station_code: 'MS-OUT001',
    tenant_id: newUuid(),
    outlet_id: newUuid(),
    status: 'ACTIVE',
    plan_code: 'YEARLY',
    plan_name: 'Yearly Plan',
    valid_until_utc: now + 86400 * 30,
    grace_until_utc: now + 86400 * 37,
    license_version: 1,
    issued_at_utc: now,
    refresh_after_utc: now + 21600,
  };
  const jwt = signTestLease(privateKey, 'k1', claims);
  assert.equal(lease.evaluateOfflineState(jwt, 'ACTIVE', now, now + 60, trusted).state, 'ACTIVE');
  assert.equal(lease.evaluateOfflineState(jwt, 'ACTIVE', now, now + 86400 * 32, trusted).state, 'GRACE_PERIOD');
  assert.equal(lease.evaluateOfflineState(jwt, 'ACTIVE', now, now + 86400 * 40, trusted).state, 'EXPIRED_LOCK');
  assert.equal(lease.evaluateOfflineState(jwt, 'ACTIVE', now, now - 3600, trusted).state, 'CLOCK_TAMPER_LOCK');
  assert.equal(lease.evaluateOfflineState(jwt, 'REVOKED', now, now, trusted).state, 'REVOKED');

  const badParts = jwt.split('.');
  badParts[1] = Buffer.from(JSON.stringify({ ...claims, valid_until_utc: claims.valid_until_utc + 86400 * 365 })).toString('base64url');
  assert.equal(lease.evaluateOfflineState(badParts.join('.'), 'ACTIVE', now, now, trusted).state, 'TAMPERED_LOCK');

  assert.equal(lease.evaluateOfflineStateBound({
    leaseJwt: jwt, deviceStatus: 'ACTIVE',
    expectedStationId: claims.station_id, expectedTenantId: claims.tenant_id, expectedOutletId: claims.outlet_id,
    lastSeenWallUtc: now, nowUtc: now + 60,
  }, trusted).state, 'ACTIVE');

  assert.equal(lease.evaluateOfflineStateBound({
    leaseJwt: jwt, deviceStatus: 'ACTIVE',
    expectedStationId: newUuid(), expectedTenantId: claims.tenant_id, expectedOutletId: claims.outlet_id,
    lastSeenWallUtc: now, nowUtc: now + 60,
  }, trusted).state, 'TAMPERED_LOCK');

  assert.equal(lease.isPinnedServerKeyValid(lease.PINNED_SERVER_KID, pubB64), false);
  assert.equal(lease.isPinnedServerKeyValid(lease.PINNED_SERVER_KID, lease.PINNED_SERVER_PUBKEY_B64), true);

  // Unknown future license status must not tamper lock
  const futureJwt = signTestLease(privateKey, 'k1', { ...claims, status: 'TRIAL_PROMO_V2' });
  const futureRes = lease.evaluateOfflineState(futureJwt, 'ACTIVE', now, now, trusted);
  assert.equal(futureRes.state, 'ACTIVE');
  assert.equal(futureRes.claims.status, 'TRIAL_PROMO_V2');
});

test('migrations: fresh DB, newer schema refusal, and v1 upgrade with backup', () => {
  const dir = makeTempDir('mig');
  try {
    const dbPath = path.join(dir, 'fresh.db');
    const conn = new DatabaseSync(dbPath);
    const report = migrations.runMigrations(conn, dbPath, '0.1.0');
    assert.equal(report.fromVersion, 0);
    assert.equal(report.toVersion, protocol.LATEST_SCHEMA_VERSION);
    assert.equal(migrations.columnExists(conn, 'lan_clients', 'app_version'), true);
    assert.equal(migrations.columnExists(conn, 'pending_availability_updates', 'attempts'), true);
    conn.close();

    const newerPath = path.join(dir, 'newer.db');
    const nConn = new DatabaseSync(newerPath);
    nConn.exec('PRAGMA user_version = 99;');
    assert.throws(() => migrations.runMigrations(nConn, newerPath, '0.1.0'), /SCHEMA_NEWER_THAN_BINARY/);
    nConn.close();

    const upDir = path.join(dir, 'upgrade');
    fs.mkdirSync(upDir, { recursive: true });
    const upPath = path.join(upDir, 'v1.db');
    const uConn = new DatabaseSync(upPath);
    uConn.exec(fs.readFileSync(path.join(__dirname, 'db', 'schema.sql'), 'utf8'));
    uConn.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    uConn.exec('PRAGMA user_version = 1;');
    migrations.setMeta(uConn, 'last_schema_version', '1');
    migrations.setMeta(uConn, 'last_app_version', '0.0.1');
    const upReport = migrations.runMigrations(uConn, upPath, '0.1.0');
    assert.equal(upReport.fromVersion, 1);
    assert.equal(upReport.toVersion, protocol.LATEST_SCHEMA_VERSION);
    assert.equal(upReport.pendingFullResync, true);
    assert.ok(fs.readdirSync(path.join(upDir, 'backups')).length >= 1);
    uConn.close();
  } finally {
    cleanup(dir);
  }
});

test('db hygiene, catalog round-trip, offline availability preservation, and expiry auto-restore', () => {
  const dir = makeTempDir('cat');
  const db = new LocalDb(path.join(dir, 'local.sqlite'));
  try {
    assert.equal(db.quickCheck(), 'ok');
    for (let i = 0; i < 520; i += 1) {
      db.addSyncLog('HEARTBEAT', 'SUCCESS', `tick ${i}`, 1800000000 + i);
    }
    assert.equal(db.listSyncLogs(600).length, 500);
    const b = db.createBackup(path.join(dir, 'backups'), 2);
    assert.ok(b.size_bytes > 0);
    assert.ok(db.latestBackupInfo(path.join(dir, 'backups')));

    const pastIso = '2020-01-01T00:00:00Z';
    const futureIso = '2099-01-01T00:00:00Z';
    db.saveTablesBundle({
      sections: [{ id: 's1', outlet_id: 'o1', name: 'AC Dining', display_order: 1, is_active: true, version: 1 }],
      tables: [{ id: 't1', outlet_id: 'o1', section_id: 's1', table_code: 'T1', seat_capacity: 4, display_order: 1, is_active: true, version: 1 }],
    });
    db.saveCatalogBundle({
      categories: [{ id: 'c1', name: 'Starters', display_order: 1, is_active: true, version: 1 }],
      items: [{ id: 'i1', category_id: 'c1', category_name: 'Starters', name: 'Paneer Tikka', short_code: '101', dietary_type: 'VEG', base_price_minor: 29900, kitchen_station: 'TANDOOR', has_variations: true, is_available: true, is_active: true, version: 2 }],
      menu_item_variations: [{ id: 'v1', menu_item_id: 'i1', name: 'Full', price_minor: 32900, is_default: true, is_available: false, auto_turn_on_at: pastIso, is_active: true, display_order: 1, version: 1 }],
      addon_groups: [{ id: 'ag1', name: 'Toppings', is_required: false, max_choices: 2, allow_repeat: true, is_active: true, version: 1 }],
      addon_options: [
        { id: 'ai_exp', addon_group_id: 'ag1', name: 'Expired Addon', dietary_type: 'VEG', price_minor: 1000, is_available: false, auto_turn_on_at: pastIso, is_active: true, display_order: 1, version: 1 },
        { id: 'ai_fut', addon_group_id: 'ag1', name: 'Future Addon', dietary_type: 'VEG', price_minor: 1000, is_available: false, auto_turn_on_at: futureIso, is_active: true, display_order: 2, version: 1 },
      ],
      menu_item_addon_groups: [{ id: 'l1', menu_item_id: 'i1', menu_item_variation_id: null, addon_group_id: 'ag1', display_order: 1 }],
      price_overrides: [{ id: 'p1', outlet_id: 'o1', menu_item_id: 'i1', menu_item_variation_id: 'v1', section_id: 's1', price_minor: 34900 }],
    });

    const preMenu = db.loadMenuPayload();
    assert.equal(preMenu.menu_item_variations[0].is_available, true);
    assert.equal(preMenu.addon_options.find((a) => a.id === 'ai_exp').is_available, true);
    assert.equal(preMenu.addon_options.find((a) => a.id === 'ai_fut').is_available, false);

    assert.equal(db.setTargetAvailability('ITEM', 'i1', false, null), true);
    db.queuePendingAvailability('ITEM', 'i1', false, null, 1800000000);
    db.saveCatalogBundle({
      categories: [{ id: 'c1', name: 'Starters', display_order: 1, is_active: true, version: 1 }],
      items: [{ id: 'i1', category_id: 'c1', category_name: 'Starters', name: 'Paneer Tikka', short_code: '101', dietary_type: 'VEG', base_price_minor: 29900, kitchen_station: 'TANDOOR', has_variations: true, is_available: true, is_active: true, version: 3 }],
      price_overrides: [],
    });
    const menu = db.loadMenuPayload();
    assert.equal(menu.items[0].is_available, false);
    assert.equal(db.loadFloorplanPayload().tables[0].table_code, 'T1');
    db.wipePairing();
    assert.equal(db.loadMenuPayload().items.length, 0);
  } finally {
    db.close();
    cleanup(dir);
  }
});

test('staff 6-digit POS PIN auth, shared PINs without collision, and pure RBAC caps', async () => {
  const dir = makeTempDir('staff');
  const db = new LocalDb(path.join(dir, 'local.sqlite'));
  try {
    const sharedPinHash = await argon2Hash('482910');
    const now = 1800000000;
    db.saveStaffBundle({
      roles: [
        { id: 'r-own', name: 'Owner', is_owner_role: true, permissions: [], max_discount_bps: 10000, max_void_minor: 10000000 },
        { id: 'r-mgr', name: 'Manager', is_owner_role: false, permissions: ['pos.order', 'pos.settle', 'pos.void_item', 'pos.discount'], max_discount_bps: 5000, max_void_minor: 50000 },
        { id: 'r-csh', name: 'Biller', is_owner_role: false, permissions: ['pos.order', 'pos.settle', 'pos.discount'], max_discount_bps: 1000, max_void_minor: 0 },
      ],
      staff: [
        { id: 's-own', username: 'owner', full_name: 'Aarav', role_id: 'r-own', pos_pin_hash: sharedPinHash, is_active: true, version: 1 },
        { id: 's-mgr', username: 'mgr', full_name: 'Priya', role_id: 'r-mgr', pos_pin_hash: sharedPinHash, is_active: true, version: 1 },
        { id: 's-csh', username: 'csh', full_name: 'Amit', role_id: 'r-csh', pos_pin_hash: sharedPinHash, is_active: true, version: 1 },
      ],
    });
    // Shared 6-digit PIN logs into the exact requested username with zero collision
    const mgrLogin = await db.loginStaffPin('mgr', '482910', now);
    assert.ok(mgrLogin && mgrLogin.token.startsWith('rst_'));
    const cshLogin = await db.loginStaffPin('csh', '482910', now);
    assert.ok(cshLogin && cshLogin.username === 'csh');
    // Non-6-digit PINs are strictly rejected
    assert.equal(await db.loginStaffPin('mgr', '4829', now), null);
    assert.equal(await db.loginStaffPin('mgr', 'Secret123', now), null);

    const eff = db.authenticateStaffToken(mgrLogin.token, now);
    assert.equal(eff.role_name, 'Manager');
    assert.equal(eff.hasPermission('pos.void_item'), true);
    assert.equal(eff.hasPermission('pos.refund'), false);
    assert.deepEqual(db.activeStaffIds().sort(), ['s-csh', 's-mgr', 's-own']);
  } finally {
    db.close();
    cleanup(dir);
  }
});

test('orders, KOT, split, cancel, Khata, reprint, shifts, Z-report, refunds, and IGST', () => {
  const dir = makeTempDir('pos');
  const db = new LocalDb(path.join(dir, 'local.sqlite'));
  try {
    const now = 1800000000;
    db.saveTablesBundle({
      sections: [
        { id: 's1', outlet_id: 'o1', name: 'Non-AC', display_order: 1, is_active: true, version: 1 },
        { id: 's2', outlet_id: 'o1', name: 'AC Hall', display_order: 2, is_active: true, version: 1 },
      ],
      tables: [
        { id: 't1', outlet_id: 'o1', section_id: 's1', table_code: 'T1', seat_capacity: 4, display_order: 1, is_active: true, version: 1 },
        { id: 't2', outlet_id: 'o1', section_id: 's2', table_code: 'A1', seat_capacity: 4, display_order: 1, is_active: true, version: 1 },
        { id: 't3', outlet_id: 'o1', section_id: 's2', table_code: 'A2', seat_capacity: 4, display_order: 2, is_active: true, version: 1 },
      ],
    });
    db.saveCatalogBundle({
      categories: [{ id: 'c1', name: 'Starters', display_order: 1, is_active: true, version: 1 }],
      items: [{ id: 'i1', category_id: 'c1', category_name: 'Starters', name: 'Paneer Tikka', short_code: '101', dietary_type: 'VEG', base_price_minor: 20000, kitchen_station: 'TANDOOR', is_available: true, is_active: true, version: 1 }],
      price_overrides: [{ id: 'p1', outlet_id: 'o1', menu_item_id: 'i1', section_id: 's2', price_minor: 25000 }],
    });

    db.openShift(100000, 'Manager', now);
    const x = db.addCashEvent('OUT', 10000, 'Milk', 'Manager', now + 5);
    assert.equal(x.open_shift.expected_cash_minor, 90000);

    const cust = db.upsertCustomer({
      display_name: 'Rohan Mehta', phone: '9876543210', credit_limit_minor: 100000,
      is_credit_allowed: true, is_blocked: false, notes: '', now_ts: now,
    });
    const ord = db.createOrGetOrder({
      order_channel_code: 'DINE_IN', table_id: 't1', customer_id: cust.id,
      guest_name: 'Rohan Mehta', guest_phone: '9876543210', actor_name: 'Cashier', now_ts: now,
    });
    db.addOrderItem({ order_id: ord.id, item_id: 'i1', quantity_thousandths: 2000, modifiers: [], note: 'Jain', now_ts: now });
    const fired = db.fireKot(ord.id, 'Cashier', now);
    const moved = db.moveOrderTable(ord.id, 't2', 'Cashier', now);
    // Fired item should keep its original price (20000) — only STAGED items reprice!
    assert.equal(moved.items[0].unit_price_minor, 20000);

    const split = db.splitOrderItems(ord.id, [{ order_item_id: fired.items[0].id, quantity_thousandths: 1000 }], 'Cashier', now);
    const sibId = split.sibling.id;
    const b1 = db.generateBill(ord.id, 'Cashier', now);
    const b2 = db.generateBill(sibId, 'Cashier', now);
    assert.throws(() => db.generateBill(ord.id, 'Cashier', now));
    db.cancelInvoice(b2.invoice_id, 'Split changed', 'Cashier', null, now);
    assert.equal(db.getOrderDetail(sibId).status, 'OPEN');

    db.settleInvoice({
      invoice_id: b1.invoice_id, customer_id: cust.id, supply_type: 'B2C', buyer_gstin: null,
      tenders: [{ tender_type: 'CREDIT', amount_minor: 20000, tendered_minor: null, tip_minor: 0, psp_ref: null, customer_id: cust.id }],
      actor_name: 'Cashier', now_ts: now + 10,
    });
    assert.equal(db.listCustomers()[0].credit_balance_minor, 20000);
    assert.equal(db.listTableSessions().length, 1);

    const p1 = db.incrementInvoiceReprint(b1.invoice_id, 'Cashier', null, now + 12);
    assert.equal(p1.is_reprint, false);
    const p2 = db.incrementInvoiceReprint(b1.invoice_id, 'Cashier', null, now + 15);
    assert.equal(p2.is_reprint, true);
    assert.equal(p2.reprint_count, 1);

    const b2Again = db.generateBill(sibId, 'Cashier', now + 20);
    db.settleInvoice({
      invoice_id: b2Again.invoice_id, customer_id: null, supply_type: 'B2C', buyer_gstin: null,
      tenders: [{ tender_type: 'CASH', amount_minor: 20000, tendered_minor: 20000, tip_minor: 0, psp_ref: null, customer_id: null }],
      actor_name: 'Cashier', now_ts: now + 25,
    });
    assert.equal(db.listTableSessions().length, 0);

    const cn = db.issueCreditNoteRefund(b2Again.invoice_id, 5000, null, 'CASH', 'Cold dish', 'Manager', null, [], [], true, now + 30);
    assert.equal(cn.invoice_type, 'CREDIT_NOTE');
    assert.equal(cn.grand_total_minor, 5000);
    assert.throws(() => db.issueCreditNoteRefund(b2Again.invoice_id, 20000, null, 'CASH', 'Too much', 'Manager', null, [], [], true, now + 31));

    // Closed shift: 1000 float - 100 milk + 200 cash sale - 50 cash refund = 1050
    const closed = db.closeShift(105000, 'Manager', now + 40);
    assert.equal(closed.variance_minor, 0);
    const z = db.generateDayEndZReport({ 500: 2, 50: 1 }, 105000, 'Manager', now + 50);
    assert.equal(z.bill_count, 2);
    assert.equal(z.variance_minor, 0);

    // Inter-state B2B IGST check
    assert.ok(helpers.validateIndianGstin('29ABCDE1234F1Z5'));
    assert.throws(() => helpers.validateIndianGstin('BAD'));
    const intra = JSON.stringify([
      { code: 'CGST', name: 'CGST', rate_bps: 250, taxable_minor: 10000, amount_minor: 250 },
      { code: 'SGST', name: 'SGST', rate_bps: 250, taxable_minor: 10000, amount_minor: 250 },
    ]);
    const inter = JSON.parse(helpers.reclassifyTaxBreakdownForSupply(intra, '29', '27ABCDE1234F1Z5', 'B2B'));
    assert.equal(inter.length, 1);
    assert.equal(inter[0].code, 'IGST');
    assert.equal(inter[0].rate_bps, 500);
  } finally {
    db.close();
    cleanup(dir);
  }
});

test('estimate packing GST, zone filter, voluntary opt-in, waiver audit, and add-on validation', () => {
  const dir = makeTempDir('est');
  const db = new LocalDb(path.join(dir, 'local.sqlite'));
  try {
    const now = 1800000000;
    db.saveSettingsBundle({
      outlet_settings: {
        gst_registration_type: 'REGULAR',
        tax_pricing_mode: 'EXCLUSIVE',
        rounding_mode: 'NEAREST_WHOLE',
        custom_charges: [{
          id: 'chg_lounge', label: 'Lounge Contribution', rate_type: 'PERCENT_BPS', rate_value: 500,
          channels: ['DINE_IN'], section_ids: ['s2'], is_voluntary: true, is_taxable: false, default_applied: true, is_active: true,
        }],
      },
    }, now);
    db.saveTablesBundle({
      sections: [
        { id: 's1', outlet_id: 'o1', name: 'Main', display_order: 1, is_active: true, version: 1 },
        { id: 's2', outlet_id: 'o1', name: 'Lounge', display_order: 2, is_active: true, version: 1 },
      ],
      tables: [
        { id: 't1', outlet_id: 'o1', section_id: 's1', table_code: 'T1', seat_capacity: 4, display_order: 1, is_active: true, version: 1 },
        { id: 't2', outlet_id: 'o1', section_id: 's2', table_code: 'L1', seat_capacity: 4, display_order: 2, is_active: true, version: 1 },
      ],
    });
    db.saveCatalogBundle({
      categories: [{ id: 'c1', name: 'Mains', display_order: 1, is_active: true, version: 1 }],
      addon_groups: [{ id: 'ag_req', name: 'Spice', is_required: true, max_choices: 1, allow_repeat: false, is_active: true, version: 1 }],
      addon_options: [{ id: 'ao_mild', addon_group_id: 'ag_req', name: 'Mild', dietary_type: 'VEG', price_minor: 0, is_default: true, is_available: true, is_active: true, display_order: 1, version: 1 }],
      menu_item_addon_groups: [{ id: 'lk1', menu_item_id: 'i1', menu_item_variation_id: null, addon_group_id: 'ag_req', display_order: 1 }],
      items: [{
        id: 'i1', category_id: 'c1', category_name: 'Mains', name: 'Dal Makhani', short_code: '10',
        dietary_type: 'VEG', base_price_minor: 40000, packing_charge_minor: 3000, packing_charge_mode: 'FLAT',
        gst_rate_bps: 500, is_tax_inclusive: false, kitchen_station: 'KITCHEN', is_available: true, is_active: true, version: 1,
      }],
      price_overrides: [],
    });

    const tw = db.createOrGetOrder({ order_channel_code: 'TAKEAWAY', actor_name: 'Cashier', now_ts: now });
    assert.throws(() => db.addOrderItem({ order_id: tw.id, item_id: 'i1', quantity_thousandths: 1000, modifiers: [], note: '', now_ts: now }));
    db.addOrderItem({ order_id: tw.id, item_id: 'i1', quantity_thousandths: 1000, modifiers: [{ addon_option_id: 'ao_mild', price_delta_minor: 9999 }], note: '', now_ts: now });
    assert.equal(db.getOrderDetail(tw.id).items[0].unit_price_minor, 40000);
    db.fireKot(tw.id, 'Cashier', now + 1);
    const est = db.previewEstimate(tw.id, now + 2);
    assert.equal(est.charges_minor, 3000);
    assert.equal(est.tax_minor, 2150);

    const d2 = db.createOrGetOrder({ order_channel_code: 'DINE_IN', table_id: 't2', actor_name: 'Cashier', now_ts: now + 3 });
    db.addOrderItem({ order_id: d2.id, item_id: 'i1', quantity_thousandths: 1000, modifiers: [{ addon_option_id: 'ao_mild' }], note: '', now_ts: now + 4 });
    assert.equal(db.previewEstimate(d2.id, now + 5).charges_minor, 0);
    const opted = db.updateCheckCharges(d2.id, { action: 'toggle_outlet_charge', charge_id: 'chg_lounge', applied: true }, 'Cashier', null, now + 6);
    assert.equal(opted.estimate.charges_minor, 2000);
    assert.equal(opted.estimate.tax_minor, 2000);
    const waived = db.updateCheckCharges(d2.id, { action: 'toggle_outlet_charge', charge_id: 'chg_lounge', applied: false, reason: 'Guest declined' }, 'Manager', null, now + 7);
    assert.equal(waived.estimate.charges_minor, 0);
  } finally {
    db.close();
    cleanup(dir);
  }
});

test('KOT prefix daily cutoff and daily queue tokens', () => {
  const dir = makeTempDir('cap');
  const db = new LocalDb(path.join(dir, 'local.sqlite'));
  try {
    const kotSettings = { kot_prefix: 'BAR', kot_daily_reset: true };
    const ts11pm = Math.floor(Date.parse('2026-06-14T23:00:00+05:30') / 1000);
    const ts230am = Math.floor(Date.parse('2026-06-15T02:30:00+05:30') / 1000);
    const ts430am = Math.floor(Date.parse('2026-06-15T04:30:00+05:30') / 1000);
    assert.equal(ordersMod.nextKotNumberTx(db.conn, kotSettings, 4, ts11pm), 'BAR-001');
    assert.equal(ordersMod.nextKotNumberTx(db.conn, kotSettings, 4, ts230am), 'BAR-002');
    assert.equal(ordersMod.nextKotNumberTx(db.conn, kotSettings, 4, ts430am), 'BAR-001');

    const qsr = { operational_config: { token: { numberingMode: 'DAILY_TOKEN', prefix: 'Q', dailyReset: true, perChannel: true, startNumber: 1 } } };
    assert.equal(ordersMod.computeOrderTokenTx(db.conn, qsr, 'TAKEAWAY', '2026-06-15')[0], 'T-01');
    assert.equal(ordersMod.computeOrderTokenTx(db.conn, qsr, 'COUNTER', '2026-06-15')[0], 'C-01');
    assert.equal(ordersMod.computeOrderTokenTx(db.conn, qsr, 'TAKEAWAY', '2026-06-15')[0], 'T-02');
  } finally {
    db.close();
    cleanup(dir);
  }
});

test('inventory v2 tracked DAG sub-recipe depletion survives cloud sync', () => {
  const dir = makeTempDir('inv');
  const db = new LocalDb(path.join(dir, 'local.sqlite'));
  try {
    const now = 1800000000;
    db.saveCatalogBundle({
      categories: [{ id: 'c1', name: 'Mains', display_order: 1, is_active: true, version: 1 }],
      items: [{ id: 'i1', category_id: 'c1', category_name: 'Mains', name: 'Paneer Makhani', dietary_type: 'VEG', base_price_minor: 30000, kitchen_station: 'KITCHEN', is_available: true, is_active: true, version: 1 }],
    });
    db.saveSettingsBundle({ outlet_settings: { inventory_mode: 'TRACKED', inventory_deduction_mode: 'ON_SALE_ASYNC' } }, now);
    db.saveInventoryBundle({
      inventory_items: [
        { id: 'raw_tom', name: 'Tomato', category: 'Veg', item_class: 'RAW', base_unit_code: 'g', cloud_stock_th: 10000, reorder_level_th: 2000, avg_unit_cost_mp: 50000 },
        { id: 'semi_gravy', name: 'Gravy', category: 'Prep', item_class: 'SEMI_FINISHED', base_unit_code: 'ml', cloud_stock_th: 0, reorder_level_th: 0, avg_unit_cost_mp: 0 },
      ],
      recipes: [
        { id: 'r_gravy', target_type: 'INVENTORY_ITEM', target_id: 'semi_gravy', yield_qty_th: 1000, yield_unit_code: 'ml' },
        { id: 'r_dish', target_type: 'MENU_ITEM', target_id: 'i1', yield_qty_th: 1000, yield_unit_code: 'pcs' },
      ],
      recipe_lines: [
        { recipe_id: 'r_gravy', inventory_item_id: 'raw_tom', unit_code: 'g', input_qty_th: 500, base_qty_th: 500, yield_loss_bps: 0 },
        { recipe_id: 'r_dish', inventory_item_id: 'semi_gravy', unit_code: 'ml', input_qty_th: 200, base_qty_th: 200, yield_loss_bps: 0 },
      ],
    });
    const ord = db.createOrGetOrder({ order_channel_code: 'TAKEAWAY', actor_name: 'Cashier', now_ts: now });
    db.addOrderItem({ order_id: ord.id, item_id: 'i1', quantity_thousandths: 5000, modifiers: [], note: '', now_ts: now });
    db.fireKot(ord.id, 'Cashier', now + 1);
    const bill = db.generateBill(ord.id, 'Cashier', now + 2);
    db.settleInvoice({
      invoice_id: bill.invoice_id, supply_type: 'B2C',
      tenders: [{ tender_type: 'CASH', amount_minor: bill.order.invoices[0].grand_total_minor, tendered_minor: bill.order.invoices[0].grand_total_minor, tip_minor: 0 }],
      actor_name: 'Cashier', now_ts: now + 3,
    });
    assert.equal(db.listAllItems().find((x) => x.id === 'raw_tom').current_stock_th, 9500);
    db.saveInventoryBundle({
      inventory_items: [{ id: 'raw_tom', name: 'Tomato', category: 'Veg', item_class: 'RAW', base_unit_code: 'g', cloud_stock_th: 10000, reorder_level_th: 2000, avg_unit_cost_mp: 50000, version: 2 }],
    });
    assert.equal(db.listAllItems().find((x) => x.id === 'raw_tom').current_stock_th, 9500);
  } finally {
    db.close();
    cleanup(dir);
  }
});

test('escpos builds KOT and invoice with native UPI QR and drawer pulse', () => {
  const { text, bytes } = escpos.formatKotEscpos({
    kotNumber: 'K-001', kotType: 'VOID', stationCode: 'TANDOOR', orderNumber: 'ORD-12',
    channelCode: 'DINE_IN', tableCode: 'T4', guestName: 'Asha', actorName: 'Chef',
    items: [{ item_name: 'Paneer Tikka', qty_delta_th: 2000, note: 'Less spicy', reason: 'Wrong table' }],
    createdAt: 1800000000, paperWidthMm: 58,
  });
  assert.ok(text.includes('VOID KOT'));
  assert.ok(bytes.includes(Buffer.from([0x1d, 0x56, 0x00])));

  const inv = escpos.formatInvoiceEscpos({
    invoice: {
      invoice_number: 'INV/2627/00001', invoice_type: 'TAX_INVOICE',
      subtotal_minor: 50000, discount_minor: 0, charges_minor: 0, round_off_minor: 0,
      grand_total_minor: 52500, paid_minor: 0, created_at: 1800000000,
      line_items: [{ item_name: 'Dal Makhani ₹ Special', quantity_thousandths: 1000, amount_minor: 50000 }],
      tax_breakdown: [{ name: 'CGST', rate_bps: 250, amount_minor: 1250 }, { name: 'SGST', rate_bps: 250, amount_minor: 1250 }],
    },
    tradeName: 'Rasava Bistro', legalName: 'Rasava Foods Pvt Ltd', addressLine1: 'MG Road', city: 'Bengaluru',
    upiVpa: 'rasava@okhdfcbank', upiPayeeName: 'Rasava Bistro', printUpiQr: true,
    showHsn: false, showBreakup: true, paperWidthMm: 80, openDrawer: true,
  });
  assert.ok(inv.bytes.includes(Buffer.from([0x1d, 0x28, 0x6b])));
  assert.ok(inv.bytes.includes(Buffer.from([0x1b, 0x70])));
  assert.ok(inv.bytes.toString('latin1').includes('upi://pay?pa=rasava@okhdfcbank'));
});

test('LAN pairing, challenge signature, token board PII safety, and mDNS helpers', () => {
  assert.equal(mdns.buildInstanceName('OUT 01', 'STN_01'), 'rasava-out-01-stn-01');
  const store = new lanHub.PendingLanRequests();
  const now = 1800000000;
  const req = store.create('Counter 2', '0.1.0', 1, '192.168.1.20', now);
  assert.equal(req.match_code.length, 4);
  assert.equal(store.poll(req.request_id, 'wrong', now + 1).status, 'EXPIRED');
  assert.equal(store.markApproved(req.request_id, { lan_token: 'rlan_secret', device_name: 'Counter 2' }, now + 2), true);
  assert.equal(store.poll(req.request_id, req.poll_secret, now + 3).status, 'APPROVED');
  assert.equal(store.poll(req.request_id, req.poll_secret, now + 4).status, 'EXPIRED');

  const kp = lease.generateDeviceKeypairB64();
  const pubStd = Buffer.from(kp.pubkeyB64, 'base64url').toString('base64');
  const nonce = 'a1b2c3d4e5f60718';
  const sig = lease.signLanChallenge(kp.privkeyB64, 'STN-01', nonce);
  assert.equal(lease.verifyLanMasterChallenge('STN-01', pubStd, nonce, sig), true);
  assert.equal(lease.verifyLanMasterChallenge('STN-02', pubStd, nonce, sig), false);
  assert.equal(lease.verifyLanMasterChallenge('STN-01', pubStd, 'wrongnonce123456', sig), false);

  const tok = generateSecureToken('rlan_');
  assert.ok(tok.startsWith('rlan_') && tok.length === 48);

  const dir = makeTempDir('tok');
  const db = new LocalDb(path.join(dir, 'local.sqlite'));
  try {
    const bizDate = businessDateWithCutoff(now, 4);
    db.conn.prepare("INSERT INTO orders (id, order_number, token_number, token_date, order_channel_code, guest_name, guest_phone, status, created_at, updated_at) VALUES ('o1', 'ORD-1', 'T-01', ?, 'TAKEAWAY', 'Secret Guest', '9999999999', 'OPEN', ?, ?)").run(bizDate, now, now);
    db.conn.prepare("INSERT INTO kitchen_order_tickets (id, order_id, kot_number, station_code, kot_type, kitchen_status, items, created_at) VALUES ('k1', 'o1', 'K-001', 'MAIN', 'NEW', 'PREPARING', '[]', ?)").run(now);
    const snap = lanHub.buildTokenBoardSnapshot(db, now);
    assert.equal(snap.preparing[0].token, 'T-01');
    assert.ok(!JSON.stringify(snap).includes('Secret Guest'));
    assert.ok(!JSON.stringify(snap).includes('9999999999'));
  } finally {
    db.close();
    cleanup(dir);
  }
});

test('PosRuntime starts in-process, dispatches routes, and enforces auth', async () => {
  const dir = makeTempDir('rt');
  const rt = new PosRuntime({ dataDir: dir, appVersion: '0.1.0', lanPreferredPort: 0 });
  try {
    await rt.start();
    const health = await rt.dispatch('GET', '/local/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.service, 'rasava-electron-pos');
    const st = await rt.dispatch('GET', '/local/status');
    assert.equal(st.status, 200);
    assert.equal(st.body.paired, false);
    const unauth = await rt.dispatch('GET', '/local/pos/state');
    assert.equal(unauth.status, 401);
    const missing = await rt.dispatch('GET', '/local/does-not-exist');
    assert.equal(missing.status, 404);
  } finally {
    await rt.stop();
    cleanup(dir);
  }
});
