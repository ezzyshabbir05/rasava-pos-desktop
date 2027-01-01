'use strict';

const { jsonErr, mapDomainErr } = require('../error.cjs');
const { unixNow } = require('../utils.cjs');
const { formatZReportEscpos, formatTestSlip } = require('../escpos.cjs');
const { listWindowsPrinters } = require('../printer.cjs');
const { detectLanIp } = require('../mdns.cjs');
const { requireStaffSession, requirePerm, requireAnyPerm } = require('./pos.cjs');

function badReq(err) {
  return mapDomainErr('OPERATION_FAILED', err);
}

function localCurrentShift(state, headers) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  return { status: 200, body: state.db.currentShiftXReport() };
}

function localOpenShift(state, headers, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requireAnyPerm(auth.actor, ['pos.settle', 'reports.view']);
  if (perm) return perm;
  try {
    const out = state.db.openShift(req?.opening_cash_minor ?? 0, auth.actor.displayLabel(), nowTs);
    state.emitLocal('SHIFT_UPDATED');
    return { status: 200, body: out };
  } catch (err) {
    return badReq(err);
  }
}

function localCashEvent(state, headers, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requireAnyPerm(auth.actor, ['pos.settle', 'reports.view']);
  if (perm) return perm;
  try {
    const out = state.db.addCashEvent(req?.kind, Math.trunc(Number(req?.amount_minor) || 0), req?.reason || '', auth.actor.displayLabel(), nowTs);
    state.emitLocal('SHIFT_UPDATED');
    return { status: 200, body: out };
  } catch (err) {
    return badReq(err);
  }
}

function localCloseShift(state, headers, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requireAnyPerm(auth.actor, ['pos.settle', 'reports.view']);
  if (perm) return perm;
  try {
    const out = state.db.closeShift(req?.counted_cash_minor ?? 0, auth.actor.displayLabel(), nowTs);
    state.emitLocal('SHIFT_UPDATED');
    return { status: 200, body: out };
  } catch (err) {
    return badReq(err);
  }
}

function localListDayEnd(state, headers) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'reports.view');
  if (perm) return perm;
  return { status: 200, body: { reports: state.db.listDayEndReports() } };
}

function localCreateDayEnd(state, headers, req) {
  const now = unixNow();
  const auth = requireStaffSession(headers, state, now);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'reports.view');
  if (perm) return perm;
  try {
    const out = state.db.generateDayEndZReport(req?.cash_denominations || {}, req?.counted_cash_minor ?? 0, auth.actor.displayLabel(), now);
    const outlet = state.db.loadOutlet();
    const outletName = outlet ? outlet.trade_name : 'Rasava Outlet';
    const zPrinters = state.db.listPrinters().filter(
      (pr) => pr.is_active && Array.isArray(pr.print_roles) && pr.print_roles.includes('Z_REPORT'),
    );
    for (const prInfo of zPrinters) {
      const pr = state.db.getPrinter(prInfo.id);
      if (pr) {
        const { text, bytes } = formatZReportEscpos(out, outletName, pr.paper_width_mm);
        state.db.enqueueRawPrintJob('Z_REPORT', pr.id, out.id, text, bytes, now);
      }
    }
    state.emitLocal('SHIFT_UPDATED');
    state.emitLocal('PRINT_QUEUE_UPDATED');
    return { status: 200, body: out };
  } catch (err) {
    return badReq(err);
  }
}

function localListPrinters(state, headers) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  return { status: 200, body: { printers: state.db.listPrinters() } };
}

function localUpsertPrinter(state, headers, req) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'settings.manage');
  if (perm) return perm;
  try {
    return { status: 200, body: state.db.upsertPrinter(req || {}) };
  } catch (err) {
    return badReq(err);
  }
}

async function localListWindowsPrinters() {
  const printers = await listWindowsPrinters();
  return { status: 200, body: { printers } };
}

function localTestPrinter(state, headers, id) {
  const now = unixNow();
  const auth = requireStaffSession(headers, state, now);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'settings.manage');
  if (perm) return perm;
  const pr = state.db.getPrinter(id);
  if (!pr) return jsonErr(400, 'OPERATION_FAILED', 'Printer not found or inactive.');
  try {
    const { text, bytes } = formatTestSlip(pr.name, pr.station_codes, pr.paper_width_mm, pr.opens_cash_drawer);
    const out = state.db.enqueueRawPrintJob('TEST', pr.id, null, text, bytes, now);
    state.emitLocal('PRINT_QUEUE_UPDATED');
    return { status: 200, body: out };
  } catch (err) {
    return badReq(err);
  }
}

function localDeletePrinter(state, headers, id) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'settings.manage');
  if (perm) return perm;
  state.db.deletePrinter(id);
  return { status: 200, body: { ok: true } };
}

function localListPrintJobs(state, headers) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  return {
    status: 200,
    body: {
      failed_count: state.db.failedPrintJobsCount(),
      jobs: state.db.listPrintJobs(50),
    },
  };
}

function localEnqueuePrintJob(state, headers, req) {
  const now = unixNow();
  const auth = requireStaffSession(headers, state, now);
  if (auth.error) return auth.error;
  const perm = requireAnyPerm(auth.actor, ['pos.order', 'pos.settle', 'settings.manage']);
  if (perm) return perm;
  try {
    const out = state.db.enqueuePrintJob(req?.job_type, req?.printer_id ?? null, req?.reference_id ?? null, req?.payload_text || '', now);
    state.emitLocal('PRINT_QUEUE_UPDATED');
    return { status: 200, body: out };
  } catch (err) {
    return badReq(err);
  }
}

function localRetryPrintJobs(state, headers) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'settings.manage');
  if (perm) return perm;
  const retried = state.db.retryAllFailedPrintJobs();
  state.emitLocal('PRINT_QUEUE_UPDATED');
  return { status: 200, body: { retried } };
}

function localDismissPrintJobs(state, headers) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'settings.manage');
  if (perm) return perm;
  const dismissed = state.db.dismissFailedPrintJobs();
  state.emitLocal('PRINT_QUEUE_UPDATED');
  return { status: 200, body: { dismissed } };
}

function localLanStatus(state) {
  const ip = detectLanIp();
  const actualPort = state.lanPort || 0;
  const lanActive = actualPort > 0;
  return {
    status: 200,
    body: {
      lan_active: lanActive,
      lan_ip: ip,
      lan_port: lanActive ? actualPort : state.lanPreferredPort,
      pending_requests: state.lanPairRequests.listPending(unixNow()),
      mdns: state.mdns.status(),
      clients: state.db.listLanClients(),
    },
  };
}

async function localLanDiscover(state) {
  const masters = await state.mdns.discover(1800);
  return { status: 200, body: { masters } };
}

function localLanApproveRequest(state, headers, id, body) {
  const now = unixNow();
  const auth = requireStaffSession(headers, state, now);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'settings.manage');
  if (perm) return perm;
  const matchCode = body?.match_code || '';
  const infoRes = state.lanPairRequests.takePendingDeviceInfo(id, matchCode, now);
  if (infoRes.error === 'MATCH_CODE_MISMATCH') {
    return jsonErr(400, 'MATCH_CODE_MISMATCH', 'The 4-digit match code does not match the requesting terminal.');
  }
  if (infoRes.error) {
    return jsonErr(404, 'PAIR_REQUEST_EXPIRED', 'Pairing request was not found or has expired.');
  }
  try {
    const client = state.db.createLanClient(
      infoRes.deviceName,
      infoRes.appVersion,
      infoRes.protocolVersion,
      now,
      state.appVersion,
    );
    const outlet = state.db.loadOutlet();
    if (outlet) {
      client.outlet_code = outlet.outlet_code;
      client.outlet_name = outlet.trade_name;
    }
    const ident = state.db.loadIdentity();
    if (ident) {
      client.station_id = ident.device_id;
      client.station_code = ident.device_code;
      client.station_pubkey_b64 = ident.device_pubkey_b64;
    }
    state.lanPairRequests.markApproved(id, client, now);
    state.emitLocal('LAN_CLIENT_PAIRED');
    return { status: 200, body: { ok: true, client_id: client.client_id, device_name: client.device_name } };
  } catch (err) {
    return badReq(err);
  }
}

function localLanRejectRequest(state, headers, id) {
  const now = unixNow();
  const auth = requireStaffSession(headers, state, now);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'settings.manage');
  if (perm) return perm;
  state.lanPairRequests.markRejected(id, now);
  state.emitLocal('LAN_PAIR_REQUESTED');
  return { status: 200, body: { ok: true } };
}

function localLanRevokeClient(state, headers, id) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'settings.manage');
  if (perm) return perm;
  state.db.revokeLanClient(id);
  state.emitLocalExtra('LAN_CLIENT_REVOKED', { client_id: id });
  return { status: 200, body: { ok: true } };
}

function localInventoryMaterials(state, headers) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  return {
    status: 200,
    body: {
      inventory_tracked: state.db.isInventoryTracked(),
      items: state.db.listAllItems(),
    },
  };
}

function localInventoryLowStock(state, headers) {
  const auth = requireStaffSession(headers, state);
  if (auth.error) return auth.error;
  return { status: 200, body: { low_stock: state.db.listLowStockItems() } };
}

function localLogWastage(state, headers, req) {
  const nowTs = unixNow();
  const auth = requireStaffSession(headers, state, nowTs);
  if (auth.error) return auth.error;
  const perm = requirePerm(auth.actor, 'inventory.manage');
  if (perm) return perm;
  try {
    const out = state.db.logLocalWastage(
      req?.inventory_item_id,
      req?.unit_code || '',
      Math.trunc(Number(req?.input_qty_th) || 0),
      req?.reason || '',
      req?.notes || '',
      auth.actor.displayLabel(),
      nowTs,
    );
    state.emitLocal('INVENTORY_UPDATED');
    return { status: 200, body: out };
  } catch (err) {
    return badReq(err);
  }
}

module.exports = {
  localCurrentShift,
  localOpenShift,
  localCashEvent,
  localCloseShift,
  localListDayEnd,
  localCreateDayEnd,
  localListPrinters,
  localUpsertPrinter,
  localListWindowsPrinters,
  localTestPrinter,
  localDeletePrinter,
  localListPrintJobs,
  localEnqueuePrintJob,
  localRetryPrintJobs,
  localDismissPrintJobs,
  localLanStatus,
  localLanDiscover,
  localLanApproveRequest,
  localLanRejectRequest,
  localLanRevokeClient,
  localInventoryMaterials,
  localInventoryLowStock,
  localLogWastage,
};
