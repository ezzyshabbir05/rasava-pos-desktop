'use strict';

const { newUuid, generateSecureToken, sha256Hex, istBusinessDate, clamp, parseJsonSafe } = require('../utils.cjs');
const { PROTOCOL_VERSION, MIN_LAN_PROTOCOL_VERSION } = require('../protocol.cjs');

function sumCashEvents(events) {
  let sum = 0;
  for (const ev of events || []) {
    const amt = Number(ev.amount_minor) || 0;
    sum += ev.kind === 'OUT' ? -amt : amt;
  }
  return sum;
}

function computeTenderBreakdown(conn, sinceTs) {
  const map = {};
  let cashSales = 0;
  const rows = conn.prepare(
    "SELECT tender_type, SUM(CASE WHEN payment_type = 'REFUND' THEN -amount_minor ELSE amount_minor END) AS total FROM payments WHERE created_at >= ? GROUP BY tender_type",
  ).all(sinceTs);
  for (const r of rows) {
    const total = Number(r.total) || 0;
    if (String(r.tender_type || '').toUpperCase() === 'CASH') cashSales += total;
    map[r.tender_type] = total;
  }
  return { tenders: map, cashSales };
}

function enqueuePrintJobRawTx(conn, jobType, printerId, referenceId, payloadText, rawBytesB64, nowTs) {
  const id = newUuid();
  let resolvedPrinter = printerId || null;
  if (!resolvedPrinter) {
    const first = conn.prepare('SELECT id FROM printers WHERE is_active = 1 LIMIT 1').get();
    resolvedPrinter = first ? first.id : null;
  }
  conn.prepare(
    "INSERT INTO print_jobs (id, job_type, printer_id, reference_id, payload_text, raw_bytes_b64, status, attempts, created_at) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?)",
  ).run(id, String(jobType || '').toUpperCase(), resolvedPrinter, referenceId ?? null, payloadText, rawBytesB64 ?? null, nowTs);
  return { id, status: 'PENDING', printer_id: resolvedPrinter };
}

function loadActivePrintersTx(conn) {
  return conn.prepare(
    'SELECT id, name, connection_type, address, port, paper_width_mm, fallback_printer_id, opens_cash_drawer, print_roles, station_codes, copies FROM printers WHERE is_active = 1 ORDER BY name ASC',
  ).all().map((r) => ({
    id: r.id,
    name: r.name,
    connection_type: r.connection_type,
    address: r.address,
    port: clamp(Number(r.port) || 9100, 1, 65535),
    paper_width_mm: Number(r.paper_width_mm) || 80,
    fallback_printer_id: r.fallback_printer_id,
    opens_cash_drawer: r.opens_cash_drawer !== 0,
    print_roles: parseJsonSafe(r.print_roles, []),
    station_codes: parseJsonSafe(r.station_codes, []),
    copies: clamp(Number(r.copies) || 1, 1, 5),
  }));
}

function resolvePrintersForStationTx(conn, role, stationCode) {
  const all = loadActivePrintersTx(conn);
  const roleUp = String(role || '').toUpperCase();
  const stationUp = String(stationCode || '').toUpperCase();
  const exact = all.filter(
    (p) =>
      p.print_roles.some((r) => String(r).toUpperCase() === roleUp) &&
      p.station_codes.some((s) => String(s).toUpperCase() === stationUp),
  );
  if (exact.length > 0) return exact;
  return all.filter(
    (p) => p.print_roles.some((r) => String(r).toUpperCase() === roleUp) && p.station_codes.length === 0,
  );
}

function resolvePrintersForRoleTx(conn, role) {
  const all = loadActivePrintersTx(conn);
  const roleUp = String(role || '').toUpperCase();
  return all.filter((p) => p.print_roles.some((r) => String(r).toUpperCase() === roleUp));
}

function loadOutletSettingsJsonTx(conn) {
  const row = conn.prepare('SELECT payload FROM outlet_settings WHERE id = 1').get();
  return row ? parseJsonSafe(row.payload, {}) : {};
}

function attachOpsMethods(LocalDb) {
  const p = LocalDb.prototype;

  p.openShift = function openShift(openingCashMinor, actorName, nowTs) {
    const { enqueueOutboxTx } = require('./index.cjs');
    return this.withTx((tx) => {
      const existing = tx.prepare("SELECT id FROM cash_shifts WHERE status = 'OPEN' LIMIT 1").get();
      if (existing) throw new Error('A cash shift is already open. Close it before opening a new one.');
      const id = newUuid();
      const opening = Math.max(0, Math.trunc(Number(openingCashMinor) || 0));
      tx.prepare(
        "INSERT INTO cash_shifts (id, opened_by_name, opening_cash_minor, cash_events, status, opened_at) VALUES (?, ?, ?, '[]', 'OPEN', ?)",
      ).run(id, actorName, opening, nowTs);
      const out = {
        id,
        opened_by_name: actorName,
        opening_cash_minor: opening,
        cash_events: [],
        status: 'OPEN',
        opened_at: nowTs,
      };
      enqueueOutboxTx(tx, 'SHIFT_RECORD', out, nowTs);
      return out;
    });
  };

  p.addCashEvent = function addCashEvent(kind, amountMinor, reason, actorName, nowTs) {
    if (amountMinor <= 0) throw new Error('Amount must be greater than zero.');
    const { enqueueOutboxTx } = require('./index.cjs');
    this.withTx((tx) => {
      const row = tx.prepare(
        "SELECT id, opened_by_name, opening_cash_minor, cash_events, opened_at FROM cash_shifts WHERE status = 'OPEN' LIMIT 1",
      ).get();
      if (!row) throw new Error('No open cash shift.');
      const events = parseJsonSafe(row.cash_events, []);
      events.push({
        id: newUuid(),
        kind: String(kind || '').toUpperCase() === 'OUT' ? 'OUT' : 'IN',
        amount_minor: amountMinor,
        reason: String(reason || '').trim(),
        actor_name: actorName,
        created_at: nowTs,
      });
      tx.prepare('UPDATE cash_shifts SET cash_events = ? WHERE id = ?').run(JSON.stringify(events), row.id);
      enqueueOutboxTx(tx, 'SHIFT_RECORD', {
        id: row.id,
        opened_by_name: row.opened_by_name,
        opening_cash_minor: row.opening_cash_minor,
        cash_events: events,
        status: 'OPEN',
        opened_at: row.opened_at,
      }, nowTs);
    });
    return this.currentShiftXReport();
  };

  p.currentShiftXReport = function currentShiftXReport() {
    const row = this.conn.prepare(
      "SELECT id, opened_by_name, opening_cash_minor, cash_events, opened_at FROM cash_shifts WHERE status = 'OPEN' ORDER BY opened_at DESC LIMIT 1",
    ).get();
    if (!row) return { open_shift: null };
    const events = parseJsonSafe(row.cash_events, []);
    const netEvents = sumCashEvents(events);
    const { tenders, cashSales } = computeTenderBreakdown(this.conn, row.opened_at);
    const agg = this.conn.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN invoice_type != 'CREDIT_NOTE' THEN 1 ELSE 0 END), 0) AS bill_count,
        COALESCE(SUM(CASE WHEN invoice_type = 'CREDIT_NOTE' THEN -grand_total_minor ELSE grand_total_minor END), 0) AS total_sales,
        COALESCE(SUM(CASE WHEN invoice_type = 'CREDIT_NOTE' THEN -tax_minor ELSE tax_minor END), 0) AS tax_total,
        COALESCE(SUM(CASE WHEN invoice_type = 'CREDIT_NOTE' THEN -discount_minor ELSE discount_minor END), 0) AS disc_total
      FROM invoices
      WHERE status != 'CANCELLED' AND created_at >= ?
    `).get(row.opened_at) || { bill_count: 0, total_sales: 0, tax_total: 0, disc_total: 0 };

    return {
      open_shift: {
        id: row.id,
        opened_by_name: row.opened_by_name,
        opening_cash_minor: row.opening_cash_minor,
        cash_events: events,
        net_cash_events_minor: netEvents,
        cash_sales_minor: cashSales,
        expected_cash_minor: row.opening_cash_minor + cashSales + netEvents,
        bill_count: Number(agg.bill_count) || 0,
        total_sales_minor: Number(agg.total_sales) || 0,
        tax_total_minor: Number(agg.tax_total) || 0,
        discount_total_minor: Number(agg.disc_total) || 0,
        tender_breakdown: tenders,
        opened_at: row.opened_at,
        status: 'OPEN',
      },
    };
  };

  p.closeShift = function closeShift(countedCashMinor, actorName, nowTs) {
    const { enqueueOutboxTx } = require('./index.cjs');
    return this.withTx((tx) => {
      const row = tx.prepare(
        "SELECT id, opened_by_name, opening_cash_minor, cash_events, opened_at FROM cash_shifts WHERE status = 'OPEN' LIMIT 1",
      ).get();
      if (!row) throw new Error('No open cash shift to close.');
      const events = parseJsonSafe(row.cash_events, []);
      const netEvents = sumCashEvents(events);
      const { cashSales } = computeTenderBreakdown(tx, row.opened_at);
      const expected = row.opening_cash_minor + cashSales + netEvents;
      const counted = Math.max(0, Math.trunc(Number(countedCashMinor) || 0));
      const variance = counted - expected;

      tx.prepare(
        "UPDATE cash_shifts SET closed_by_name = ?, expected_cash_minor = ?, counted_cash_minor = ?, variance_minor = ?, status = 'CLOSED', closed_at = ? WHERE id = ?",
      ).run(actorName, expected, counted, variance, nowTs, row.id);
      const out = {
        id: row.id,
        opened_by_name: row.opened_by_name,
        closed_by_name: actorName,
        opening_cash_minor: row.opening_cash_minor,
        cash_events: events,
        expected_cash_minor: expected,
        counted_cash_minor: counted,
        variance_minor: variance,
        status: 'CLOSED',
        opened_at: row.opened_at,
        closed_at: nowTs,
      };
      enqueueOutboxTx(tx, 'SHIFT_RECORD', out, nowTs);
      return out;
    });
  };

  p.generateDayEndZReport = function generateDayEndZReport(cashDenominations, countedCashMinor, actorName, nowTs) {
    const { enqueueOutboxTx } = require('./index.cjs');
    const { loadInvoiceSnapshotTx } = require('./pos/helpers.cjs');
    return this.withTx((tx) => {
      const lastZRow = tx.prepare('SELECT COALESCE(MAX(created_at), 0) AS ts FROM day_end_reports').get();
      const lastZTs = lastZRow ? Number(lastZRow.ts) || 0 : 0;
      const unsettledRow = tx.prepare(
        "SELECT COUNT(*) AS c FROM invoices WHERE z_report_id IS NULL AND status IN ('UNPAID', 'PARTIAL') AND paid_minor < grand_total_minor AND invoice_type != 'CREDIT_NOTE'",
      ).get();
      const unsettledBills = unsettledRow ? Number(unsettledRow.c) || 0 : 0;
      if (unsettledBills > 0) {
        throw new Error(`Settle or cancel ${unsettledBills} unpaid tax invoice(s) before Fiscal Day-Close (Z-Close).`);
      }
      const agg = tx.prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN invoice_type != 'CREDIT_NOTE' THEN 1 ELSE 0 END), 0) AS bill_count,
          MIN(CASE WHEN invoice_type != 'CREDIT_NOTE' THEN invoice_number ELSE NULL END) AS bill_min,
          MAX(CASE WHEN invoice_type != 'CREDIT_NOTE' THEN invoice_number ELSE NULL END) AS bill_max,
          COALESCE(SUM(CASE WHEN invoice_type = 'CREDIT_NOTE' THEN -grand_total_minor ELSE grand_total_minor END), 0) AS grand_sum,
          COALESCE(SUM(CASE WHEN invoice_type = 'CREDIT_NOTE' THEN -tax_minor ELSE tax_minor END), 0) AS tax_sum,
          COALESCE(SUM(CASE WHEN invoice_type = 'CREDIT_NOTE' THEN -discount_minor ELSE discount_minor END), 0) AS disc_sum
        FROM invoices
        WHERE z_report_id IS NULL AND status != 'CANCELLED'
      `).get() || { bill_count: 0, bill_min: null, bill_max: null, grand_sum: 0, tax_sum: 0, disc_sum: 0 };

      const { tenders, cashSales } = computeTenderBreakdown(tx, lastZTs);
      let shiftFloatAndEvents = 0;
      const shifts = tx.prepare('SELECT opening_cash_minor, cash_events FROM cash_shifts WHERE opened_at > ?').all(lastZTs);
      for (const s of shifts) {
        shiftFloatAndEvents += (Number(s.opening_cash_minor) || 0) + sumCashEvents(parseJsonSafe(s.cash_events, []));
      }
      const expectedCash = shiftFloatAndEvents + cashSales;
      const counted = Math.max(0, Math.trunc(Number(countedCashMinor) || 0));
      const variance = counted - expectedCash;
      const cutoffRow = tx.prepare('SELECT day_cutoff_hour FROM outlet_snapshot LIMIT 1').get();
      const cutoffHour = cutoffRow ? Number(cutoffRow.day_cutoff_hour) || 4 : 4;
      const businessDate = istBusinessDate(nowTs - clamp(cutoffHour, 0, 12) * 3600);
      const id = newUuid();

      tx.prepare(`
        INSERT INTO day_end_reports
          (id, business_date, bill_count, bill_seq_min, bill_seq_max, grand_total_sum_minor,
           tax_total_minor, discount_total_minor, tender_breakdown, cash_denominations,
           expected_cash_minor, counted_cash_minor, variance_minor, closed_by_name, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, businessDate, Number(agg.bill_count) || 0, agg.bill_min ?? null, agg.bill_max ?? null,
        Number(agg.grand_sum) || 0, Number(agg.tax_sum) || 0, Number(agg.disc_sum) || 0,
        JSON.stringify(tenders), JSON.stringify(cashDenominations || {}),
        expectedCash, counted, variance, actorName, nowTs,
      );

      tx.prepare('UPDATE invoices SET z_report_id = ? WHERE z_report_id IS NULL').run(id);
      const sealedIds = tx.prepare('SELECT id FROM invoices WHERE z_report_id = ?').all(id);
      for (const r of sealedIds) {
        try {
          enqueueOutboxTx(tx, 'INVOICE_RECORD', loadInvoiceSnapshotTx(tx, r.id), nowTs);
        } catch {
          // ignore
        }
      }

      const out = {
        id,
        business_date: businessDate,
        bill_count: Number(agg.bill_count) || 0,
        bill_seq_min: agg.bill_min ?? null,
        bill_seq_max: agg.bill_max ?? null,
        grand_total_sum_minor: Number(agg.grand_sum) || 0,
        tax_total_minor: Number(agg.tax_sum) || 0,
        discount_total_minor: Number(agg.disc_sum) || 0,
        tender_breakdown: tenders,
        cash_denominations: cashDenominations || {},
        expected_cash_minor: expectedCash,
        counted_cash_minor: counted,
        variance_minor: variance,
        closed_by_name: actorName,
        created_at: nowTs,
      };
      enqueueOutboxTx(tx, 'DAY_END_REPORT', out, nowTs);
      return out;
    });
  };

  p.listDayEndReports = function listDayEndReports() {
    return this.conn.prepare(
      'SELECT id, business_date, bill_count, bill_seq_min, bill_seq_max, grand_total_sum_minor, tax_total_minor, discount_total_minor, tender_breakdown, cash_denominations, expected_cash_minor, counted_cash_minor, variance_minor, closed_by_name, created_at FROM day_end_reports ORDER BY created_at DESC LIMIT 60',
    ).all().map((r) => ({
      ...r,
      tender_breakdown: parseJsonSafe(r.tender_breakdown, {}),
      cash_denominations: parseJsonSafe(r.cash_denominations, {}),
    }));
  };

  p.listPrinters = function listPrinters() {
    return this.conn.prepare(
      'SELECT id, name, connection_type, address, port, paper_width_mm, fallback_printer_id, opens_cash_drawer, print_roles, station_codes, copies, is_active FROM printers ORDER BY name ASC',
    ).all().map((r) => ({
      ...r,
      opens_cash_drawer: r.opens_cash_drawer !== 0,
      print_roles: parseJsonSafe(r.print_roles, []),
      station_codes: parseJsonSafe(r.station_codes, []),
      is_active: r.is_active !== 0,
    }));
  };

  p.upsertPrinter = function upsertPrinter(input) {
    const connType = String(input.connection_type || 'TCP_9100').trim().toUpperCase();
    if (!['TCP_9100', 'WINDOWS_RAW', 'VIRTUAL'].includes(connType)) {
      throw new Error(`Unsupported connection_type '${connType}'.`);
    }
    const id = input.id || newUuid();
    const rawRoles = Array.isArray(input.print_roles) ? input.print_roles : [];
    const roles = rawRoles.length
      ? rawRoles.map((s) => String(s).trim().toUpperCase()).filter(Boolean)
      : ['RECEIPT', 'KOT', 'VOID_KOT', 'Z_REPORT'];
    const stations = (Array.isArray(input.station_codes) ? input.station_codes : [])
      .map((s) => String(s).trim().toUpperCase())
      .filter(Boolean);
    const copies = clamp(Number(input.copies) || 1, 1, 5);
    const width = Number(input.paper_width_mm) <= 58 ? 58 : 80;
    const port = clamp(Number(input.port) || 9100, 1, 65535);
    const isActive = input.is_active !== false;
    const opensDrawer = Boolean(input.opens_cash_drawer);
    const name = String(input.name || '').trim();
    const address = String(input.address || '').trim();

    this.conn.prepare(`
      INSERT INTO printers (id, name, connection_type, address, port, paper_width_mm, fallback_printer_id, opens_cash_drawer, print_roles, station_codes, copies, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, connection_type = excluded.connection_type, address = excluded.address,
        port = excluded.port, paper_width_mm = excluded.paper_width_mm,
        fallback_printer_id = excluded.fallback_printer_id,
        opens_cash_drawer = excluded.opens_cash_drawer,
        print_roles = excluded.print_roles, station_codes = excluded.station_codes,
        copies = excluded.copies, is_active = excluded.is_active
    `).run(
      id, name, connType, address, port, width, input.fallback_printer_id ?? null,
      opensDrawer ? 1 : 0, JSON.stringify(roles), JSON.stringify(stations),
      copies, isActive ? 1 : 0,
    );

    return {
      id, name, connection_type: connType, address, port, paper_width_mm: width,
      fallback_printer_id: input.fallback_printer_id ?? null, opens_cash_drawer: opensDrawer,
      print_roles: roles, station_codes: stations, copies, is_active: isActive,
    };
  };

  p.deletePrinter = function deletePrinter(id) {
    this.conn.prepare('DELETE FROM printers WHERE id = ?').run(id);
  };

  p.getPrinter = function getPrinter(id) {
    const r = this.conn.prepare(
      'SELECT id, name, connection_type, address, port, paper_width_mm, fallback_printer_id, opens_cash_drawer, print_roles, station_codes, copies FROM printers WHERE id = ? AND is_active = 1',
    ).get(id);
    if (!r) return null;
    return {
      ...r,
      port: clamp(Number(r.port) || 9100, 1, 65535),
      opens_cash_drawer: r.opens_cash_drawer !== 0,
      print_roles: parseJsonSafe(r.print_roles, []),
      station_codes: parseJsonSafe(r.station_codes, []),
      copies: clamp(Number(r.copies) || 1, 1, 5),
    };
  };

  p.enqueuePrintJob = function enqueuePrintJob(jobType, printerId, referenceId, payloadText, nowTs) {
    return enqueuePrintJobRawTx(this.conn, jobType, printerId, referenceId, payloadText, null, nowTs);
  };

  p.enqueueRawPrintJob = function enqueueRawPrintJob(jobType, printerId, referenceId, payloadText, rawBytes, nowTs) {
    const b64 = Buffer.isBuffer(rawBytes) ? rawBytes.toString('base64') : Buffer.from(rawBytes).toString('base64');
    return enqueuePrintJobRawTx(this.conn, jobType, printerId, referenceId, payloadText, b64, nowTs);
  };

  p.claimPendingPrintJobs = function claimPendingPrintJobs(limit = 10) {
    const rows = this.conn.prepare(
      "SELECT id, job_type, printer_id, payload_text, raw_bytes_b64 FROM print_jobs WHERE status = 'PENDING' ORDER BY created_at ASC LIMIT ?",
    ).all(limit);
    const upd = this.conn.prepare("UPDATE print_jobs SET status = 'PRINTING', attempts = attempts + 1 WHERE id = ?");
    for (const job of rows) upd.run(job.id);
    return rows;
  };

  p.markPrintJobResult = function markPrintJobResult(jobId, ok, err, nowTs) {
    if (ok) {
      this.conn.prepare(
        "UPDATE print_jobs SET status = 'PRINTED', last_error = NULL, printed_at = ? WHERE id = ?",
      ).run(nowTs, jobId);
    } else {
      this.conn.prepare(
        "UPDATE print_jobs SET status = 'FAILED', last_error = ? WHERE id = ?",
      ).run(err || 'Printer unreachable', jobId);
    }
  };

  p.listPrintJobs = function listPrintJobs(limit = 50) {
    return this.conn.prepare(
      'SELECT id, job_type, printer_id, reference_id, status, attempts, last_error, created_at, printed_at FROM print_jobs ORDER BY created_at DESC LIMIT ?',
    ).all(limit);
  };

  p.failedPrintJobsCount = function failedPrintJobsCount() {
    const row = this.conn.prepare("SELECT COUNT(*) AS c FROM print_jobs WHERE status = 'FAILED'").get();
    return row ? Number(row.c) || 0 : 0;
  };

  p.retryAllFailedPrintJobs = function retryAllFailedPrintJobs() {
    return Number(
      this.conn.prepare("UPDATE print_jobs SET status = 'PENDING', last_error = NULL WHERE status = 'FAILED'").run().changes,
    ) || 0;
  };

  p.dismissFailedPrintJobs = function dismissFailedPrintJobs() {
    return Number(this.conn.prepare("DELETE FROM print_jobs WHERE status = 'FAILED'").run().changes) || 0;
  };

  // LAN Clients
  p.createLanClient = function createLanClient(deviceName, appVersion, protocolVersion, nowTs, masterAppVersion = '0.1.0') {
    const name = String(deviceName || '').trim() || 'Node Terminal';
    const id = newUuid();
    const token = generateSecureToken('rlan_');
    const tokenHash = sha256Hex(token);
    let compat = 'COMPATIBLE';
    if (protocolVersion !== null && protocolVersion !== undefined) {
      if (protocolVersion > PROTOCOL_VERSION) compat = 'PEER_NEWER';
      else if (protocolVersion < MIN_LAN_PROTOCOL_VERSION) compat = 'PEER_TOO_OLD';
    }
    this.conn.prepare(
      "INSERT INTO lan_clients (id, device_name, token_hash, status, app_version, protocol_version, last_compat_status, paired_at, last_seen_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?)",
    ).run(id, name, tokenHash, appVersion ?? null, protocolVersion ?? null, compat, nowTs, nowTs);
    return {
      client_id: id,
      device_name: name,
      lan_token: token,
      master_app_version: masterAppVersion,
      master_protocol_version: PROTOCOL_VERSION,
    };
  };

  p.verifyLanToken = function verifyLanToken(token, nowTs) {
    return this.verifyLanTokenWithMeta(token, null, null, nowTs);
  };

  p.verifyLanTokenWithMeta = function verifyLanTokenWithMeta(token, appVersion, protocolVersion, nowTs) {
    const trimmed = String(token || '').trim();
    if (!trimmed) return null;
    const hash = sha256Hex(trimmed);
    const row = this.conn.prepare(
      "SELECT id, device_name FROM lan_clients WHERE token_hash = ? AND status = 'ACTIVE'",
    ).get(hash);
    if (!row) return null;
    let compat = null;
    if (protocolVersion !== null && protocolVersion !== undefined) {
      if (protocolVersion > PROTOCOL_VERSION) compat = 'PEER_NEWER';
      else if (protocolVersion < MIN_LAN_PROTOCOL_VERSION) compat = 'PEER_TOO_OLD';
      else compat = 'COMPATIBLE';
    }
    this.conn.prepare(
      'UPDATE lan_clients SET last_seen_at = ?, app_version = COALESCE(?, app_version), protocol_version = COALESCE(?, protocol_version), last_compat_status = COALESCE(?, last_compat_status) WHERE id = ?',
    ).run(nowTs, appVersion ?? null, protocolVersion ?? null, compat, row.id);
    return { id: row.id, name: row.device_name };
  };

  p.lookupLanIdempotency = function lookupLanIdempotency(clientId, key) {
    const row = this.conn.prepare(
      'SELECT status_code, response_body FROM lan_idempotency_keys WHERE lan_client_id = ? AND idempotency_key = ?',
    ).get(clientId, key);
    if (!row) return null;
    return { statusCode: Number(row.status_code) || 200, body: String(row.response_body) };
  };

  p.saveLanIdempotency = function saveLanIdempotency(clientId, key, method, reqPath, statusCode, body, nowTs) {
    this.conn.prepare(
      'INSERT OR IGNORE INTO lan_idempotency_keys (idempotency_key, lan_client_id, method, path, status_code, response_body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(key, clientId, method, reqPath, statusCode, body, nowTs);
  };

  p.listLanClients = function listLanClients() {
    return this.conn.prepare(
      'SELECT id, device_name, status, app_version, protocol_version, last_compat_status, paired_at, last_seen_at FROM lan_clients ORDER BY paired_at DESC',
    ).all();
  };

  p.revokeLanClient = function revokeLanClient(id) {
    this.conn.prepare("UPDATE lan_clients SET status = 'REVOKED' WHERE id = ?").run(id);
  };
}

attachOpsMethods.enqueuePrintJobRawTx = enqueuePrintJobRawTx;
attachOpsMethods.loadActivePrintersTx = loadActivePrintersTx;
attachOpsMethods.resolvePrintersForStationTx = resolvePrintersForStationTx;
attachOpsMethods.resolvePrintersForRoleTx = resolvePrintersForRoleTx;
attachOpsMethods.loadOutletSettingsJsonTx = loadOutletSettingsJsonTx;

module.exports = attachOpsMethods;
