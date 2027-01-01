'use strict';

const { protectSecret, unprotectSecret } = require('../dpapi.cjs');
const { parseJsonSafe } = require('../utils.cjs');

const REFERENCE_KEYS = [
  'tax_slabs',
  'platform_rules',
  'order_channels',
  'payment_methods',
  'kitchen_stations',
  'cancellation_reasons',
  'cooking_instructions',
  'discounts',
  'terminal_profiles',
  'virtual_brands',
  'happy_hour_rules',
];

module.exports = function attachIdentityMethods(LocalDb) {
  const p = LocalDb.prototype;

  p.savePairState = function savePairState(ident, outlet, lic) {
    this.withTx((tx) => {
      const wrappedPriv = protectSecret(ident.device_privkey_b64);
      const wrappedToken = protectSecret(ident.device_token);
      tx.prepare(`
        INSERT INTO device_identity
          (id, device_id, tenant_id, outlet_id, device_code, device_name, device_role, device_status,
           device_privkey_b64, device_pubkey_b64, device_token, server_kid, server_pubkey_b64, paired_at)
        VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          device_id = excluded.device_id, tenant_id = excluded.tenant_id, outlet_id = excluded.outlet_id,
          device_code = excluded.device_code, device_name = excluded.device_name, device_role = excluded.device_role,
          device_status = excluded.device_status,
          device_privkey_b64 = excluded.device_privkey_b64,
          device_pubkey_b64 = excluded.device_pubkey_b64, device_token = excluded.device_token,
          server_kid = excluded.server_kid, server_pubkey_b64 = excluded.server_pubkey_b64,
          paired_at = excluded.paired_at
      `).run(
        ident.device_id, ident.tenant_id, ident.outlet_id, ident.device_code, ident.device_name,
        ident.device_role, ident.device_status, wrappedPriv, ident.device_pubkey_b64,
        wrappedToken, ident.server_kid, ident.server_pubkey_b64, ident.paired_at,
      );
      tx.prepare(`
        INSERT INTO outlet_snapshot
          (outlet_id, tenant_id, outlet_code, trade_name, legal_name, gstin, gst_state_code, fssai_number,
           address_line1, city, state_name, pincode, phone, day_cutoff_hour, synced_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(outlet_id) DO UPDATE SET
          tenant_id = excluded.tenant_id, outlet_code = excluded.outlet_code,
          trade_name = excluded.trade_name, legal_name = excluded.legal_name,
          gstin = excluded.gstin, gst_state_code = excluded.gst_state_code,
          fssai_number = excluded.fssai_number, address_line1 = excluded.address_line1,
          city = excluded.city, state_name = excluded.state_name,
          pincode = excluded.pincode, phone = excluded.phone,
          day_cutoff_hour = excluded.day_cutoff_hour, synced_at = excluded.synced_at
      `).run(
        outlet.outlet_id, outlet.tenant_id, outlet.outlet_code, outlet.trade_name, outlet.legal_name,
        outlet.gstin ?? null, outlet.gst_state_code ?? null, outlet.fssai_number ?? null,
        outlet.address_line1, outlet.city, outlet.state_name, outlet.pincode, outlet.phone,
        outlet.day_cutoff_hour ?? 4, outlet.synced_at,
      );
      tx.prepare('DELETE FROM outlet_snapshot WHERE outlet_id <> ?').run(outlet.outlet_id);
      tx.prepare(`
        INSERT INTO license_state
          (id, license_lease_jwt, plan_code, plan_name, status, valid_until_utc, grace_until_utc,
           license_version, last_cloud_sync_utc, last_seen_wall_utc)
        VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          license_lease_jwt = excluded.license_lease_jwt, plan_code = excluded.plan_code,
          plan_name = excluded.plan_name, status = excluded.status,
          valid_until_utc = excluded.valid_until_utc, grace_until_utc = excluded.grace_until_utc,
          license_version = excluded.license_version, last_cloud_sync_utc = excluded.last_cloud_sync_utc,
          last_seen_wall_utc = excluded.last_seen_wall_utc
      `).run(
        lic.license_lease_jwt, lic.plan_code ?? null, lic.plan_name ?? null, lic.status,
        lic.valid_until_utc, lic.grace_until_utc, lic.license_version,
        lic.last_cloud_sync_utc, lic.last_seen_wall_utc,
      );
    });
  };

  p.updateSyncSnapshot = function updateSyncSnapshot(deviceStatus, outlet, lic) {
    this.withTx((tx) => {
      tx.prepare('UPDATE device_identity SET device_status = ? WHERE id = 1').run(deviceStatus);
      tx.prepare(`
        INSERT INTO outlet_snapshot
          (outlet_id, tenant_id, outlet_code, trade_name, legal_name, gstin, gst_state_code, fssai_number,
           address_line1, city, state_name, pincode, phone, day_cutoff_hour, synced_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(outlet_id) DO UPDATE SET
          tenant_id = excluded.tenant_id, outlet_code = excluded.outlet_code,
          trade_name = excluded.trade_name, legal_name = excluded.legal_name,
          gstin = excluded.gstin, gst_state_code = excluded.gst_state_code,
          fssai_number = excluded.fssai_number, address_line1 = excluded.address_line1,
          city = excluded.city, state_name = excluded.state_name,
          pincode = excluded.pincode, phone = excluded.phone,
          day_cutoff_hour = excluded.day_cutoff_hour, synced_at = excluded.synced_at
      `).run(
        outlet.outlet_id, outlet.tenant_id, outlet.outlet_code, outlet.trade_name, outlet.legal_name,
        outlet.gstin ?? null, outlet.gst_state_code ?? null, outlet.fssai_number ?? null,
        outlet.address_line1, outlet.city, outlet.state_name, outlet.pincode, outlet.phone,
        outlet.day_cutoff_hour ?? 4, outlet.synced_at,
      );
      tx.prepare('DELETE FROM outlet_snapshot WHERE outlet_id <> ?').run(outlet.outlet_id);
      tx.prepare(`
        UPDATE license_state SET
          license_lease_jwt = ?, plan_code = ?, plan_name = ?, status = ?,
          valid_until_utc = ?, grace_until_utc = ?, license_version = ?,
          last_cloud_sync_utc = ?, last_seen_wall_utc = ?
        WHERE id = 1
      `).run(
        lic.license_lease_jwt, lic.plan_code ?? null, lic.plan_name ?? null, lic.status,
        lic.valid_until_utc, lic.grace_until_utc, lic.license_version,
        lic.last_cloud_sync_utc, lic.last_seen_wall_utc,
      );
    });
  };

  p.bumpWallWatermark = function bumpWallWatermark(nowUtc) {
    this.conn.prepare(
      'UPDATE license_state SET last_seen_wall_utc = MAX(last_seen_wall_utc, ?) WHERE id = 1',
    ).run(nowUtc);
  };

  p.setDeviceStatus = function setDeviceStatus(deviceStatus) {
    this.conn.prepare('UPDATE device_identity SET device_status = ? WHERE id = 1').run(deviceStatus);
  };

  p.updateDeviceToken = function updateDeviceToken(newToken) {
    this.conn.prepare('UPDATE device_identity SET device_token = ? WHERE id = 1').run(protectSecret(newToken));
  };

  p.loadIdentity = function loadIdentity() {
    const row = this.conn.prepare(
      'SELECT device_id, tenant_id, outlet_id, device_code, device_name, device_role, device_status, device_privkey_b64, device_pubkey_b64, device_token, server_kid, server_pubkey_b64, paired_at FROM device_identity WHERE id = 1',
    ).get();
    if (!row) return null;
    return {
      ...row,
      device_privkey_b64: unprotectSecret(row.device_privkey_b64),
      device_token: unprotectSecret(row.device_token),
    };
  };

  p.loadOutlet = function loadOutlet() {
    return this.conn.prepare(
      'SELECT outlet_id, tenant_id, outlet_code, trade_name, legal_name, gstin, gst_state_code, fssai_number, address_line1, city, state_name, pincode, phone, day_cutoff_hour, synced_at FROM outlet_snapshot LIMIT 1',
    ).get() || null;
  };

  p.loadLicense = function loadLicense() {
    return this.conn.prepare(
      'SELECT license_lease_jwt, plan_code, plan_name, status, valid_until_utc, grace_until_utc, license_version, last_cloud_sync_utc, last_seen_wall_utc FROM license_state WHERE id = 1',
    ).get() || null;
  };

  p.latestRevokedReason = function latestRevokedReason() {
    const row = this.conn.prepare(
      "SELECT message FROM sync_logs WHERE status = 'REVOKED' ORDER BY id DESC LIMIT 1",
    ).get();
    return row ? row.message : null;
  };

  p.loadCursors = function loadCursors() {
    const row = this.conn.prepare(
      'SELECT settings_version, staff_version, catalog_version, tables_version FROM sync_cursors WHERE id = 1',
    ).get();
    if (!row) return { settings_version: 0, staff_version: 0, catalog_version: 0, tables_version: 0 };
    return {
      settings_version: Number(row.settings_version) || 0,
      staff_version: Number(row.staff_version) || 0,
      catalog_version: Number(row.catalog_version) || 0,
      tables_version: Number(row.tables_version) || 0,
    };
  };

  p.saveCursors = function saveCursors(settings, staff, catalog, tables) {
    this.conn.prepare(`
      INSERT INTO sync_cursors (id, settings_version, staff_version, catalog_version, tables_version)
      VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        settings_version = excluded.settings_version,
        staff_version = excluded.staff_version,
        catalog_version = excluded.catalog_version,
        tables_version = excluded.tables_version
    `).run(settings, staff, catalog, tables);
  };

  p.saveSettingsBundle = function saveSettingsBundle(bundle, nowTs) {
    if (!bundle || typeof bundle !== 'object') return;
    this.withTx((tx) => {
      if (bundle.outlet_settings !== undefined) {
        tx.prepare(`
          INSERT INTO outlet_settings (id, payload, updated_at)
          VALUES (1, ?, ?)
          ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
        `).run(JSON.stringify(bundle.outlet_settings), nowTs);
      }
      if (typeof bundle.outlet_type === 'string') {
        const clean = bundle.outlet_type.trim().toUpperCase();
        if (clean) {
          try {
            tx.prepare('UPDATE outlet_snapshot SET outlet_type = ?').run(clean);
          } catch {
            // ignore
          }
        }
      }
      for (const key of REFERENCE_KEYS) {
        if (bundle[key] !== undefined) {
          tx.prepare(`
            INSERT INTO reference_bundles (bundle_key, payload, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(bundle_key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
          `).run(key, JSON.stringify(bundle[key]), nowTs);
        }
      }
    });
  };

  p.loadConfigPayload = function loadConfigPayload() {
    const settingsRow = this.conn.prepare('SELECT payload FROM outlet_settings WHERE id = 1').get();
    const outletTypeRow = this.conn.prepare('SELECT outlet_type FROM outlet_snapshot LIMIT 1').get();
    const out = {
      outlet_type: outletTypeRow && outletTypeRow.outlet_type ? outletTypeRow.outlet_type : 'DINE_IN',
      outlet_settings: settingsRow ? parseJsonSafe(settingsRow.payload, null) : null,
    };
    const bundleStmt = this.conn.prepare('SELECT payload FROM reference_bundles WHERE bundle_key = ?');
    for (const key of REFERENCE_KEYS) {
      const row = bundleStmt.get(key);
      out[key] = row ? parseJsonSafe(row.payload, []) : [];
    }
    const scRow = this.conn.prepare('SELECT COUNT(*) AS c FROM staff_members WHERE is_active = 1').get();
    const rcRow = this.conn.prepare('SELECT COUNT(*) AS c FROM staff_roles').get();
    out.staff_count = scRow ? Number(scRow.c) : 0;
    out.roles_count = rcRow ? Number(rcRow.c) : 0;
    return out;
  };
};
