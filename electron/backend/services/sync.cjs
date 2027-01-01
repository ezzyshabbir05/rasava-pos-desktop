'use strict';

const { apiBaseUrl, defaultTrustedKeys, signDevicePop, verifyLicenseLease } = require('../lease.cjs');
const { PROTOCOL_VERSION, PROTOCOL_HEADER, APP_VERSION_HEADER, CLIENT_KIND_HEADER, REQUEST_ID_HEADER } = require('../protocol.cjs');
const { jsonErr, badCloudResponse, licenseVerifyErr, dbErr } = require('../error.cjs');
const { newUuid, unixNow, parseRfc3339Unix } = require('../utils.cjs');

const HEARTBEAT_INTERVAL_LIVE_SECS = 15 * 60;
const HEARTBEAT_INTERVAL_FALLBACK_SECS = 5 * 60;
const DAILY_BACKUP_INTERVAL_SECS = 24 * 3600;
const BACKUP_KEEP_COUNT = 7;

function jitterMs(baseSecs) {
  const spread = Math.max(1, Math.floor(baseSecs / 5));
  return (baseSecs + Math.floor(Math.random() * spread)) * 1000;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (t.unref) t.unref();
    if (signal) {
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        resolve();
      }, { once: true });
    }
  });
}

function markUpgradeRequired(state, errBody) {
  const obj = state.appUpdate && typeof state.appUpdate === 'object' ? { ...state.appUpdate } : {};
  obj.status = 'REQUIRED';
  if (errBody) {
    try {
      const parsed = typeof errBody === 'string' ? JSON.parse(errBody) : errBody;
      const details = parsed?.error?.details;
      if (details && typeof details === 'object') Object.assign(obj, details);
    } catch {
      // ignore
    }
  }
  state.appUpdate = obj;
  state.emitLocal('UPDATE_REQUIRED');
}

function buildSignedStationHeaders(ident, now, appVersion, extra = {}) {
  const popSig = signDevicePop(ident.device_privkey_b64, ident.device_id, now);
  if (!popSig) return null;
  return {
    Authorization: `Bearer ${ident.device_token}`,
    'x-station-timestamp': String(now),
    'x-station-signature': popSig,
    [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
    [APP_VERSION_HEADER]: String(appVersion || '0.1.0'),
    [CLIENT_KIND_HEADER]: 'master',
    [REQUEST_ID_HEADER]: newUuid(),
    ...extra,
  };
}

async function signedStationFetch(method, routePath, ident, now, appVersion, body = undefined, timeoutMs = 12000) {
  const headers = buildSignedStationHeaders(
    ident,
    now,
    appVersion,
    body !== undefined ? { 'Content-Type': 'application/json' } : {},
  );
  if (!headers) return null;
  return fetch(`${apiBaseUrl()}${routePath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function refreshClockSkew(state) {
  try {
    const res = await fetch(`${apiBaseUrl()}/api/v1/time`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return;
    const t = await res.json();
    if (typeof t?.server_unix === 'number') {
      state.clockSkewSecs = Math.abs(t.server_unix - unixNow());
      state.emitLocal('CLOCK_SKEW');
    }
  } catch {
    // ignore
  }
}

async function flushPendingAvailability(state) {
  const pending = state.db.listPendingAvailability();
  if (!pending.length) return;
  const ident = state.db.loadIdentity();
  if (!ident || ident.device_status !== 'ACTIVE') return;

  for (const item of pending) {
    const now = unixNow();
    try {
      const res = await signedStationFetch(
        'POST',
        '/api/v1/master-station/menu/availability',
        ident,
        now,
        state.appVersion,
        {
          target_type: item.target_type,
          target_id: item.target_id,
          item_id: item.target_type === 'ITEM' ? item.target_id : null,
          is_available: item.is_available,
          auto_turn_on_at: item.auto_turn_on_at,
        },
      );
      if (!res) return;
      if (res.ok) {
        state.db.clearPendingAvailability(item.target_type, item.target_id);
      } else if (res.status === 404) {
        const text = await res.text().catch(() => '');
        if (text.includes('NOT_FOUND')) {
          state.db.clearPendingAvailability(item.target_type, item.target_id);
        } else {
          state.db.recordPendingAvailabilityError(item.target_type, item.target_id, 'HTTP 404');
        }
      } else if (res.status === 426) {
        const text = await res.text().catch(() => '');
        markUpgradeRequired(state, text);
        break;
      } else {
        state.db.recordPendingAvailabilityError(item.target_type, item.target_id, `HTTP ${res.status}`);
      }
    } catch (err) {
      console.warn('pending availability flush paused:', err.message);
      break;
    }
  }
}

async function processPushResults(state, results, now) {
  let progressed = false;
  let sawDeferred = false;
  for (const r of results || []) {
    const eid = r?.event_id;
    if (!eid) continue;
    const st = String(r?.status || '');
    if (st === 'ACK' || st === 'DUPLICATE') {
      state.db.markOutboxSynced(eid, now);
      progressed = true;
    } else if (st === 'QUARANTINED') {
      state.db.markOutboxQuarantined(eid, r?.error || 'Rejected by server');
      progressed = true;
    } else {
      state.db.markOutboxDeferred(eid, r?.error || 'Deferred by server');
      sawDeferred = true;
    }
  }
  return { progressed, sawDeferred };
}

async function flushSyncOutbox(state) {
  const ident = state.db.loadIdentity();
  if (!ident || ident.device_status !== 'ACTIVE') return 'IDLE';
  let anyProgressed = false;

  for (let round = 0; round < 5; round += 1) {
    const batch = state.db.pendingOutboxBatch(50);
    if (!batch.length) return anyProgressed ? 'SYNCED' : 'IDLE';
    const now = unixNow();
    let res;
    try {
      res = await signedStationFetch(
        'POST',
        '/api/v1/master-station/sync/push',
        ident,
        now,
        state.appVersion,
        { protocol_version: PROTOCOL_VERSION, app_version: state.appVersion, events: batch },
      );
    } catch (err) {
      console.warn('sync outbox push paused (offline):', err.message);
      return 'RETRYABLE_ERROR';
    }
    if (!res) return 'RETRYABLE_ERROR';
    if (res.status === 426) {
      markUpgradeRequired(state, await res.text().catch(() => ''));
      return 'UPGRADE_REQUIRED';
    }
    if (res.status === 400 || res.status === 422) {
      const errText = await res.text().catch(() => '');
      if (batch.length === 1) {
        state.db.markOutboxQuarantined(batch[0].event_id, `HTTP ${res.status}: ${errText}`);
        anyProgressed = true;
        state.emitLocal('OUTBOX_UPDATED');
        continue;
      }
      for (const single of batch) {
        try {
          const sr = await signedStationFetch(
            'POST',
            '/api/v1/master-station/sync/push',
            ident,
            unixNow(),
            state.appVersion,
            { protocol_version: PROTOCOL_VERSION, app_version: state.appVersion, events: [single] },
          );
          if (!sr) return 'RETRYABLE_ERROR';
          if (sr.status === 426) {
            markUpgradeRequired(state, await sr.text().catch(() => ''));
            return 'UPGRADE_REQUIRED';
          }
          if (sr.status === 400 || sr.status === 422) {
            const t = await sr.text().catch(() => '');
            state.db.markOutboxQuarantined(single.event_id, `HTTP ${sr.status}: ${t}`);
            anyProgressed = true;
          } else if (sr.ok) {
            const sb = await sr.json().catch(() => null);
            const out = await processPushResults(state, sb?.results, now);
            if (out.progressed) anyProgressed = true;
          }
        } catch {
          return 'RETRYABLE_ERROR';
        }
      }
      state.emitLocal('OUTBOX_UPDATED');
      return 'RETRYABLE_ERROR';
    }
    if (!res.ok) {
      console.warn(`sync outbox push returned HTTP ${res.status}`);
      return 'RETRYABLE_ERROR';
    }
    const body = await res.json().catch(() => null);
    if (!body || !Array.isArray(body.results)) return 'RETRYABLE_ERROR';
    const { progressed, sawDeferred } = await processPushResults(state, body.results, now);
    if (progressed) {
      anyProgressed = true;
      state.emitLocal('OUTBOX_UPDATED');
    }
    if ((sawDeferred && !progressed) || (!progressed && !sawDeferred)) return 'RETRYABLE_ERROR';
  }
  return anyProgressed ? 'SYNCED' : 'IDLE';
}

async function performDeltaPull(state, forceFull = false) {
  if (state._deltaPullPromise) return state._deltaPullPromise;
  const run = async () => {
    const now = unixNow();
    const ident = state.db.loadIdentity();
    if (!ident || ident.device_status !== 'ACTIVE') return { ok: true, updated: false };

    const cur = state.db.loadCursors();
    const localInv = state.db.getInventoryCursor();
    const autoResync = state.db.isPendingFullResync();
    const effectiveFull = forceFull || autoResync;
    const sSince = effectiveFull ? 0 : cur.settings_version;
    const stSince = effectiveFull ? 0 : cur.staff_version;
    const cSince = effectiveFull ? 0 : cur.catalog_version;
    const tSince = effectiveFull ? 0 : cur.tables_version;
    const iSince = effectiveFull ? 0 : localInv;

    const reqPath = `/api/v1/master-station/sync/pull?settings_since=${sSince}&staff_since=${stSince}&catalog_since=${cSince}&tables_since=${tSince}&inventory_since=${iSince}`;
    let res;
    try {
      res = await signedStationFetch('GET', reqPath, ident, now, state.appVersion);
    } catch (err) {
      const msg = `Cloud sync pull failed: ${err.message}`;
      state.db.addSyncLog('CONFIG_SYNC', 'ERROR', msg, now);
      return { error: jsonErr(502, 'DELTA_PULL_FAILED', msg) };
    }
    if (!res) return { ok: true, updated: false };
    if (res.status === 426) {
      markUpgradeRequired(state, await res.text().catch(() => ''));
      return { error: jsonErr(426, 'PROTOCOL_UPGRADE_REQUIRED', 'App update required before syncing') };
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let detail = '';
      try {
        const parsed = JSON.parse(text);
        if (parsed?.error?.message) detail = `: ${parsed.error.message}`;
      } catch {
        // ignore
      }
      const msg = `Cloud sync pull returned HTTP ${res.status}${detail}`;
      state.db.addSyncLog('CONFIG_SYNC', 'ERROR', msg, now);
      return { error: jsonErr(502, 'DELTA_PULL_FAILED', msg) };
    }
    let payload;
    try {
      payload = await res.json();
    } catch (err) {
      const msg = `Invalid sync pull JSON: ${err.message}`;
      state.db.addSyncLog('CONFIG_SYNC', 'ERROR', msg, now);
      return { error: jsonErr(502, 'DELTA_PULL_FAILED', msg) };
    }

    let nextS = cur.settings_version;
    let nextSt = cur.staff_version;
    let nextC = cur.catalog_version;
    let nextT = cur.tables_version;
    let updated = false;
    const cursors = payload?.cursors || {};

    if (payload?.settings_bundle) {
      try {
        state.db.saveSettingsBundle(payload.settings_bundle, now);
        if (typeof cursors.settings_version === 'number') nextS = cursors.settings_version;
        updated = true;
      } catch (err) {
        state.db.addSyncLog('CONFIG_SYNC', 'ERROR', `Settings save failed: ${err.message}`, now);
      }
    }
    let staffErr = null;
    if (payload?.staff_bundle) {
      try {
        state.db.saveStaffBundle(payload.staff_bundle);
        if (typeof cursors.staff_version === 'number') nextSt = cursors.staff_version;
        updated = true;
      } catch (err) {
        staffErr = `Staff save failed: ${err.message}`;
        state.db.addSyncLog('CONFIG_SYNC', 'ERROR', staffErr, now);
      }
    }
    if (payload?.catalog_bundle) {
      try {
        state.db.saveCatalogBundle(payload.catalog_bundle);
        if (typeof cursors.catalog_version === 'number') nextC = cursors.catalog_version;
        updated = true;
      } catch (err) {
        state.db.addSyncLog('CATALOG_SYNC', 'ERROR', `Catalog save failed: ${err.message}`, now);
      }
    }
    if (payload?.tables_bundle) {
      try {
        state.db.saveTablesBundle(payload.tables_bundle);
        if (typeof cursors.tables_version === 'number') nextT = cursors.tables_version;
        updated = true;
      } catch (err) {
        state.db.addSyncLog('TABLES_SYNC', 'ERROR', `Floorplan save failed: ${err.message}`, now);
      }
    }
    if (payload?.inventory_bundle) {
      try {
        state.db.saveInventoryBundle(payload.inventory_bundle);
        if (typeof cursors.inventory_version === 'number') state.db.saveInventoryCursor(cursors.inventory_version);
        updated = true;
      } catch (err) {
        state.db.addSyncLog('INVENTORY_SYNC', 'ERROR', `Inventory save failed: ${err.message}`, now);
      }
    }

    if (nextS !== cur.settings_version || nextSt !== cur.staff_version || nextC !== cur.catalog_version || nextT !== cur.tables_version) {
      state.db.saveCursors(nextS, nextSt, nextC, nextT);
    }
    if (updated) {
      if (autoResync && !staffErr) state.db.clearPendingFullResync();
      state.db.addSyncLog(
        'CONFIG_SYNC',
        'SUCCESS',
        effectiveFull ? 'Full config & staff resync completed' : 'Synced outlet settings & staff profiles',
        now,
      );
      state.emitLocal('CONFIG_UPDATED');
    }
    if (staffErr) return { error: jsonErr(500, 'STAFF_SYNC_FAILED', staffErr) };
    return { ok: true, updated };
  };

  state._deltaPullPromise = run().finally(() => {
    state._deltaPullPromise = null;
  });
  return state._deltaPullPromise;
}

async function performHeartbeat(state) {
  if (state._heartbeatPromise) return state._heartbeatPromise;
  const run = async () => {
    const now = unixNow();
    const ident = state.db.loadIdentity();
    if (!ident) return { error: jsonErr(400, 'NOT_PAIRED', 'Device is not paired') };

    const lanClientsSummary = state.db.listLanClients().slice(0, 50).map((c) => ({
      id: c.id,
      device_name: c.device_name,
      status: c.status,
      app_version: c.app_version,
      protocol_version: c.protocol_version,
      last_compat_status: c.last_compat_status,
      last_seen_at: c.last_seen_at,
    }));

    let res;
    try {
      res = await signedStationFetch(
        'POST',
        '/api/v1/master-station/heartbeat',
        ident,
        now,
        state.appVersion,
        { app_version: state.appVersion, lan_clients: lanClientsSummary },
      );
    } catch (err) {
      console.warn('cloud heartbeat failed:', err.message);
      state.cloudReachable = false;
      state.lastSyncError = 'Cloud unreachable';
      state.db.addSyncLog('HEARTBEAT', 'OFFLINE', 'Cloud unreachable — using verified local lease', now);
      state.emitLocal('SYNC_STATE_CHANGED');
      return { online: false, message: 'Offline — using verified local license lease' };
    }
    if (!res) return { error: jsonErr(500, 'KEY_ERROR', 'Local device signing key is invalid') };

    if (!res.ok) {
      const status = res.status;
      const text = await res.text().catch(() => '');
      let code = 'SYNC_FAILED';
      let msg = `Cloud heartbeat returned ${status}`;
      try {
        const parsed = JSON.parse(text);
        if (parsed?.error?.code) code = parsed.error.code;
        if (parsed?.error?.message) msg = parsed.error.message;
      } catch {
        // ignore
      }
      state.cloudReachable = true;
      state.lastSyncError = msg;
      if (code === 'PROTOCOL_UPGRADE_REQUIRED' || status === 426) {
        markUpgradeRequired(state, text);
        return { error: jsonErr(426, 'PROTOCOL_UPGRADE_REQUIRED', msg) };
      }
      if (code === 'STATION_POP_EXPIRED') {
        await refreshClockSkew(state);
        state.db.addSyncLog('HEARTBEAT', 'ERROR', msg, now);
        state.emitLocal('SYNC_STATE_CHANGED');
        return { error: jsonErr(502, code, msg) };
      }
      if (code === 'STATION_REVOKED') {
        state.db.setDeviceStatus('REVOKED');
        state.db.addSyncLog('HEARTBEAT', 'REVOKED', msg, now);
        state.realtimeConnected = false;
        await state.stopLanHub();
        state.emitLocal('STATION_REVOKED');
        return { online: true, message: msg };
      }
      if (code === 'INVALID_STATION_TOKEN' || code === 'MISSING_STATION_TOKEN') {
        state.db.addSyncLog('HEARTBEAT', 'AUTH_ERROR', msg, now);
        state.emitLocal('SYNC_STATE_CHANGED');
        return { error: jsonErr(401, code, msg) };
      }
      state.db.addSyncLog('HEARTBEAT', 'ERROR', msg, now);
      state.emitLocal('SYNC_STATE_CHANGED');
      return { error: jsonErr(502, code, msg) };
    }

    let hb;
    try {
      hb = await res.json();
    } catch (err) {
      return { error: badCloudResponse('heartbeat', err) };
    }
    if (hb?.new_station_token) {
      try {
        state.db.updateDeviceToken(hb.new_station_token);
      } catch (err) {
        console.error('failed to persist rotated station token:', err.message);
      }
    }
    const keys = defaultTrustedKeys();
    let claims;
    try {
      claims = verifyLicenseLease(hb.license_lease_jwt, keys).claims;
    } catch (err) {
      return { error: licenseVerifyErr(err) };
    }
    if (
      String(claims.station_id) !== ident.device_id ||
      String(claims.outlet_id) !== ident.outlet_id ||
      String(claims.tenant_id) !== ident.tenant_id
    ) {
      state.db.addSyncLog('HEARTBEAT', 'ERROR', 'Received lease with mismatched station identity claims', now);
      return { error: jsonErr(502, 'LEASE_IDENTITY_MISMATCH', 'Signed lease claims did not match this Host Terminal.') };
    }
    const prevLic = state.db.loadLicense();
    if (prevLic && claims.license_version < prevLic.license_version) {
      state.db.addSyncLog('HEARTBEAT', 'ERROR', 'Rejected older replayed license lease version', now);
      return { error: jsonErr(502, 'LEASE_DOWNGRADE_REJECTED', 'Rejected outdated license lease (possible replay).') };
    }

    const serverTs = parseRfc3339Unix(hb.server_time_utc) ?? now;
    state.clockSkewSecs = Math.abs(serverTs - now);
    state.cloudReachable = true;
    state.lastSyncError = null;
    if (hb.app_update) state.appUpdate = hb.app_update;

    const outlet = {
      outlet_id: hb.outlet.outlet_id, tenant_id: hb.outlet.tenant_id, outlet_code: hb.outlet.outlet_code,
      trade_name: hb.outlet.trade_name, legal_name: hb.outlet.legal_name, gstin: hb.outlet.gstin,
      gst_state_code: hb.outlet.gst_state_code, fssai_number: hb.outlet.fssai_number,
      address_line1: hb.outlet.address_line1, city: hb.outlet.city, state_name: hb.outlet.state_name,
      pincode: hb.outlet.pincode, phone: hb.outlet.phone, day_cutoff_hour: hb.outlet.day_cutoff_hour ?? 4,
      synced_at: serverTs,
    };
    const lic = {
      license_lease_jwt: hb.license_lease_jwt,
      plan_code: claims.plan_code ?? null,
      plan_name: claims.plan_name ?? null,
      status: String(claims.status || 'ACTIVE').toUpperCase(),
      valid_until_utc: claims.valid_until_utc,
      grace_until_utc: claims.grace_until_utc,
      license_version: claims.license_version,
      last_cloud_sync_utc: serverTs,
      last_seen_wall_utc: serverTs,
    };
    try {
      state.db.updateSyncSnapshot(hb.station_status, outlet, lic);
    } catch (err) {
      return { error: dbErr('update_sync_snapshot', err) };
    }
    state.db.addSyncLog('HEARTBEAT', 'SUCCESS', `Synced license v${lic.license_version} (${hb.station_status})`, serverTs);

    const local = state.db.loadCursors();
    const localInv = state.db.getInventoryCursor();
    const sc = hb.sync_cursors;
    const cursorsToPull = Boolean(
      sc &&
        ((sc.settings_version || 0) > local.settings_version ||
          (sc.staff_version || 0) > local.staff_version ||
          (sc.catalog_version || 0) > local.catalog_version ||
          (sc.tables_version || 0) > local.tables_version ||
          (sc.inventory_version || 0) > localInv),
    );
    return { online: true, cursorsToPull };
  };

  let res;
  state._heartbeatPromise = run().finally(() => {
    state._heartbeatPromise = null;
  });
  res = await state._heartbeatPromise;
  if (res.error || !res.online) return res;

  await flushPendingAvailability(state);
  await flushSyncOutbox(state);
  if (res.cursorsToPull) await performDeltaPull(state, false);
  state.emitLocal('SYNCED');
  return { online: true, message: 'Synced with Rasava Meridian' };
}

function startRealtimeSseDaemon(state, abortSignal) {
  (async () => {
    let backoffSecs = 2;
    while (!abortSignal.aborted) {
      const ident = state.db.loadIdentity();
      if (!ident) {
        state.realtimeConnected = false;
        await sleep(2000, abortSignal);
        continue;
      }
      if (ident.device_status !== 'ACTIVE') {
        state.realtimeConnected = false;
        await sleep(5000, abortSignal);
        continue;
      }
      const headers = buildSignedStationHeaders(ident, unixNow(), state.appVersion, {
        Accept: 'text/event-stream',
        'Accept-Encoding': 'identity',
        'Cache-Control': 'no-cache',
      });
      if (!headers) {
        await sleep(10000, abortSignal);
        continue;
      }

      const streamAbort = new AbortController();
      const onParentAbort = () => streamAbort.abort();
      abortSignal.addEventListener('abort', onParentAbort, { once: true });
      let readTimer = null;
      const resetWatchdog = () => {
        if (readTimer) clearTimeout(readTimer);
        readTimer = setTimeout(() => streamAbort.abort(), 90000);
        if (readTimer.unref) readTimer.unref();
      };

      try {
        resetWatchdog();
        const res = await fetch(`${apiBaseUrl()}/api/v1/master-station/events`, {
          headers,
          signal: streamAbort.signal,
        });
        if (res.status === 426) {
          markUpgradeRequired(state, await res.text().catch(() => ''));
          state.realtimeConnected = false;
          await sleep(jitterMs(120), abortSignal);
          continue;
        }
        if (res.status === 401 || res.status === 403) {
          state.realtimeConnected = false;
          await performHeartbeat(state);
          await sleep(jitterMs(5), abortSignal);
          continue;
        }
        if (!res.ok || !res.body) {
          state.realtimeConnected = false;
          await sleep(jitterMs(backoffSecs), abortSignal);
          backoffSecs = Math.min(30, backoffSecs * 2);
          continue;
        }

        backoffSecs = 2;
        state.realtimeConnected = true;
        state.cloudReachable = true;
        state.lastSyncError = null;
        state.emitLocal('REALTIME_CONNECTED');

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        while (!abortSignal.aborted && !streamAbort.signal.aborted) {
          resetWatchdog();
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).replace(/\r$/, '');
            buf = buf.slice(idx + 1);
            if (!line.startsWith('data:')) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            let evType = null;
            try { evType = JSON.parse(raw)?.type || null; } catch { evType = null; }
            if (evType === 'CONNECTED') continue;
            if (['SETTINGS_UPDATED', 'STAFF_UPDATED', 'CATALOG_UPDATED', 'TABLES_UPDATED', 'INVENTORY_UPDATED'].includes(evType)) {
              await performDeltaPull(state, false);
            } else if (evType === 'RESYNC' || evType === 'LICENSE_UPDATED') {
              await performHeartbeat(state);
              await performDeltaPull(state, false);
            } else if (evType === 'STATION_REVOKED') {
              await performHeartbeat(state);
            }
          }
        }
      } catch {
        // reconnect with backoff
      } finally {
        if (readTimer) clearTimeout(readTimer);
        abortSignal.removeEventListener('abort', onParentAbort);
      }

      if (abortSignal.aborted) break;
      state.realtimeConnected = false;
      state.emitLocal('REALTIME_DISCONNECTED');
      await sleep(jitterMs(backoffSecs), abortSignal);
      backoffSecs = Math.min(30, backoffSecs * 2);
    }
  })();
}

function startBackgroundDaemon(state, abortSignal) {
  (async () => {
    await sleep(3000, abortSignal);
    let backoffSecs = 10;
    while (!abortSignal.aborted) {
      try {
        const ident = state.db.loadIdentity();
        const shouldSync = Boolean(ident && ident.device_status === 'ACTIVE');

        const lastBackupTs = state.db.latestBackupInfo(state.backupDir)?.created_at || 0;
        const now = unixNow();
        if (now - lastBackupTs >= DAILY_BACKUP_INTERVAL_SECS) {
          const pruned = state.db.pruneStaleRecords(now);
          if (pruned.outbox + pruned.prints + pruned.sessions > 0) {
            state.db.addSyncLog(
              'HYGIENE',
              'SUCCESS',
              `Pruned ${pruned.outbox} outbox, ${pruned.prints} print jobs, ${pruned.sessions} expired sessions`,
              now,
            );
            state.db.maybeVacuum();
          }
          try {
            const info = state.db.createBackup(state.backupDir, BACKUP_KEEP_COUNT);
            state.db.addSyncLog('BACKUP', 'SUCCESS', `Auto-backup ${info.file_name}`, info.created_at);
          } catch (err) {
            console.warn('auto-backup failed:', err.message);
          }
        }

        if (shouldSync) {
          const hb = await performHeartbeat(state);
          if (hb && !hb.error && hb.online) {
            backoffSecs = 10;
          } else {
            await sleep(jitterMs(backoffSecs), abortSignal);
            backoffSecs = Math.min(120, backoffSecs * 2);
            continue;
          }
        }
      } catch (err) {
        console.warn('background sync tick error:', err.message);
      }
      const nextSecs = state.realtimeConnected ? HEARTBEAT_INTERVAL_LIVE_SECS : HEARTBEAT_INTERVAL_FALLBACK_SECS;
      await sleep(nextSecs * 1000, abortSignal);
    }
  })();
}

function startOutboxFlusher(state, abortSignal) {
  (async () => {
    let backoffSecs = 30;
    while (!abortSignal.aborted) {
      await sleep(jitterMs(backoffSecs), abortSignal);
      if (abortSignal.aborted) break;
      try {
        if (state.cloudReachable && state.db.outboxPendingCount() > 0) {
          await flushPendingAvailability(state);
          const out = await flushSyncOutbox(state);
          if (out === 'IDLE' || out === 'SYNCED') backoffSecs = 30;
          else if (out === 'UPGRADE_REQUIRED') backoffSecs = 300;
          else backoffSecs = Math.min(300, backoffSecs * 2);
        } else {
          backoffSecs = 30;
        }
      } catch {
        backoffSecs = Math.min(300, backoffSecs * 2);
      }
    }
  })();
}

module.exports = {
  BACKUP_KEEP_COUNT,
  signedStationFetch,
  refreshClockSkew,
  flushPendingAvailability,
  flushSyncOutbox,
  performHeartbeat,
  performDeltaPull,
  startRealtimeSseDaemon,
  startBackgroundDaemon,
  startOutboxFlusher,
};
