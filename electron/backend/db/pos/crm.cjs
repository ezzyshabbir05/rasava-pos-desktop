'use strict';

const { newUuid, clamp } = require('../../utils.cjs');
const { loadCustomerSnapshotTx } = require('./helpers.cjs');

module.exports = function attachCrmMethods(LocalDb) {
  const p = LocalDb.prototype;

  p.listCustomers = function listCustomers() {
    return this.conn.prepare(
      'SELECT id, display_name, phone, email, gstin, credit_limit_minor, credit_balance_minor, is_credit_allowed, is_blocked, notes, updated_at FROM customers ORDER BY display_name ASC',
    ).all().map((r) => ({
      ...r,
      is_credit_allowed: r.is_credit_allowed !== 0,
      is_blocked: r.is_blocked !== 0,
    }));
  };

  p.upsertCustomer = function upsertCustomer(input) {
    const { enqueueOutboxTx } = require('../index.cjs');
    return this.withTx((tx) => {
      const id = input.id || newUuid();
      const prevRow = tx.prepare('SELECT credit_balance_minor FROM customers WHERE id = ?').get(id);
      const prevBal = prevRow ? Number(prevRow.credit_balance_minor) || 0 : 0;
      tx.prepare(`
        INSERT INTO customers (id, display_name, phone, email, gstin, credit_limit_minor, credit_balance_minor, is_credit_allowed, is_blocked, notes, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          display_name = excluded.display_name, phone = excluded.phone, email = excluded.email,
          gstin = excluded.gstin, credit_limit_minor = excluded.credit_limit_minor,
          is_credit_allowed = excluded.is_credit_allowed, is_blocked = excluded.is_blocked,
          notes = excluded.notes, updated_at = excluded.updated_at
      `).run(
        id, String(input.display_name || '').trim(), String(input.phone || '').trim(),
        input.email ?? null, input.gstin ?? null,
        Math.max(0, Math.trunc(Number(input.credit_limit_minor) || 0)),
        prevBal, input.is_credit_allowed ? 1 : 0, input.is_blocked ? 1 : 0,
        String(input.notes || '').trim(), input.now_ts,
      );
      const out = loadCustomerSnapshotTx(tx, id);
      enqueueOutboxTx(tx, 'CUSTOMER_UPSERT', out, input.now_ts);
      return out;
    });
  };

  p.getCustomerLedger = function getCustomerLedger(customerId) {
    return this.conn.prepare(
      'SELECT id, entry_type, amount_minor, reference_id, notes, created_by_name, created_at FROM customer_ledger_entries WHERE customer_id = ? ORDER BY created_at DESC LIMIT 200',
    ).all(customerId);
  };

  p.addCustomerPayment = function addCustomerPayment(customerId, amountMinor, notes, actor, nowTs) {
    if (amountMinor <= 0) throw new Error('Payment amount must be positive');
    const { enqueueOutboxTx } = require('../index.cjs');
    return this.withTx((tx) => {
      const row = tx.prepare('SELECT credit_balance_minor FROM customers WHERE id = ?').get(customerId);
      if (!row) throw new Error('Customer not found');
      const nextBal = Number(row.credit_balance_minor) - amountMinor;
      tx.prepare('UPDATE customers SET credit_balance_minor = ?, updated_at = ? WHERE id = ?').run(nextBal, nowTs, customerId);
      const entryId = newUuid();
      const trimmedNotes = String(notes || '').trim();
      tx.prepare(
        "INSERT INTO customer_ledger_entries (id, customer_id, entry_type, amount_minor, notes, created_by_name, created_at) VALUES (?, ?, 'CREDIT_PAYMENT', ?, ?, ?, ?)",
      ).run(entryId, customerId, amountMinor, trimmedNotes, actor, nowTs);
      enqueueOutboxTx(tx, 'CUSTOMER_UPSERT', loadCustomerSnapshotTx(tx, customerId), nowTs);
      enqueueOutboxTx(tx, 'CUSTOMER_LEDGER_ENTRY', {
        id: entryId, customer_id: customerId, entry_type: 'CREDIT_PAYMENT',
        amount_minor: amountMinor, notes: trimmedNotes, created_by_name: actor, created_at: nowTs,
      }, nowTs);
      return { ok: true, credit_balance_minor: nextBal };
    });
  };

  p.listReservations = function listReservations() {
    return this.conn.prepare(
      'SELECT id, guest_name, guest_phone, party_size, reserved_for, table_id, status, notes, created_at FROM reservations ORDER BY reserved_for DESC LIMIT 150',
    ).all();
  };

  p.upsertReservation = function upsertReservation(input) {
    const { enqueueOutboxTx } = require('../index.cjs');
    return this.withTx((tx) => {
      const id = input.id || newUuid();
      const status = String(input.status || 'BOOKED').toUpperCase();
      const guestName = String(input.guest_name || '').trim();
      const guestPhone = String(input.guest_phone || '').trim();
      const partySize = Math.max(1, Number(input.party_size) || 2);
      const notes = String(input.notes || '').trim();
      tx.prepare(`
        INSERT INTO reservations (id, guest_name, guest_phone, party_size, reserved_for, table_id, status, notes, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          guest_name = excluded.guest_name, guest_phone = excluded.guest_phone,
          party_size = excluded.party_size, reserved_for = excluded.reserved_for,
          table_id = excluded.table_id, status = excluded.status, notes = excluded.notes, updated_at = excluded.updated_at
      `).run(id, guestName, guestPhone, partySize, input.reserved_for_or_wait, input.table_id ?? null, status, notes, input.now_ts, input.now_ts);
      const out = {
        id, guest_name: guestName, guest_phone: guestPhone, party_size: partySize,
        reserved_for: input.reserved_for_or_wait, table_id: input.table_id ?? null, status, notes,
      };
      enqueueOutboxTx(tx, 'RESERVATION_UPSERT', out, input.now_ts);
      return out;
    });
  };

  p.updateReservationStatus = function updateReservationStatus(id, status, tableId, nowTs) {
    const { enqueueOutboxTx } = require('../index.cjs');
    return this.withTx((tx) => {
      const next = String(status || '').toUpperCase();
      tx.prepare('UPDATE reservations SET status = ?, table_id = COALESCE(?, table_id), updated_at = ? WHERE id = ?').run(
        next, tableId ?? null, nowTs, id,
      );
      const row = tx.prepare(
        'SELECT guest_name, guest_phone, party_size, reserved_for, table_id, status, notes FROM reservations WHERE id = ?',
      ).get(id);
      if (!row) throw new Error('Reservation not found');
      const out = { id, ...row };
      if (next === 'SEATED' && out.table_id) {
        tx.prepare(`
          INSERT INTO table_sessions (table_id, guest_name, guest_phone, party_size, notes, seated_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(table_id) DO UPDATE SET
            guest_name = excluded.guest_name, guest_phone = excluded.guest_phone,
            party_size = excluded.party_size, notes = excluded.notes, updated_at = excluded.updated_at
        `).run(out.table_id, out.guest_name || '', out.guest_phone || '', clamp(Number(out.party_size) || 2, 1, 50), out.notes || '', nowTs, nowTs);
      }
      enqueueOutboxTx(tx, 'RESERVATION_UPSERT', out, nowTs);
      return out;
    });
  };

  p.listWaitlist = function listWaitlist() {
    return this.conn.prepare(
      'SELECT id, guest_name, guest_phone, party_size, quoted_wait_minutes, table_id, status, notes, created_at FROM waitlist_entries ORDER BY created_at DESC LIMIT 150',
    ).all();
  };

  p.upsertWaitlist = function upsertWaitlist(input) {
    const { enqueueOutboxTx } = require('../index.cjs');
    return this.withTx((tx) => {
      const id = input.id || newUuid();
      const status = String(input.status || 'WAITING').toUpperCase();
      const guestName = String(input.guest_name || '').trim();
      const guestPhone = String(input.guest_phone || '').trim();
      const partySize = Math.max(1, Number(input.party_size) || 2);
      const waitMin = Math.max(0, Number(input.reserved_for_or_wait) || 0);
      const notes = String(input.notes || '').trim();
      tx.prepare(`
        INSERT INTO waitlist_entries (id, guest_name, guest_phone, party_size, quoted_wait_minutes, table_id, status, notes, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          guest_name = excluded.guest_name, guest_phone = excluded.guest_phone,
          party_size = excluded.party_size, quoted_wait_minutes = excluded.quoted_wait_minutes,
          table_id = excluded.table_id, status = excluded.status, notes = excluded.notes, updated_at = excluded.updated_at
      `).run(id, guestName, guestPhone, partySize, waitMin, input.table_id ?? null, status, notes, input.now_ts, input.now_ts);
      const out = {
        id, guest_name: guestName, guest_phone: guestPhone, party_size: partySize,
        quoted_wait_minutes: waitMin, table_id: input.table_id ?? null, status, notes,
      };
      enqueueOutboxTx(tx, 'WAITLIST_UPSERT', out, input.now_ts);
      return out;
    });
  };

  p.updateWaitlistStatus = function updateWaitlistStatus(id, status, tableId, nowTs) {
    const { enqueueOutboxTx } = require('../index.cjs');
    return this.withTx((tx) => {
      const next = String(status || '').toUpperCase();
      tx.prepare('UPDATE waitlist_entries SET status = ?, table_id = COALESCE(?, table_id), updated_at = ? WHERE id = ?').run(
        next, tableId ?? null, nowTs, id,
      );
      const row = tx.prepare(
        'SELECT guest_name, guest_phone, party_size, quoted_wait_minutes, table_id, status, notes FROM waitlist_entries WHERE id = ?',
      ).get(id);
      if (!row) throw new Error('Waitlist entry not found');
      const out = { id, ...row };
      if (next === 'SEATED' && out.table_id) {
        tx.prepare(`
          INSERT INTO table_sessions (table_id, guest_name, guest_phone, party_size, notes, seated_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(table_id) DO UPDATE SET
            guest_name = excluded.guest_name, guest_phone = excluded.guest_phone,
            party_size = excluded.party_size, notes = excluded.notes, updated_at = excluded.updated_at
        `).run(out.table_id, out.guest_name || '', out.guest_phone || '', clamp(Number(out.party_size) || 2, 1, 50), out.notes || '', nowTs, nowTs);
      }
      enqueueOutboxTx(tx, 'WAITLIST_UPSERT', out, nowTs);
      return out;
    });
  };
};
