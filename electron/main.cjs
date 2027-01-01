'use strict';

const { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, screen, shell } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PosRuntime, DEFAULT_LAN_PORT } = require('./backend/runtime.cjs');
const { MdnsManager } = require('./backend/mdns.cjs');
const { verifyLanMasterChallenge } = require('./backend/lease.cjs');
const { PROTOCOL_VERSION } = require('./backend/protocol.cjs');

const isDev = !app.isPackaged;
const MIN_MASTER_PROTOCOL_VERSION = 1;

let runtime = null;
let discoveryMdns = null;
let unsubscribeRuntimeEvents = null;
let staffToken = null;
let mainWindow = null;
let isQuitting = false;
let backendState = 'starting';
let remoteEventAbort = null;
let remoteEventReconnectTimer = null;
let lastLanEventSeq = 0;
let modeSwitchPromise = Promise.resolve();
let lastHostReachable = null;
let lastHostError = null;

function emitLanHostStatus(reachable, error = null) {
  if (lastHostReachable === reachable && lastHostError === error) return;
  lastHostReachable = reachable;
  lastHostError = error;
  emitRealtimeEvent({
    type: 'LAN_HOST_STATUS',
    reachable,
    error,
    ts: Math.floor(Date.now() / 1000),
  });
}

function clientVersionHeaders(kind) {
  return {
    'X-Rasava-Protocol': String(PROTOCOL_VERSION),
    'X-Rasava-App-Version': app.getVersion(),
    'X-Rasava-Client-Kind': kind,
  };
}

function emitVersionMismatch(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('rasava:version-mismatch', payload);
  }
}

function emitRealtimeEvent(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('rasava:realtime-event', payload);
  }
}

function normalizeLanBaseUrl(raw) {
  let trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) trimmed = `http://${trimmed}`;
  try {
    const u = new URL(trimmed);
    if (!u.port) u.port = String(DEFAULT_LAN_PORT);
    return `${u.protocol}//${u.host}`;
  } catch {
    return trimmed;
  }
}

function encryptLanToken(rawToken) {
  if (!rawToken) return '';
  if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
    return safeStorage.encryptString(String(rawToken)).toString('base64');
  }
  throw new Error('OS credential encryption (safeStorage) is unavailable; refusing to store plaintext LAN token.');
}

function decryptLanToken(encB64) {
  if (!encB64) return '';
  if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
    try {
      return safeStorage.decryptString(Buffer.from(String(encB64), 'base64'));
    } catch {
      return '';
    }
  }
  return '';
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;

function logFilePath() {
  return path.join(app.getPath('userData'), 'logs', 'rasava-orbit.log');
}

function appendLog(line) {
  try {
    const file = logFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG_BYTES) {
      const rot2 = `${file}.2`;
      const rot1 = `${file}.1`;
      if (fs.existsSync(rot2)) fs.unlinkSync(rot2);
      if (fs.existsSync(rot1)) fs.renameSync(rot1, rot2);
      fs.renameSync(file, rot1);
    }
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
  } catch {
    // ignore logging failure
  }
}

function readLogTail(lines = 80) {
  try {
    const file = logFilePath();
    if (!fs.existsSync(file)) return [];
    const all = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
    return all.slice(-lines);
  } catch {
    return [];
  }
}

function settingsFilePath() {
  return path.join(app.getPath('userData'), 'rasava-settings.json');
}

function readRawSettings() {
  try {
    const file = settingsFilePath();
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function readSettings() {
  const defaults = { schemaVersion: 1, launchOnStartup: false, startInFullScreen: false, secondaryTerminal: null };
  try {
    const parsed = readRawSettings();
    const sec = parsed?.secondaryTerminal;
    const decToken =
      sec && typeof sec === 'object' && typeof sec.lanTokenEncrypted === 'string'
        ? decryptLanToken(sec.lanTokenEncrypted)
        : '';
    if (sec && typeof sec === 'object' && typeof sec.lanTokenEncrypted === 'string' && !decToken) {
      appendLog('WARN Could not decrypt saved secondaryTerminal LAN token (safeStorage/DPAPI changed); treating terminal as unpaired.');
    }
    const validSec =
      sec &&
      typeof sec === 'object' &&
      typeof sec.baseUrl === 'string' &&
      decToken.length > 0 &&
      typeof sec.stationPubkeyB64 === 'string' &&
      sec.stationPubkeyB64.length > 0
        ? {
            baseUrl: normalizeLanBaseUrl(sec.baseUrl),
            lanToken: decToken,
            deviceName: typeof sec.deviceName === 'string' && sec.deviceName ? sec.deviceName : 'Node Terminal',
            outletCode: typeof sec.outletCode === 'string' ? sec.outletCode : undefined,
            outletName: typeof sec.outletName === 'string' ? sec.outletName : undefined,
            stationId: typeof sec.stationId === 'string' ? sec.stationId : undefined,
            stationCode: typeof sec.stationCode === 'string' ? sec.stationCode : undefined,
            stationPubkeyB64: sec.stationPubkeyB64,
            masterVersion: typeof sec.masterVersion === 'string' ? sec.masterVersion : undefined,
            masterProtocolVersion: Number.isFinite(sec.masterProtocolVersion) ? Number(sec.masterProtocolVersion) : undefined,
          }
        : null;
    return {
      ...parsed,
      schemaVersion: 1,
      launchOnStartup: Boolean(parsed.launchOnStartup),
      startInFullScreen: Boolean(parsed.startInFullScreen),
      secondaryTerminal: validSec,
    };
  } catch {
    return defaults;
  }
}

function writeSettings(next) {
  const raw = readRawSettings();
  const clean = {
    ...raw,
    schemaVersion: 1,
    launchOnStartup: Boolean(next.launchOnStartup),
    startInFullScreen: Boolean(next.startInFullScreen),
  };
  if (raw.secondaryTerminal) {
    clean.secondaryTerminal = raw.secondaryTerminal;
  }
  fs.mkdirSync(path.dirname(settingsFilePath()), { recursive: true });
  fs.writeFileSync(settingsFilePath(), JSON.stringify(clean, null, 2), 'utf8');
  try {
    app.setLoginItemSettings({ openAtLogin: clean.launchOnStartup });
  } catch {
    // ignore on unsupported platforms
  }
  return { ...clean };
}

function getSecondaryTerminal() {
  return readSettings().secondaryTerminal || null;
}

function setSecondaryTerminal(sec) {
  const raw = readRawSettings();
  const clean = sec
    ? {
        baseUrl: normalizeLanBaseUrl(sec.baseUrl),
        lanToken: String(sec.lanToken || ''),
        deviceName: String(sec.deviceName || 'Node Terminal'),
        outletCode: sec.outletCode ? String(sec.outletCode) : undefined,
        outletName: sec.outletName ? String(sec.outletName) : undefined,
        stationId: sec.stationId ? String(sec.stationId) : undefined,
        stationCode: sec.stationCode ? String(sec.stationCode) : undefined,
        stationPubkeyB64: sec.stationPubkeyB64 ? String(sec.stationPubkeyB64) : undefined,
        masterVersion: sec.masterVersion ? String(sec.masterVersion) : undefined,
        masterProtocolVersion: Number.isFinite(sec.masterProtocolVersion) ? Number(sec.masterProtocolVersion) : undefined,
      }
    : null;
  const payload = {
    ...raw,
    schemaVersion: 1,
    launchOnStartup: Boolean(raw.launchOnStartup),
    startInFullScreen: Boolean(raw.startInFullScreen),
  };
  if (clean) {
    const { lanToken, ...rest } = clean;
    payload.secondaryTerminal = {
      ...rest,
      lanTokenEncrypted: encryptLanToken(lanToken),
    };
  } else {
    delete payload.secondaryTerminal;
  }
  fs.mkdirSync(path.dirname(settingsFilePath()), { recursive: true });
  fs.writeFileSync(settingsFilePath(), JSON.stringify(payload, null, 2), 'utf8');
  return clean;
}

function setBackendState(next) {
  backendState = next;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('rasava:bridge-state', next);
  }
}

function getMdnsForDiscovery() {
  if (runtime) return runtime.mdns;
  if (!discoveryMdns) discoveryMdns = new MdnsManager(app.getVersion());
  return discoveryMdns;
}

function stopRemoteEventStream() {
  if (remoteEventReconnectTimer) {
    clearTimeout(remoteEventReconnectTimer);
    remoteEventReconnectTimer = null;
  }
  if (remoteEventAbort) {
    try { remoteEventAbort.abort(); } catch { /* ignore */ }
    remoteEventAbort = null;
  }
}

function clearSecondaryAndNotify() {
  setSecondaryTerminal(null);
  staffToken = null;
  lastLanEventSeq = 0;
  lastHostReachable = null;
  lastHostError = null;
  emitRealtimeEvent({ type: 'LAN_DEVICE_REVOKED', ts: Math.floor(Date.now() / 1000) });
  void switchBackendMode();
}

async function tryRediscoverMaster(sec) {
  if (!sec || !sec.stationCode || !sec.stationPubkeyB64) return null;
  try {
    const masters = await getMdnsForDiscovery().discover(1800);
    const match = masters.find((m) => m.station_code === sec.stationCode);
    if (!match?.base_url) return null;
    const candidate = normalizeLanBaseUrl(match.base_url);
    const nonce = crypto.randomBytes(16).toString('hex');
    const hRes = await fetch(`${candidate}/lan/health?nonce=${nonce}`, { signal: AbortSignal.timeout(3000) });
    const hData = await hRes.json().catch(() => null);
    if (
      hRes.ok &&
      hData?.service === 'rasava-lan-hub' &&
      hData.station_code === sec.stationCode &&
      hData.station_pubkey_b64 === sec.stationPubkeyB64 &&
      verifyLanMasterChallenge(sec.stationCode, sec.stationPubkeyB64, nonce, hData.challenge_signature)
    ) {
      setSecondaryTerminal({ ...sec, baseUrl: candidate });
      return candidate;
    }
    appendLog(`Blocked unverified mDNS candidate ${candidate} (challenge/pubkey mismatch).`);
  } catch {
    // ignore rediscovery error
  }
  return null;
}

function startRemoteEventStream() {
  stopRemoteEventStream();
  if (isQuitting) return;
  const sec = getSecondaryTerminal();
  if (!sec) return;

  const controller = new AbortController();
  remoteEventAbort = controller;
  const headers = {
    'X-Lan-Token': sec.lanToken,
    Accept: 'text/event-stream',
    ...clientVersionHeaders('secondary'),
    ...(lastLanEventSeq > 0 ? { 'Last-Event-ID': String(lastLanEventSeq) } : {}),
  };

  (async () => {
    let sawRevoked = false;
    let sawUpgrade = false;
    try {
      const res = await fetch(`${sec.baseUrl}/local/events`, { headers, signal: controller.signal });
      if (res.status === 401) {
        const errBody = await res.json().catch(() => null);
        if (errBody?.error?.code === 'LAN_DEVICE_REVOKED') {
          sawRevoked = true;
          clearSecondaryAndNotify();
          return;
        }
        return;
      }
      if (res.status === 426) {
        sawUpgrade = true;
        const errBody = await res.json().catch(() => null);
        const msg = errBody?.error?.message || 'Update this Node Terminal to reconnect to the Host Terminal.';
        emitLanHostStatus(false, msg);
        emitVersionMismatch({
          kind: 'upgrade_required',
          target: 'secondary',
          message: msg,
          details: errBody?.error?.details || null,
        });
        return;
      }
      if (!res.ok || !res.body) {
        emitLanHostStatus(false, `Host Terminal returned HTTP ${res.status}.`);
        await tryRediscoverMaster(sec);
        return;
      }
      emitLanHostStatus(true, null);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (!isQuitting && !controller.signal.aborted) {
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
          try {
            const payload = JSON.parse(raw);
            if (typeof payload?.seq === 'number' && payload.seq > lastLanEventSeq) {
              lastLanEventSeq = payload.seq;
            }
            emitRealtimeEvent(payload);
          } catch {
            // ignore malformed event line
          }
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const msg = err instanceof Error ? err.message : 'Host Terminal unreachable';
        emitLanHostStatus(false, `Could not reach Host Terminal (${msg}).`);
        await tryRediscoverMaster(sec);
      }
    } finally {
      if (remoteEventAbort === controller && !sawRevoked) {
        remoteEventAbort = null;
        if (!isQuitting && getSecondaryTerminal()) {
          if (remoteEventReconnectTimer) clearTimeout(remoteEventReconnectTimer);
          remoteEventReconnectTimer = setTimeout(startRemoteEventStream, sawUpgrade ? 30000 : 2000);
        }
      }
    }
  })();
}

async function stopBackend() {
  stopRemoteEventStream();
  if (unsubscribeRuntimeEvents) {
    unsubscribeRuntimeEvents();
    unsubscribeRuntimeEvents = null;
  }
  if (runtime) {
    const rt = runtime;
    runtime = null;
    await rt.stop();
  }
  if (discoveryMdns) {
    discoveryMdns.shutdown();
    discoveryMdns = null;
  }
}

async function startBackend() {
  setBackendState('starting');
  const sec = getSecondaryTerminal();
  if (sec) {
    // Secondary mode: no SQLite DB, no LAN hub listener; mDNS discovery only + SSE stream to Host.
    getMdnsForDiscovery();
    setBackendState('ready');
    appendLog(`INFO Electron POS backend ready (mode=secondary, host=${sec.baseUrl}, v=${app.getVersion()})`);
    startRemoteEventStream();
    return;
  }

  const dataDir = path.join(app.getPath('userData'), 'local-db');
  if (discoveryMdns) {
    discoveryMdns.shutdown();
    discoveryMdns = null;
  }
  const rt = new PosRuntime({
    dataDir,
    appVersion: app.getVersion(),
    lanPreferredPort: DEFAULT_LAN_PORT,
  });
  await rt.start();
  runtime = rt;
  unsubscribeRuntimeEvents = rt.subscribeEvents((ev) => emitRealtimeEvent(ev));
  setBackendState('ready');
  appendLog(`INFO Electron POS backend ready (mode=master, v=${app.getVersion()}, schema=${rt.db.schemaVersion()})`);
}

function switchBackendMode() {
  const next = modeSwitchPromise
    .catch(() => {})
    .then(async () => {
      await stopBackend();
      await startBackend();
    });
  modeSwitchPromise = next;
  return next;
}

function windowStateFilePath() {
  return path.join(app.getPath('userData'), 'rasava-window-state.json');
}

function readWindowState() {
  const fallback = { width: 1280, height: 820 };
  const file = windowStateFilePath();
  if (!fs.existsSync(file)) return fallback;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const width = Math.max(1024, Number(parsed.width) || 1280);
    const height = Math.max(680, Number(parsed.height) || 820);
    const state = {
      width,
      height,
      isMaximized: Boolean(parsed.isMaximized),
      isFullScreen: Boolean(parsed.isFullScreen),
    };
    if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
      const wa = screen.getDisplayMatching({ x: parsed.x, y: parsed.y, width, height }).workArea;
      if (
        parsed.x >= wa.x - 100 &&
        parsed.x <= wa.x + wa.width - 200 &&
        parsed.y >= wa.y - 40 &&
        parsed.y <= wa.y + wa.height - 150
      ) {
        state.x = parsed.x;
        state.y = parsed.y;
      }
    }
    return state;
  } catch {
    return fallback;
  }
}

function saveWindowState(win) {
  if (win.isDestroyed()) return;
  const b = win.getNormalBounds();
  try {
    fs.mkdirSync(path.dirname(windowStateFilePath()), { recursive: true });
    fs.writeFileSync(
      windowStateFilePath(),
      JSON.stringify(
        {
          width: b.width,
          height: b.height,
          x: b.x,
          y: b.y,
          isMaximized: win.isMaximized(),
          isFullScreen: win.isFullScreen(),
        },
        null,
        2,
      ),
      'utf8',
    );
  } catch {
    // ignore transient write errors
  }
}

function broadcastWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('rasava:window-state', {
    isFullScreen: mainWindow.isFullScreen(),
    isMaximized: mainWindow.isMaximized(),
  });
}

function installAppMenu() {
  const menu = Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        ...(isDev
          ? [
              { role: 'reload' },
              { role: 'toggleDevTools' },
              { type: 'separator' },
            ]
          : []),
        {
          label: 'Toggle Fullscreen (Kiosk)',
          accelerator: 'F11',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.setFullScreen(!mainWindow.isFullScreen());
            }
          },
        },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
      ],
    },
  ]);
  Menu.setApplicationMenu(menu);
}

function createWindow() {
  const winState = readWindowState();
  mainWindow = new BrowserWindow({
    width: winState.width,
    height: winState.height,
    x: winState.x,
    y: winState.y,
    minWidth: 1024,
    minHeight: 680,
    title: 'Rasava Orbit',
    backgroundColor: '#FBF6F1',
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const savedSettings = readSettings();
  if (winState.isMaximized) mainWindow.maximize();
  if (winState.isFullScreen || savedSettings.startInFullScreen) mainWindow.setFullScreen(true);

  let persistTimer = null;
  const schedulePersist = () => {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => mainWindow && saveWindowState(mainWindow), 250);
  };
  mainWindow.on('resize', schedulePersist);
  mainWindow.on('move', schedulePersist);
  mainWindow.on('maximize', () => { schedulePersist(); broadcastWindowState(); });
  mainWindow.on('unmaximize', () => { schedulePersist(); broadcastWindowState(); });
  mainWindow.on('enter-full-screen', () => { schedulePersist(); broadcastWindowState(); });
  mainWindow.on('leave-full-screen', () => { schedulePersist(); broadcastWindowState(); });
  mainWindow.on('close', () => {
    if (persistTimer) clearTimeout(persistTimer);
    if (mainWindow) saveWindowState(mainWindow);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:') void shell.openExternal(url);
    } catch {
      // ignore invalid URL
    }
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    try {
      const current = mainWindow?.webContents.getURL() || '';
      if (current && new URL(url).origin !== new URL(current).origin) {
        event.preventDefault();
        if (new URL(url).protocol === 'https:') void shell.openExternal(url);
      }
    } catch {
      event.preventDefault();
    }
  });

  if (isDev && process.env.VITE_DEV_SERVER_URL) {
    void mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
}

function handleQuit(event) {
  if (isQuitting) return;
  isQuitting = true;
  if (event && typeof event.preventDefault === 'function') {
    event.preventDefault();
    void stopBackend().finally(() => {
      app.exit(0);
    });
    return;
  }
  void stopBackend();
}

ipcMain.handle('rasava:meta', () => ({
  appVersion: app.getVersion(),
  osInfo: `${os.type()} ${os.release()} (${os.arch()})`,
}));

ipcMain.handle('rasava:get-settings', () => readSettings());
ipcMain.handle('rasava:save-settings', (_event, next) => writeSettings(next || {}));
ipcMain.handle('rasava:get-secondary', () => getSecondaryTerminal());

ipcMain.handle('rasava:lan-discover', async () => {
  try {
    const masters = await getMdnsForDiscovery().discover(1800);
    return { ok: true, masters };
  } catch {
    return { ok: false, masters: [] };
  }
});

ipcMain.handle('rasava:lan-health', async (_event, rawUrl) => {
  const baseUrl = normalizeLanBaseUrl(rawUrl);
  if (!baseUrl) return { ok: false, error: 'Invalid address.' };
  try {
    const res = await fetch(`${baseUrl}/lan/health`, {
      headers: clientVersionHeaders('secondary'),
      signal: AbortSignal.timeout(3500),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.service === 'rasava-lan-hub') {
      const masterProto = Number(data.protocol_version ?? 1);
      const masterMin = Number(data.min_protocol_version ?? 1);
      let compat = 'COMPATIBLE';
      if (PROTOCOL_VERSION < masterMin) compat = 'UPGRADE_REQUIRED';
      else if (masterProto < MIN_MASTER_PROTOCOL_VERSION) compat = 'HOST_TOO_OLD';
      else if (PROTOCOL_VERSION < masterProto) compat = 'SOFT_UPDATE';
      return { ok: true, baseUrl, data, compat };
    }
    return { ok: false, error: 'Not a Rasava Host Terminal.' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
  }
});

ipcMain.handle('rasava:lan-pair-request', async (_event, { baseUrl: rawUrl, deviceName }) => {
  const baseUrl = normalizeLanBaseUrl(rawUrl);
  if (!baseUrl) return { ok: false, error: 'Invalid Host Terminal address.' };
  try {
    const res = await fetch(`${baseUrl}/lan/pair/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...clientVersionHeaders('secondary') },
      body: JSON.stringify({
        device_name: String(deviceName || os.hostname() || 'Node Terminal'),
        app_version: app.getVersion(),
        protocol_version: PROTOCOL_VERSION,
      }),
      signal: AbortSignal.timeout(6000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      if (res.status === 426) {
        emitVersionMismatch({
          kind: 'upgrade_required',
          target: 'secondary',
          message: data?.error?.message || 'Update this Node Terminal before pairing.',
          details: data?.error?.details || null,
        });
      }
      return { ok: false, status: res.status, error: data?.error?.message || `HTTP ${res.status}`, details: data?.error?.details || null };
    }
    return { ok: true, baseUrl, data };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Network error';
    return { ok: false, error: `Could not reach ${baseUrl} (${msg}). Check Wi-Fi and firewall port 47890.` };
  }
});

ipcMain.handle('rasava:lan-pair-poll', async (_event, { baseUrl: rawUrl, requestId, pollSecret }) => {
  const baseUrl = normalizeLanBaseUrl(rawUrl);
  if (!baseUrl) return { ok: false, status: 'EXPIRED' };
  try {
    const res = await fetch(`${baseUrl}/lan/pair/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...clientVersionHeaders('secondary') },
      body: JSON.stringify({ request_id: String(requestId || ''), poll_secret: String(pollSecret || '') }),
      signal: AbortSignal.timeout(6000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      if (res.status === 426) {
        return { ok: false, status: 'UPGRADE_REQUIRED', error: data?.error?.message || 'Node Terminal update required.' };
      }
      if (res.status === 429) {
        return { ok: false, status: 'RATE_LIMITED', error: data?.error?.message || 'Too many polling requests. Slowing down…' };
      }
      return { ok: false, status: 'ERROR', error: data?.error?.message || `Host returned HTTP ${res.status}` };
    }
    if (!data) return { ok: false, status: 'PENDING' };
    if (data.status === 'APPROVED' && data.lan_token && data.station_pubkey_b64) {
      const saved = setSecondaryTerminal({
        baseUrl,
        lanToken: data.lan_token,
        deviceName: data.device_name,
        outletCode: data.outlet_code,
        outletName: data.outlet_name,
        stationId: data.station_id,
        stationCode: data.station_code,
        stationPubkeyB64: data.station_pubkey_b64,
        masterVersion: data.master_app_version,
        masterProtocolVersion: data.master_protocol_version,
      });
      staffToken = null;
      lastLanEventSeq = 0;
      await switchBackendMode();
      return { ok: true, status: 'APPROVED', secondaryTerminal: saved };
    }
    return {
      ok: true,
      status: data.status || 'PENDING',
      match_code: data.match_code,
      expires_at: typeof data.expires_at === 'number' ? data.expires_at : undefined,
    };
  } catch (err) {
    return { ok: false, status: 'NETWORK_ERROR', error: err instanceof Error ? err.message : 'Host unreachable' };
  }
});

ipcMain.handle('rasava:lan-disconnect', async () => {
  setSecondaryTerminal(null);
  staffToken = null;
  lastLanEventSeq = 0;
  lastHostReachable = null;
  lastHostError = null;
  await switchBackendMode();
  return { ok: true };
});

ipcMain.handle('rasava:update-check', async () => {
  if (!app.isPackaged) {
    return { supported: false, status: 'DEV_MODE', currentVersion: app.getVersion() };
  }
  try {
    const { autoUpdater } = require('electron-updater');
    const info = await autoUpdater.checkForUpdates();
    return {
      supported: true,
      status: info?.updateInfo?.version && info.updateInfo.version !== app.getVersion() ? 'AVAILABLE' : 'UP_TO_DATE',
      currentVersion: app.getVersion(),
      latestVersion: info?.updateInfo?.version || app.getVersion(),
    };
  } catch (err) {
    return { supported: false, status: 'UNAVAILABLE', currentVersion: app.getVersion(), error: err instanceof Error ? err.message : 'Update check failed' };
  }
});

ipcMain.handle('rasava:update-download', async () => {
  if (!app.isPackaged) return { ok: false, error: 'Auto-update is disabled in development builds.' };
  try {
    const { autoUpdater } = require('electron-updater');
    await autoUpdater.downloadUpdate();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Download failed' };
  }
});

ipcMain.handle('rasava:update-install', async () => {
  if (!app.isPackaged) return { ok: false, error: 'Auto-update is disabled in development builds.' };
  try {
    const { autoUpdater } = require('electron-updater');
    await stopBackend();
    autoUpdater.quitAndInstall();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Install failed' };
  }
});

ipcMain.handle('rasava:bridge-state', () => backendState);
ipcMain.handle('rasava:restart-bridge', async () => {
  try {
    await switchBackendMode();
    return { ok: true, state: backendState };
  } catch (err) {
    appendLog(`Backend restart failed: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, state: backendState, error: 'Unable to restart the POS service. Please reopen the app.' };
  }
});

ipcMain.handle('rasava:export-diagnostics', async () => {
  if (!runtime) return { ok: false, error: 'POS service is still starting.' };
  try {
    const res = await runtime.dispatch('GET', '/local/diagnostics', {}, undefined);
    const diag = res.body || {};
    const safeSettings = { ...readSettings() };
    if (safeSettings.secondaryTerminal && typeof safeSettings.secondaryTerminal === 'object') {
      safeSettings.secondaryTerminal = {
        ...safeSettings.secondaryTerminal,
        lanToken: safeSettings.secondaryTerminal.lanToken ? '[REDACTED]' : null,
        lanTokenEncrypted: safeSettings.secondaryTerminal.lanTokenEncrypted ? '[REDACTED]' : null,
      };
    }
    diag.electron = {
      app_version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      bridge_state: backendState,
      settings: safeSettings,
      log_tail: readLogTail(80),
    };
    const save = await dialog.showSaveDialog(mainWindow, {
      title: 'Export Diagnostics',
      defaultPath: `rasava-diagnostics-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (save.canceled || !save.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(save.filePath, JSON.stringify(diag, null, 2), 'utf8');
    return { ok: true, filePath: save.filePath };
  } catch (err) {
    appendLog(`Diagnostics export failed: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, error: 'Unable to export diagnostics.' };
  }
});

ipcMain.handle('rasava:window-state', () => ({
  isFullScreen: mainWindow ? mainWindow.isFullScreen() : false,
  isMaximized: mainWindow ? mainWindow.isMaximized() : false,
}));
ipcMain.handle('rasava:window-minimize', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
});
ipcMain.handle('rasava:window-toggle-maximize', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
  return mainWindow.isMaximized();
});
ipcMain.handle('rasava:window-close', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
});

const ALLOWED_BRIDGE_METHODS = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']);

function handleStaffSessionSideEffects(safeRoute, reqStaffToken, status, data) {
  const ok = status >= 200 && status < 300;
  if (
    safeRoute === '/local/staff/login' ||
    safeRoute === '/local/staff/switch' ||
    safeRoute === '/local/staff/restore'
  ) {
    if (ok && data?.token) {
      staffToken = data.token;
    } else if (!ok && safeRoute === '/local/staff/restore' && staffToken === reqStaffToken) {
      staffToken = null;
    }
  } else if (safeRoute === '/local/staff/logout') {
    if (staffToken === reqStaffToken) staffToken = null;
  } else if (
    status === 401 &&
    data?.error?.code === 'STAFF_SESSION_REQUIRED' &&
    staffToken === reqStaffToken
  ) {
    staffToken = null;
  }
}

ipcMain.handle('rasava:bridge', async (_event, { method = 'GET', route, body, staffToken: explicitStaffToken }) => {
  const normMethod = typeof method === 'string' ? method.toUpperCase() : '';
  if (!ALLOWED_BRIDGE_METHODS.has(normMethod) || typeof route !== 'string') {
    return { ok: false, status: 400, error: { code: 'INVALID_REQUEST', message: 'Unsupported request.' } };
  }
  let safeRoute = '';
  try {
    const parsedRoute = new URL(route, 'http://127.0.0.1');
    const decodedPath = decodeURIComponent(parsedRoute.pathname);
    if (
      parsedRoute.origin !== 'http://127.0.0.1' ||
      !decodedPath.startsWith('/local/') ||
      decodedPath.includes('..') ||
      decodedPath.includes('\\')
    ) {
      throw new Error('blocked');
    }
    safeRoute = `${parsedRoute.pathname}${parsedRoute.search}`;
  } catch {
    return { ok: false, status: 400, error: { code: 'INVALID_REQUEST', message: 'Unsupported request.' } };
  }

  const reqStaffToken = explicitStaffToken || staffToken;
  const sec = safeRoute.startsWith('/local/lan/discover') ? null : getSecondaryTerminal();

  // Primary terminal: direct in-process dispatch (zero localhost HTTP hop)
  if (!sec) {
    if (!runtime) {
      return { ok: false, status: 503, error: { code: 'SERVICE_STARTING', message: 'POS service is starting. Please wait a moment.' } };
    }
    try {
      const reqHeaders = reqStaffToken ? { 'x-staff-token': reqStaffToken } : {};
      const result = await runtime.dispatch(normMethod, safeRoute, reqHeaders, body);
      const status = result.status || 200;
      const data = result.body;
      handleStaffSessionSideEffects(safeRoute, reqStaffToken, status, data);
      if (status < 200 || status >= 300) {
        return {
          ok: false,
          status,
          error: data?.error || {
            code: 'REQUEST_FAILED',
            message: status >= 500 ? 'Something went wrong. Please try again.' : 'Request could not be completed.',
          },
        };
      }
      return { ok: true, status, data };
    } catch (err) {
      appendLog(`In-process IPC error (${normMethod} ${safeRoute}): ${err instanceof Error ? err.message : String(err)}`);
      return {
        ok: false,
        status: 500,
        error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' },
      };
    }
  }

  // Secondary terminal: HTTP proxy to Host Terminal's LAN Hub
  const isMutation = normMethod === 'POST' || normMethod === 'PUT' || normMethod === 'PATCH';
  const idempotencyKey = isMutation ? crypto.randomUUID() : null;
  try {
    const reqHeaders = {
      'Content-Type': 'application/json',
      'X-Lan-Token': sec.lanToken,
      ...clientVersionHeaders('secondary'),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    };
    if (reqStaffToken) reqHeaders['X-Staff-Token'] = reqStaffToken;

    const res = await fetch(`${sec.baseUrl}${safeRoute}`, {
      method: normMethod,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => null);
    if (res.status === 426) {
      emitVersionMismatch({
        kind: 'upgrade_required',
        target: 'secondary',
        message: data?.error?.message || 'An app update is required to continue.',
        details: data?.error?.details || null,
      });
      return {
        ok: false,
        status: 426,
        error: data?.error || { code: 'PROTOCOL_UPGRADE_REQUIRED', message: 'Please update Rasava Orbit to continue.' },
      };
    }
    if (res.status === 401 && data?.error?.code === 'LAN_DEVICE_REVOKED') {
      clearSecondaryAndNotify();
      return { ok: false, status: 401, error: data.error };
    }
    handleStaffSessionSideEffects(safeRoute, reqStaffToken, res.status, data);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: data?.error || {
          code: 'REQUEST_FAILED',
          message: res.status >= 500 ? 'Something went wrong. Please try again.' : 'Request could not be completed.',
        },
      };
    }
    return { ok: true, status: res.status, data };
  } catch (err) {
    const rediscovered = await tryRediscoverMaster(sec);
    if (rediscovered && rediscovered !== sec.baseUrl) {
      startRemoteEventStream();
    }
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    const userMsg = isTimeout
      ? 'The request took too long. Please try again.'
      : `Could not reach the Host Terminal at ${sec.baseUrl}. Check that both devices are on the same Wi-Fi.`;
    emitLanHostStatus(false, userMsg);
    appendLog(`LAN IPC error (${method} ${route}): ${err instanceof Error ? err.message : String(err)}`);
    return {
      ok: false,
      status: isTimeout ? 504 : 502,
      error: {
        code: isTimeout ? 'REQUEST_TIMEOUT' : 'SERVICE_UNAVAILABLE',
        message: userMsg,
      },
    };
  }
});

const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    installAppMenu();
    try {
      await startBackend();
      createWindow();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('Failed to boot Rasava Orbit:', err);
      dialog.showErrorBox('Rasava Orbit Startup Error', msg);
      app.quit();
    }
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('before-quit', (event) => handleQuit(event));
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
