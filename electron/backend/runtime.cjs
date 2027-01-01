'use strict';

const path = require('node:path');
const { LocalDb } = require('./db/index.cjs');
const { MdnsManager } = require('./mdns.cjs');
const { startPrintWorker } = require('./printer.cjs');
const { defaultTrustedKeys, evaluateOfflineStateBound } = require('./lease.cjs');
const { PROTOCOL_VERSION, MIN_LAN_PROTOCOL_VERSION } = require('./protocol.cjs');
const { unixNow } = require('./utils.cjs');
const lanHub = require('./services/lan-hub.cjs');
const syncSvc = require('./services/sync.cjs');
const router = require('./router.cjs');

const EVENT_HISTORY_CAP = 128;
const DEFAULT_LAN_PORT = 47890;

class PosRuntime {
  constructor({ dataDir, appVersion = '0.1.0', lanPreferredPort = DEFAULT_LAN_PORT }) {
    this.dataDir = dataDir;
    this.appVersion = appVersion;
    this.lanPreferredPort = lanPreferredPort;
    this.lanPort = 0;
    this.backupDir = path.join(dataDir, 'backups');
    this.db = null;
    this.dbIntegrity = 'unknown';
    this.mdns = new MdnsManager(appVersion);
    this.lanPairRequests = new lanHub.PendingLanRequests();
    this.eventSeq = 0;
    this.eventHistory = [];
    this._listeners = new Set();
    this.clockSkewSecs = 0;
    this.realtimeConnected = false;
    this.cloudReachable = false;
    this.lastSyncError = null;
    this.appUpdate = { status: 'OK' };
    this.pendingPairing = null;
    this._abort = null;
    this._stopPrintWorker = null;
    this._lanServer = null;
    this._lanIpTimer = null;
    this._started = false;
    this._heartbeatPromise = null;
    this._deltaPullPromise = null;
  }

  syncStateStr() {
    if (this.realtimeConnected) return 'LIVE';
    if (this.cloudReachable) return this.lastSyncError ? 'ERROR' : 'ONLINE';
    return 'OFFLINE';
  }

  subscribeEvents(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  emitLocal(eventType) {
    this.emitLocalExtra(eventType, {});
  }

  emitLocalExtra(eventType, extra = {}) {
    this.eventSeq += 1;
    const payload = {
      seq: this.eventSeq,
      type: eventType,
      sync_state: this.syncStateStr(),
      realtime_connected: this.realtimeConnected,
      cloud_reachable: this.cloudReachable,
      ts: unixNow(),
      ...(extra && typeof extra === 'object' ? extra : {}),
    };
    this.eventHistory.push({ seq: this.eventSeq, payload });
    while (this.eventHistory.length > EVENT_HISTORY_CAP) this.eventHistory.shift();
    for (const fn of this._listeners) {
      try { fn(payload); } catch { /* ignore listener error */ }
    }
  }

  buildStatusPayload() {
    const now = unixNow();
    const ident = this.db.loadIdentity();
    const outlet = this.db.loadOutlet();
    const lic = this.db.loadLicense();
    const dbInfo = {
      path: this.db.path,
      journal_mode: this.db.journalMode(),
      size_bytes: this.db.fileSizeBytes(),
      integrity: this.dbIntegrity,
      last_backup: this.db.latestBackupInfo(this.backupDir),
    };
    if (!ident || !outlet || !lic) {
      return { paired: false, license_state: 'UNPAIRED', db: dbInfo };
    }
    const evalRes = evaluateOfflineStateBound(
      {
        leaseJwt: lic.license_lease_jwt,
        deviceStatus: ident.device_status,
        expectedStationId: ident.device_id,
        expectedTenantId: ident.tenant_id,
        expectedOutletId: ident.outlet_id,
        lastSeenWallUtc: lic.last_seen_wall_utc,
        nowUtc: now,
      },
      defaultTrustedKeys(),
    );
    if (evalRes.state !== 'CLOCK_TAMPER_LOCK') {
      this.db.bumpWallWatermark(now);
    }
    const revokedReason = evalRes.state === 'REVOKED' ? this.db.latestRevokedReason() : null;
    const cur = this.db.loadCursors();
    const invCursor = this.db.getInventoryCursor();

    return {
      paired: true,
      app_version: this.appVersion,
      protocol_version: PROTOCOL_VERSION,
      min_protocol_version: MIN_LAN_PROTOCOL_VERSION,
      schema_version: this.db.schemaVersion(),
      pending_full_resync: this.db.isPendingFullResync(),
      license_state: evalRes.state,
      revoked_reason: revokedReason,
      days_remaining: evalRes.daysRemaining,
      sync_state: this.syncStateStr(),
      realtime_connected: this.realtimeConnected,
      cloud_reachable: this.cloudReachable,
      last_sync_error: this.lastSyncError,
      sync_cursors: {
        settings_version: cur.settings_version,
        staff_version: cur.staff_version,
        catalog_version: cur.catalog_version,
        tables_version: cur.tables_version,
        inventory_version: invCursor,
      },
      clock_skew_secs: this.clockSkewSecs,
      app_update: this.appUpdate,
      staff_count: this.db.activeStaffCount(),
      menu_count: this.db.activeMenuItemCount(),
      lease_kid: evalRes.header ? evalRes.header.kid : null,
      lease_version: evalRes.claims ? evalRes.claims.license_version : lic.license_version,
      device: {
        device_id: ident.device_id,
        device_code: ident.device_code,
        device_name: ident.device_name,
        device_role: ident.device_role,
        device_status: ident.device_status,
        paired_at: ident.paired_at,
      },
      outlet,
      license: {
        plan_code: lic.plan_code,
        plan_name: lic.plan_name,
        status: evalRes.state,
        valid_until_utc: lic.valid_until_utc,
        grace_until_utc: lic.grace_until_utc,
        last_cloud_sync_utc: lic.last_cloud_sync_utc,
        last_seen_wall_utc: lic.last_seen_wall_utc,
      },
      db: dbInfo,
    };
  }

  async start() {
    if (this._started) return;
    const dbPath = path.join(this.dataDir, 'rasava-local.sqlite');
    this.db = new LocalDb(dbPath, this.appVersion);
    this.dbIntegrity = this.db.quickCheck();
    this._abort = new AbortController();

    syncSvc.startBackgroundDaemon(this, this._abort.signal);
    syncSvc.startRealtimeSseDaemon(this, this._abort.signal);
    syncSvc.startOutboxFlusher(this, this._abort.signal);
    this._stopPrintWorker = startPrintWorker(this);

    const ident = this.db.loadIdentity();
    if (ident && ident.device_status === 'ACTIVE') {
      await lanHub.startLanHub(this, router.dispatchSharedRoute);
    }
    this._started = true;
    console.info(`rasava in-process Electron backend ready (v=${this.appVersion}, schema=${this.db.schemaVersion()})`);
  }

  async stopLanHub() {
    await lanHub.stopLanHub(this);
  }

  async stop() {
    if (this._abort) {
      this._abort.abort();
      this._abort = null;
    }
    if (this._stopPrintWorker) {
      this._stopPrintWorker();
      this._stopPrintWorker = null;
    }
    await this.stopLanHub();
    this.mdns.shutdown();
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this._started = false;
  }

  async dispatch(method, route, headers = {}, body = undefined) {
    if (!this.db) {
      return {
        status: 503,
        body: { error: { code: 'SERVICE_STARTING', message: 'POS service is starting. Please wait a moment.' } },
      };
    }
    return router.dispatchLocalRoute(this, method, route, headers, body);
  }
}

module.exports = { PosRuntime, DEFAULT_LAN_PORT };
