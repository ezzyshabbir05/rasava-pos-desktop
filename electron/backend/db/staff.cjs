'use strict';

const { verify: verifyArgon2 } = require('@node-rs/argon2');
const { ALL_PERMISSION_CODES } = require('../permissions.cjs');
const { generateSecureToken, sha256Hex, mulDivRound, safeBoolInt } = require('../utils.cjs');

const POS_PIN_REGEX = /^[0-9]{6}$/;

class EffectiveStaff {
  constructor(data) {
    this.staff_member_id = data.staff_member_id;
    this.username = data.username;
    this.name = data.name;
    this.role_id = data.role_id;
    this.role_name = data.role_name;
    this.is_owner_role = Boolean(data.is_owner_role);
    this.permissions = data.permissions;
    this.max_discount_bps = Number(data.max_discount_bps) || 0;
    this.max_void_minor = Number(data.max_void_minor) || 0;
  }

  hasPermission(perm) {
    return this.is_owner_role || this.permissions.includes(perm);
  }

  hasAnyPermission(perms) {
    return this.is_owner_role || perms.some((perm) => this.hasPermission(perm));
  }

  displayLabel() {
    return `${this.name} (${this.role_name})`;
  }
}

function loadEffectiveStaff(conn, staffId) {
  const row = conn.prepare(`
    SELECT s.username, s.full_name, r.id AS role_id, r.name AS role_name,
           r.is_owner_role, r.max_discount_bps, r.max_void_minor
    FROM staff_members s
    JOIN staff_roles r ON r.id = s.role_id
    WHERE s.id = ? AND s.is_active = 1
  `).get(staffId);
  if (!row) return null;

  const isOwner = row.is_owner_role !== 0;
  const permissions = isOwner
    ? [...ALL_PERMISSION_CODES]
    : conn.prepare(
        'SELECT permission_code FROM staff_role_permissions WHERE role_id = ? ORDER BY permission_code ASC',
      ).all(row.role_id).map((p) => p.permission_code);

  return new EffectiveStaff({
    staff_member_id: staffId,
    username: row.username,
    name: row.full_name,
    role_id: row.role_id,
    role_name: row.role_name,
    is_owner_role: isOwner,
    permissions,
    max_discount_bps: isOwner ? 10000 : row.max_discount_bps,
    max_void_minor: row.max_void_minor,
  });
}

function buildSessionPayload(eff, token, nowTs) {
  return {
    token,
    staff_member_id: eff.staff_member_id,
    username: eff.username,
    name: eff.name,
    role_id: eff.role_id,
    role_name: eff.role_name,
    is_owner_role: eff.is_owner_role,
    permissions: eff.permissions,
    max_discount_bps: eff.max_discount_bps,
    max_void_minor: eff.max_void_minor,
    logged_in_at: nowTs,
  };
}

module.exports = function attachStaffMethods(LocalDb) {
  const p = LocalDb.prototype;

  p.saveStaffBundle = function saveStaffBundle(bundle) {
    if (!bundle || typeof bundle !== 'object') return;
    this.withTx((tx) => {
      tx.exec('PRAGMA defer_foreign_keys = ON;');
      const hasStaff = Array.isArray(bundle.staff);
      const hasRoles = Array.isArray(bundle.roles);
      if (hasStaff) tx.exec('DELETE FROM staff_members');
      if (hasRoles) {
        tx.exec('DELETE FROM staff_role_permissions');
        tx.exec('DELETE FROM staff_roles');
      }
      if (hasRoles) {
        const insRole = tx.prepare(
          'INSERT INTO staff_roles (id, name, description, is_owner_role, max_discount_bps, max_void_minor) VALUES (?, ?, ?, ?, ?, ?)',
        );
        const insPerm = tx.prepare(
          'INSERT OR IGNORE INTO staff_role_permissions (role_id, permission_code) VALUES (?, ?)',
        );
        for (const r of bundle.roles) {
          if (!r?.id || !r?.name) continue;
          const isOwner = Boolean(r.is_owner_role);
          insRole.run(
            r.id, r.name, r.description || '', isOwner ? 1 : 0,
            r.max_discount_bps ?? 0, r.max_void_minor ?? 0,
          );
          if (!isOwner && Array.isArray(r.permissions)) {
            for (const code of r.permissions) {
              if (typeof code === 'string') insPerm.run(r.id, code);
            }
          }
        }
      }
      if (hasStaff) {
        const insStaff = tx.prepare(
          'INSERT INTO staff_members (id, username, full_name, role_id, pos_pin_hash, is_active, version) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        for (const s of bundle.staff) {
          // Strict credential separation: only accept dedicated pos_pin_hash from cloud sync.
          const pinHash = typeof s?.pos_pin_hash === 'string' && s.pos_pin_hash.trim() ? s.pos_pin_hash.trim() : '';
          if (!s?.id || !s?.username || !s?.role_id || !pinHash) continue;
          insStaff.run(
            s.id, s.username, s.full_name || s.username, s.role_id,
            pinHash, safeBoolInt(s.is_active, 1), s.version ?? 1,
          );
        }
        tx.exec(
          'DELETE FROM staff_sessions WHERE staff_member_id NOT IN (SELECT id FROM staff_members WHERE is_active = 1)',
        );
      }
    });
  };

  p.loginStaffPin = async function loginStaffPin(username, pin, nowTs) {
    const cleanPin = String(pin || '').trim();
    if (!POS_PIN_REGEX.test(cleanPin)) return null;
    const row = this.conn.prepare(
      'SELECT id, pos_pin_hash FROM staff_members WHERE lower(username) = lower(?) AND is_active = 1',
    ).get(String(username || '').trim());
    if (!row || !row.pos_pin_hash) return null;
    let ok = false;
    try {
      ok = await verifyArgon2(row.pos_pin_hash, cleanPin);
    } catch {
      return null;
    }
    if (!ok) return null;
    const eff = loadEffectiveStaff(this.conn, row.id);
    if (!eff) return null;
    const token = generateSecureToken('rst_');
    const tokenHash = sha256Hex(token);
    this.conn.prepare(
      'INSERT INTO staff_sessions (token_hash, staff_member_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    ).run(tokenHash, row.id, nowTs, nowTs + 12 * 3600);
    return buildSessionPayload(eff, token, nowTs);
  };

  p.authenticateStaffToken = function authenticateStaffToken(token, nowTs) {
    const trimmed = String(token || '').trim();
    if (!trimmed) return null;
    const tokenHash = sha256Hex(trimmed);
    const row = this.conn.prepare(`
      SELECT ss.staff_member_id
      FROM staff_sessions ss
      JOIN staff_members sm ON sm.id = ss.staff_member_id
      WHERE ss.token_hash = ? AND ss.expires_at > ? AND sm.is_active = 1
    `).get(tokenHash, nowTs);
    if (!row) return null;
    return loadEffectiveStaff(this.conn, row.staff_member_id);
  };

  p.activeStaffCount = function activeStaffCount() {
    const row = this.conn.prepare(
      "SELECT COUNT(*) AS c FROM staff_members WHERE is_active = 1 AND pos_pin_hash IS NOT NULL AND pos_pin_hash <> ''",
    ).get();
    return row ? Number(row.c) : 0;
  };

  p.activeStaffIds = function activeStaffIds() {
    return this.conn.prepare(
      "SELECT id FROM staff_members WHERE is_active = 1 AND pos_pin_hash IS NOT NULL AND pos_pin_hash <> ''",
    ).all().map((r) => String(r.id));
  };

  p.logoutStaffSession = function logoutStaffSession(token) {
    const tokenHash = sha256Hex(String(token || ''));
    this.conn.prepare('DELETE FROM staff_sessions WHERE token_hash = ?').run(tokenHash);
  };

  p.restoreStaffSession = function restoreStaffSession(token, nowTs) {
    const eff = this.authenticateStaffToken(token, nowTs);
    if (!eff) return null;
    return buildSessionPayload(eff, String(token).trim(), nowTs);
  };

  p.orderSubtotalMinor = function orderSubtotalMinor(orderId) {
    const row = this.conn.prepare(`
      SELECT COALESCE(SUM((unit_price_minor * quantity_thousandths + 500) / 1000), 0) AS s
      FROM order_items
      WHERE order_id = ? AND is_complimentary = 0 AND is_discountable = 1 AND kitchen_status != 'VOID'
    `).get(orderId);
    return row ? Number(row.s) : 0;
  };

  p.orderItemVoidAmountMinor = function orderItemVoidAmountMinor(orderId, orderItemId, cancelQtyTh) {
    const row = this.conn.prepare(
      'SELECT unit_price_minor FROM order_items WHERE id = ? AND order_id = ?',
    ).get(orderItemId, orderId);
    if (!row) return null;
    return mulDivRound(row.unit_price_minor, Math.max(0, cancelQtyTh), 1000);
  };

  p.invoiceHasBeenPrinted = function invoiceHasBeenPrinted(invoiceId) {
    const row = this.conn.prepare('SELECT original_printed_at FROM invoices WHERE id = ?').get(invoiceId);
    if (!row) return null;
    return row.original_printed_at !== null && row.original_printed_at !== undefined;
  };
};
