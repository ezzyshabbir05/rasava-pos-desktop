'use strict';

const os = require('node:os');
const { jsonErr, dbErr, badCloudResponse, licenseVerifyErr, backupErr } = require('./error.cjs');
const { unixNow, parseRfc3339Unix, newUuid } = require('./utils.cjs');
const {
  apiBaseUrl,
  defaultTrustedKeys,
  generateDeviceKeypairB64,
  hardwareFingerprintHash,
  isPinnedServerKeyValid,
  verifyLicenseLease,
} = require('./lease.cjs');
const { PROTOCOL_VERSION, PROTOCOL_HEADER, APP_VERSION_HEADER, CLIENT_KIND_HEADER, REQUEST_ID_HEADER } = require('./protocol.cjs');
const catalogSvc = require('./services/catalog.cjs');
const staffSvc = require('./services/staff.cjs');
const posSvc = require('./services/pos.cjs');
const opsSvc = require('./services/ops.cjs');
const syncSvc = require('./services/sync.cjs');
const lanHub = require('./services/lan-hub.cjs');

async function localPairingStart(state, body) {
  const existing = state.db.loadIdentity();
  if (existing && existing.device_status === 'ACTIVE') {
    return jsonErr(409, 'ALREADY_PAIRED', 'This PC is already linked to a Host Terminal. Unlink it before starting a new link.');
  }
  const { privkeyB64, pubkeyB64 } = generateDeviceKeypairB64();
  const hwHash = hardwareFingerprintHash();
  const hostname = process.env.COMPUTERNAME || process.env.HOSTNAME || os.hostname() || null;
  const appVer = body?.app_version && String(body.app_version).trim() ? String(body.app_version).trim() : state.appVersion;
  let res;
  try {
    res = await fetch(`${apiBaseUrl()}/api/v1/master-station/pairing/init`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        [APP_VERSION_HEADER]: appVer,
        [CLIENT_KIND_HEADER]: 'master',
        [REQUEST_ID_HEADER]: newUuid(),
      },
      body: JSON.stringify({
        device_pubkey_b64: pubkeyB64,
        hardware_id_hash: hwHash,
        hostname,
        os_info: body?.os_info ?? null,
        app_version: appVer,
      }),
      signal: AbortSignal.timeout(12000),
    });
  } catch (err) {
    console.warn('cloud pairing init failed:', err.message);
    return jsonErr(502, 'CLOUD_UNREACHABLE', 'Could not reach Rasava Meridian. Please check your internet connection.');
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let code = 'PAIR_INIT_FAILED';
    let msg = `Pairing init rejected (${res.status})`;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error?.code) code = parsed.error.code;
      if (parsed?.error?.message) msg = parsed.error.message;
    } catch {
      // ignore
    }
    return jsonErr(res.status, code, msg);
  }
  let init;
  try {
    init = await res.json();
  } catch (err) {
    return badCloudResponse('pairing_init', err);
  }
  const prevSecret = state.pendingPairing ? state.pendingPairing.pollSecret : null;
  state.pendingPairing = {
    privkeyB64,
    pubkeyB64,
    pollSecret: init.poll_secret,
  };
  if (prevSecret) {
    fetch(`${apiBaseUrl()}/api/v1/master-station/pairing/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poll_secret: prevSecret }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  }
  return {
    status: 200,
    body: {
      user_code: init.user_code,
      verify_url: init.verify_url,
      expires_at: init.expires_at,
      poll_interval_secs: init.poll_interval_secs,
      hostname,
    },
  };
}

async function localPairingCancel(state) {
  const prevSecret = state.pendingPairing ? state.pendingPairing.pollSecret : null;
  state.pendingPairing = null;
  if (prevSecret) {
    try {
      await fetch(`${apiBaseUrl()}/api/v1/master-station/pairing/cancel`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          [APP_VERSION_HEADER]: state.appVersion,
          [CLIENT_KIND_HEADER]: 'master',
          [REQUEST_ID_HEADER]: newUuid(),
        },
        body: JSON.stringify({ poll_secret: prevSecret }),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      // ignore
    }
  }
  return { status: 200, body: { ok: true } };
}

async function localPairingPoll(state) {
  const session = state.pendingPairing;
  if (!session) return jsonErr(400, 'NO_ACTIVE_PAIRING', 'Start pairing first.');
  const now = unixNow();
  let res;
  try {
    res = await fetch(`${apiBaseUrl()}/api/v1/master-station/pairing/poll`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        [APP_VERSION_HEADER]: state.appVersion,
        [CLIENT_KIND_HEADER]: 'master',
        [REQUEST_ID_HEADER]: newUuid(),
      },
      body: JSON.stringify({
        poll_secret: session.pollSecret,
        device_pubkey_b64: session.pubkeyB64,
      }),
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    return jsonErr(502, 'CLOUD_UNREACHABLE', 'Unable to reach Rasava Meridian. Check your internet connection.');
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let code = 'PAIR_POLL_FAILED';
    let msg = `Poll rejected (${res.status})`;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error?.code) code = parsed.error.code;
      if (parsed?.error?.message) msg = parsed.error.message;
    } catch {
      // ignore
    }
    return jsonErr(res.status, code, msg);
  }
  let data;
  try {
    data = await res.json();
  } catch (err) {
    return badCloudResponse('pairing_poll', err);
  }
  if (data.status === 'PENDING') return { status: 200, body: { status: 'PENDING' } };
  if (data.status === 'REJECTED' || data.status === 'EXPIRED') {
    state.pendingPairing = null;
    return { status: 200, body: { status: data.status, reason: data.reason ?? null } };
  }

  const {
    station_id, station_code, station_token, server_ed25519_kid,
    server_ed25519_pubkey_b64, outlet: outletSnap, license_lease_jwt, server_time_utc,
  } = data;
  if (
    !station_id || !station_code || !station_token || !server_ed25519_kid ||
    !server_ed25519_pubkey_b64 || !outletSnap || !license_lease_jwt || !server_time_utc
  ) {
    return jsonErr(502, 'BAD_CLOUD_RESPONSE', 'Incomplete pairing response.');
  }
  if (!isPinnedServerKeyValid(server_ed25519_kid, server_ed25519_pubkey_b64)) {
    state.db.addSyncLog('PAIR', 'ERROR', 'Server returned mismatched pinned Ed25519 key', now);
    return jsonErr(502, 'SERVER_KEY_MISMATCH', 'Cloud server signing key does not match the pinned Rasava public key.');
  }
  let claims;
  try {
    claims = verifyLicenseLease(license_lease_jwt, defaultTrustedKeys()).claims;
  } catch (err) {
    state.db.addSyncLog('PAIR', 'ERROR', 'License verification failed', now);
    return licenseVerifyErr(err);
  }
  if (
    String(claims.station_id) !== String(station_id) ||
    String(claims.outlet_id) !== String(outletSnap.outlet_id) ||
    String(claims.tenant_id) !== String(outletSnap.tenant_id)
  ) {
    return jsonErr(502, 'LEASE_IDENTITY_MISMATCH', 'Signed lease claims did not match the approved Host Terminal.');
  }

  const serverTs = parseRfc3339Unix(server_time_utc) ?? now;
  state.clockSkewSecs = Math.abs(serverTs - now);
  const existingIdent = state.db.loadIdentity();
  const deviceName = existingIdent && existingIdent.device_name && existingIdent.device_name.trim()
    ? existingIdent.device_name
    : 'Billing PC';
  const ident = {
    device_id: station_id,
    tenant_id: outletSnap.tenant_id,
    outlet_id: outletSnap.outlet_id,
    device_code: station_code,
    device_name: deviceName,
    device_role: 'MASTER_PC',
    device_status: 'ACTIVE',
    device_privkey_b64: session.privkeyB64,
    device_pubkey_b64: session.pubkeyB64,
    device_token: station_token,
    server_kid: server_ed25519_kid,
    server_pubkey_b64: server_ed25519_pubkey_b64,
    paired_at: serverTs,
  };
  const outlet = {
    outlet_id: outletSnap.outlet_id, tenant_id: outletSnap.tenant_id, outlet_code: outletSnap.outlet_code,
    trade_name: outletSnap.trade_name, legal_name: outletSnap.legal_name, gstin: outletSnap.gstin,
    gst_state_code: outletSnap.gst_state_code, fssai_number: outletSnap.fssai_number,
    address_line1: outletSnap.address_line1, city: outletSnap.city, state_name: outletSnap.state_name,
    pincode: outletSnap.pincode, phone: outletSnap.phone, day_cutoff_hour: outletSnap.day_cutoff_hour ?? 4,
    synced_at: serverTs,
  };
  const lic = {
    license_lease_jwt,
    plan_code: claims.plan_code ?? null,
    plan_name: claims.plan_name ?? null,
    status: String(claims.status || 'ACTIVE').toUpperCase(),
    valid_until_utc: claims.valid_until_utc,
    grace_until_utc: claims.grace_until_utc,
    license_version: claims.license_version,
    last_cloud_sync_utc: serverTs,
    last_seen_wall_utc: Math.max(serverTs, now),
  };
  try {
    state.db.savePairState(ident, outlet, lic);
  } catch (err) {
    return dbErr('save_pair_state', err);
  }
  state.pendingPairing = null;
  state.db.addSyncLog('PAIR', 'SUCCESS', `Linked ${deviceName} (${station_code}) to ${outlet.trade_name}`, serverTs);
  await lanHub.startLanHub(state, dispatchSharedRoute);
  state.cloudReachable = true;
  state.lastSyncError = null;
  const pullRes = await syncSvc.performDeltaPull(state, true);
  state.emitLocal('PAIRED');
  const out = state.buildStatusPayload();
  out.status = 'APPROVED';
  out.initial_sync_ok = !pullRes?.error;
  out.initial_sync_error = pullRes?.error?.body?.error?.message ?? null;
  return { status: 200, body: out };
}

async function localSync(state, body) {
  const hb = await syncSvc.performHeartbeat(state);
  if (hb.error) return hb.error;
  let syncMsg = hb.message;
  if (hb.online && body?.force_full) {
    const pull = await syncSvc.performDeltaPull(state, true);
    if (pull.error) return pull.error;
    syncMsg = 'Full sync completed';
  }
  const payload = state.buildStatusPayload();
  payload.online = hb.online;
  payload.sync_message = syncMsg;
  return { status: 200, body: payload };
}

function localBackup(state) {
  try {
    const info = state.db.createBackup(state.backupDir, syncSvc.BACKUP_KEEP_COUNT);
    state.db.addSyncLog('BACKUP', 'SUCCESS', `Created ${info.file_name}`, info.created_at);
    return { status: 200, body: { backup: info } };
  } catch (err) {
    return backupErr(err);
  }
}

function localDiagnostics(state) {
  const logs = state.db.listSyncLogs(50);
  const ident = state.db.loadIdentity();
  const outlet = state.db.loadOutlet();
  const hwHash = hardwareFingerprintHash();
  return {
    status: 200,
    body: {
      generated_at_utc: new Date().toISOString(),
      bridge_version: state.appVersion,
      runtime: `electron-node-${process.version}`,
      os: process.platform,
      arch: process.arch,
      hardware_hash_prefix: hwHash.slice(0, 12),
      clock_skew_secs: state.clockSkewSecs,
      db: {
        journal_mode: state.db.journalMode(),
        size_bytes: state.db.fileSizeBytes(),
        integrity: state.dbIntegrity,
        last_backup: state.db.latestBackupInfo(state.backupDir),
      },
      device: ident
        ? {
            device_id: ident.device_id,
            device_code: ident.device_code,
            device_name: ident.device_name,
            device_role: ident.device_role,
            device_status: ident.device_status,
            server_kid: ident.server_kid,
            paired_at: ident.paired_at,
          }
        : null,
      outlet_code: outlet ? outlet.outlet_code : null,
      recent_sync_logs: logs,
    },
  };
}

async function localUnlink(state, body) {
  const now = unixNow();
  const ident = state.db.loadIdentity();
  if (ident && ident.device_status === 'ACTIVE') {
    let cloudOk = false;
    try {
      const res = await syncSvc.signedStationFetch('POST', '/api/v1/master-station/unlink', ident, now, state.appVersion);
      if (res && (res.ok || res.status === 401 || res.status === 403 || res.status === 404)) {
        cloudOk = true;
      }
    } catch {
      cloudOk = false;
    }
    if (!cloudOk && !body?.force_offline) {
      return jsonErr(
        409,
        'UNLINK_REQUIRES_ONLINE',
        'Could not notify Rasava Meridian. Reconnect to unlink cleanly, or confirm force offline unlink (you will need to Revoke/Transfer in Terminal Fleet).',
      );
    }
  }
  try {
    state.db.wipePairing();
  } catch (err) {
    return dbErr('wipe_pairing', err);
  }
  await state.stopLanHub();
  state.realtimeConnected = false;
  state.db.addSyncLog('UNLINK', 'SUCCESS', 'Device unlinked locally', now);
  state.emitLocal('UNLINKED');
  return { status: 200, body: state.buildStatusPayload() };
}

function normalizeHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v !== undefined && v !== null) out[String(k).toLowerCase()] = Array.isArray(v) ? v[0] : String(v);
  }
  return out;
}

function matchRoute(method, pathname, patterns) {
  for (const [m, regex, handler] of patterns) {
    if (m !== method) continue;
    const match = regex.exec(pathname);
    if (match) return { handler, params: match.slice(1).map((s) => decodeURIComponent(s)) };
  }
  return null;
}

const SHARED_ROUTES = [
  ['GET', /^\/local\/status$/, (s) => ({ status: 200, body: s.buildStatusPayload() })],
  ['GET', /^\/local\/config$/, (s) => ({ status: 200, body: s.db.loadConfigPayload() })],
  ['GET', /^\/local\/menu$/, (s) => catalogSvc.localMenu(s)],
  ['POST', /^\/local\/menu\/([^/]+)\/availability$/, (s, h, b, _q, [id]) => catalogSvc.localSetItemAvailability(s, h, id, b)],
  ['POST', /^\/local\/catalog\/availability$/, (s, h, b) => catalogSvc.localSetCatalogAvailability(s, h, b)],
  ['GET', /^\/local\/floorplan$/, (s) => catalogSvc.localFloorplan(s)],
  ['POST', /^\/local\/tables\/([^/]+)\/seat$/, (s, h, b, _q, [id]) => posSvc.localSeatTable(s, h, id, b)],
  ['POST', /^\/local\/tables\/([^/]+)\/release$/, (s, h, _b, _q, [id]) => posSvc.localReleaseTable(s, h, id)],
  ['POST', /^\/local\/tables\/([^/]+)\/move-session$/, (s, h, b, _q, [id]) => posSvc.localMoveTableSession(s, h, id, b)],
  ['GET', /^\/local\/pos\/state$/, (s, h) => posSvc.localPosState(s, h)],
  ['POST', /^\/local\/orders$/, (s, h, b) => posSvc.localCreateOrder(s, h, b)],
  ['GET', /^\/local\/orders\/([^/]+)$/, (s, h, _b, _q, [id]) => posSvc.localGetOrder(s, h, id)],
  ['POST', /^\/local\/orders\/([^/]+)\/items$/, (s, h, b, _q, [id]) => posSvc.localAddOrderItem(s, h, id, b)],
  ['PATCH', /^\/local\/orders\/([^/]+)\/items\/([^/]+)$/, (s, h, b, _q, [oid, iid]) => posSvc.localUpdateStagedItem(s, h, oid, iid, b)],
  ['POST', /^\/local\/orders\/([^/]+)\/items\/([^/]+)\/void$/, (s, h, b, _q, [oid, iid]) => posSvc.localVoidItem(s, h, oid, iid, b)],
  ['POST', /^\/local\/orders\/([^/]+)\/items\/([^/]+)\/comp$/, (s, h, b, _q, [oid, iid]) => posSvc.localCompItem(s, h, oid, iid, b)],
  ['POST', /^\/local\/orders\/([^/]+)\/fire-kot$/, (s, h, _b, _q, [id]) => posSvc.localFireKot(s, h, id)],
  ['POST', /^\/local\/orders\/([^/]+)\/discount$/, (s, h, b, _q, [id]) => posSvc.localDiscount(s, h, id, b)],
  ['PATCH', /^\/local\/orders\/([^/]+)\/guest$/, (s, h, b, _q, [id]) => posSvc.localGuest(s, h, id, b)],
  ['POST', /^\/local\/orders\/([^/]+)\/hold$/, (s, h, b, _q, [id]) => posSvc.localHold(s, h, id, b)],
  ['POST', /^\/local\/orders\/([^/]+)\/move-table$/, (s, h, b, _q, [id]) => posSvc.localMoveTable(s, h, id, b)],
  ['POST', /^\/local\/orders\/([^/]+)\/merge$/, (s, h, b, _q, [id]) => posSvc.localMergeOrder(s, h, id, b)],
  ['POST', /^\/local\/orders\/([^/]+)\/transfer-items$/, (s, h, b, _q, [id]) => posSvc.localTransferOrderItems(s, h, id, b)],
  ['POST', /^\/local\/orders\/([^/]+)\/split$/, (s, h, b, _q, [id]) => posSvc.localSplitOrderItems(s, h, id, b)],
  ['POST', /^\/local\/orders\/([^/]+)\/reopen$/, (s, h, b, _q, [id]) => posSvc.localReopenOrder(s, h, id, b)],
  ['POST', /^\/local\/orders\/([^/]+)\/estimate$/, (s, h, _b, _q, [id]) => posSvc.localPreviewEstimate(s, h, id)],
  ['POST', /^\/local\/orders\/([^/]+)\/estimate\/print$/, (s, h, _b, _q, [id]) => posSvc.localPrintEstimate(s, h, id)],
  ['POST', /^\/local\/orders\/([^/]+)\/charges$/, (s, h, b, _q, [id]) => posSvc.localUpdateCheckCharges(s, h, id, b)],
  ['POST', /^\/local\/orders\/([^/]+)\/bill$/, (s, h, _b, _q, [id]) => posSvc.localGenerateBill(s, h, id)],
  ['POST', /^\/local\/orders\/([^/]+)\/bill-and-settle$/, (s, h, b, _q, [id]) => posSvc.localBillAndSettleOrder(s, h, id, b)],
  ['GET', /^\/local\/kitchen_order_tickets$/, (s, h, _b, q) => posSvc.localListKots(s, h, q)],
  ['POST', /^\/local\/kitchen_order_tickets\/([^/]+)\/status$/, (s, h, b, _q, [id]) => posSvc.localUpdateKotStatus(s, h, id, b)],
  ['POST', /^\/local\/kitchen_order_tickets\/([^/]+)\/reprint$/, (s, h, _b, _q, [id]) => posSvc.localReprintKot(s, h, id)],
  ['GET', /^\/local\/invoices$/, (s, h) => posSvc.localListInvoices(s, h)],
  ['POST', /^\/local\/invoices\/([^/]+)\/settle$/, (s, h, b, _q, [id]) => posSvc.localSettleInvoice(s, h, id, b)],
  ['POST', /^\/local\/invoices\/([^/]+)\/change-tender$/, (s, h, b, _q, [id]) => posSvc.localChangeInvoiceTender(s, h, id, b)],
  ['POST', /^\/local\/invoices\/([^/]+)\/reprint$/, (s, h, b, _q, [id]) => posSvc.localReprintInvoice(s, h, id, b)],
  ['POST', /^\/local\/invoices\/([^/]+)\/print$/, (s, h, b, _q, [id]) => posSvc.localPrintInvoiceThermal(s, h, id, b)],
  ['POST', /^\/local\/invoices\/([^/]+)\/refund$/, (s, h, b, _q, [id]) => posSvc.localRefundInvoice(s, h, id, b)],
  ['POST', /^\/local\/invoices\/([^/]+)\/cancel$/, (s, h, b, _q, [id]) => posSvc.localCancelInvoice(s, h, id, b)],
  ['GET', /^\/local\/customers$/, (s, h) => posSvc.localListCustomers(s, h)],
  ['POST', /^\/local\/customers$/, (s, h, b) => posSvc.localUpsertCustomer(s, h, b)],
  ['GET', /^\/local\/customers\/([^/]+)\/ledger$/, (s, h, _b, _q, [id]) => posSvc.localCustomerLedger(s, h, id)],
  ['POST', /^\/local\/customers\/([^/]+)\/payments$/, (s, h, b, _q, [id]) => posSvc.localCustomerPayment(s, h, id, b)],
  ['GET', /^\/local\/reservations$/, (s, h) => posSvc.localListReservations(s, h)],
  ['POST', /^\/local\/reservations$/, (s, h, b) => posSvc.localUpsertReservation(s, h, b)],
  ['POST', /^\/local\/reservations\/([^/]+)\/status$/, (s, h, b, _q, [id]) => posSvc.localReservationStatus(s, h, id, b)],
  ['GET', /^\/local\/waitlist$/, (s, h) => posSvc.localListWaitlist(s, h)],
  ['POST', /^\/local\/waitlist$/, (s, h, b) => posSvc.localUpsertWaitlist(s, h, b)],
  ['POST', /^\/local\/waitlist\/([^/]+)\/status$/, (s, h, b, _q, [id]) => posSvc.localWaitlistStatus(s, h, id, b)],
  ['GET', /^\/local\/outbox$/, (s, h) => posSvc.localOutbox(s, h)],
  ['POST', /^\/local\/outbox\/flush$/, (s, h) => posSvc.localOutboxFlush(s, h)],
  ['GET', /^\/local\/shifts\/current$/, (s, h) => opsSvc.localCurrentShift(s, h)],
  ['POST', /^\/local\/shifts\/open$/, (s, h, b) => opsSvc.localOpenShift(s, h, b)],
  ['POST', /^\/local\/shifts\/cash-event$/, (s, h, b) => opsSvc.localCashEvent(s, h, b)],
  ['POST', /^\/local\/shifts\/close$/, (s, h, b) => opsSvc.localCloseShift(s, h, b)],
  ['GET', /^\/local\/day-end$/, (s, h) => opsSvc.localListDayEnd(s, h)],
  ['POST', /^\/local\/day-end$/, (s, h, b) => opsSvc.localCreateDayEnd(s, h, b)],
  ['GET', /^\/local\/printers$/, (s, h) => opsSvc.localListPrinters(s, h)],
  ['POST', /^\/local\/printers$/, (s, h, b) => opsSvc.localUpsertPrinter(s, h, b)],
  ['POST', /^\/local\/printers\/([^/]+)\/test$/, (s, h, _b, _q, [id]) => opsSvc.localTestPrinter(s, h, id)],
  ['DELETE', /^\/local\/printers\/([^/]+)$/, (s, h, _b, _q, [id]) => opsSvc.localDeletePrinter(s, h, id)],
  ['GET', /^\/local\/print-jobs$/, (s, h) => opsSvc.localListPrintJobs(s, h)],
  ['POST', /^\/local\/print-jobs$/, (s, h, b) => opsSvc.localEnqueuePrintJob(s, h, b)],
  ['POST', /^\/local\/print-jobs\/retry$/, (s, h) => opsSvc.localRetryPrintJobs(s, h)],
  ['POST', /^\/local\/print-jobs\/dismiss$/, (s, h) => opsSvc.localDismissPrintJobs(s, h)],
  ['GET', /^\/local\/inventory\/materials$/, (s, h) => opsSvc.localInventoryMaterials(s, h)],
  ['GET', /^\/local\/inventory\/low-stock$/, (s, h) => opsSvc.localInventoryLowStock(s, h)],
  ['POST', /^\/local\/inventory\/wastage$/, (s, h, b) => opsSvc.localLogWastage(s, h, b)],
  ['POST', /^\/local\/staff\/login$/, (s, _h, b) => staffSvc.localStaffLogin(s, b)],
  ['POST', /^\/local\/staff\/switch$/, (s, h, b) => staffSvc.localStaffSwitch(s, h, b)],
  ['POST', /^\/local\/staff\/restore$/, (s, _h, b) => staffSvc.localStaffRestore(s, b)],
  ['POST', /^\/local\/staff\/logout$/, (s, _h, b) => staffSvc.localStaffLogout(s, b)],
  ['GET', /^\/local\/staff\/active-ids$/, (s) => staffSvc.localStaffActiveIds(s)],
  ['POST', /^\/local\/sync$/, (s, _h, b) => localSync(s, b)],
  ['GET', /^\/local\/sync-logs$/, (s) => ({ status: 200, body: { logs: s.db.listSyncLogs(50) } })],
];

const MASTER_ONLY_PATTERNS = [
  ['GET', /^\/local\/health$/, (s) => ({
    status: 200,
    body: {
      status: 'ok',
      service: 'rasava-electron-pos',
      app_version: s.appVersion,
      protocol_version: PROTOCOL_VERSION,
      min_protocol_version: PROTOCOL_VERSION,
      schema_version: s.db.schemaVersion(),
    },
  })],
  ['GET', /^\/local\/printers\/windows$/, () => opsSvc.localListWindowsPrinters()],
  ['GET', /^\/local\/lan\/status$/, (s) => opsSvc.localLanStatus(s)],
  ['GET', /^\/local\/lan\/discover$/, (s) => opsSvc.localLanDiscover(s)],
  ['POST', /^\/local\/lan\/requests\/([^/]+)\/approve$/, (s, h, b, _q, [id]) => opsSvc.localLanApproveRequest(s, h, id, b)],
  ['POST', /^\/local\/lan\/requests\/([^/]+)\/reject$/, (s, h, _b, _q, [id]) => opsSvc.localLanRejectRequest(s, h, id)],
  ['POST', /^\/local\/lan\/clients\/([^/]+)\/revoke$/, (s, h, _b, _q, [id]) => opsSvc.localLanRevokeClient(s, h, id)],
  ['POST', /^\/local\/pairing\/start$/, (s, _h, b) => localPairingStart(s, b)],
  ['POST', /^\/local\/pairing\/poll$/, (s) => localPairingPoll(s)],
  ['POST', /^\/local\/pairing\/cancel$/, (s) => localPairingCancel(s)],
  ['POST', /^\/local\/backup$/, (s) => localBackup(s)],
  ['GET', /^\/local\/diagnostics$/, (s) => localDiagnostics(s)],
  ['POST', /^\/local\/unlink$/, (s, _h, b) => localUnlink(s, b)],
];

async function dispatchSharedRoute(state, method, route, headers, body) {
  const url = new URL(route, 'http://127.0.0.1');
  const query = Object.fromEntries(url.searchParams.entries());
  const normHeaders = normalizeHeaders(headers);
  const matched = matchRoute(String(method || 'GET').toUpperCase(), url.pathname, SHARED_ROUTES);
  if (!matched) return jsonErr(404, 'NOT_FOUND', `Route not found: ${method} ${url.pathname}`);
  return matched.handler(state, normHeaders, body, query, matched.params);
}

async function dispatchLocalRoute(state, method, route, headers, body) {
  const url = new URL(route, 'http://127.0.0.1');
  const query = Object.fromEntries(url.searchParams.entries());
  const normHeaders = normalizeHeaders(headers);
  const m = String(method || 'GET').toUpperCase();
  const matched = matchRoute(m, url.pathname, MASTER_ONLY_PATTERNS) || matchRoute(m, url.pathname, SHARED_ROUTES);
  if (!matched) return jsonErr(404, 'NOT_FOUND', `Route not found: ${m} ${url.pathname}`);
  return matched.handler(state, normHeaders, body, query, matched.params);
}

module.exports = {
  dispatchSharedRoute,
  dispatchLocalRoute,
};
