const { app, BrowserWindow, dialog, ipcMain, Menu, screen } = require('electron');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const isDev = !app.isPackaged;

let bridgeProcess = null;
let bridgePort = null;
let bridgeToken = null;
let staffToken = null;
let mainWindow = null;
let isQuitting = false;
let bridgeRestartAttempts = 0;
let bridgeRestartTimer = null;
let bridgeState = 'starting';
let localEventAbort = null;
let localEventReconnectTimer = null;

function startLocalEventStream() {
  stopLocalEventStream();
  if (!bridgePort || !bridgeToken || isQuitting) return;
  const controller = new AbortController();
  localEventAbort = controller;
  const url = `http://127.0.0.1:${bridgePort}/local/events`;

  (async () => {
    try {
      const res = await fetch(url, {
        headers: { 'X-Bridge-Token': bridgeToken, Accept: 'text/event-stream' },
        signal: controller.signal,
      });
      if (!res.ok || !res.body) return;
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
          if (line.startsWith('data:')) {
            const raw = line.slice(5).trim();
            if (!raw) continue;
            try {
              const payload = JSON.parse(raw);
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('rasava:realtime-event', payload);
              }
            } catch {
              // ignore malformed event line
            }
          }
        }
      }
    } catch {
      // aborted or bridge restarting
    } finally {
      if (localEventAbort === controller) {
        localEventAbort = null;
        if (!isQuitting && bridgeState === 'ready') {
          if (localEventReconnectTimer) clearTimeout(localEventReconnectTimer);
          localEventReconnectTimer = setTimeout(startLocalEventStream, 2000);
        }
      }
    }
  })();
}

function stopLocalEventStream() {
  if (localEventReconnectTimer) {
    clearTimeout(localEventReconnectTimer);
    localEventReconnectTimer = null;
  }
  if (localEventAbort) {
    try {
      localEventAbort.abort();
    } catch {
      // ignore
    }
    localEventAbort = null;
  }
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

function readSettings() {
  const defaults = { launchOnStartup: false, startInFullScreen: false };
  try {
    const file = settingsFilePath();
    if (!fs.existsSync(file)) return defaults;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      launchOnStartup: Boolean(parsed.launchOnStartup),
      startInFullScreen: Boolean(parsed.startInFullScreen),
    };
  } catch {
    return defaults;
  }
}

function writeSettings(next) {
  const clean = {
    launchOnStartup: Boolean(next.launchOnStartup),
    startInFullScreen: Boolean(next.startInFullScreen),
  };
  fs.mkdirSync(path.dirname(settingsFilePath()), { recursive: true });
  fs.writeFileSync(settingsFilePath(), JSON.stringify(clean, null, 2), 'utf8');
  try {
    app.setLoginItemSettings({ openAtLogin: clean.launchOnStartup });
  } catch {
    // ignore on unsupported platforms
  }
  return clean;
}

function setBridgeState(next) {
  bridgeState = next;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('rasava:bridge-state', next);
  }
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

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

function resolveBridgeBinary() {
  const binName = process.platform === 'win32' ? 'rasava-pos-bridge.exe' : 'rasava-pos-bridge';
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'bin', binName);
  }
  const release = path.join(__dirname, '..', 'bridge', 'target', 'release', binName);
  const debug = path.join(__dirname, '..', 'bridge', 'target', 'debug', binName);
  return fs.existsSync(release) ? release : debug;
}

async function waitForHealth(port, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/local/health`);
      if (res.ok) return true;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Local Rust bridge failed to start within timeout');
}

async function startLocalBridge() {
  setBridgeState(bridgeRestartAttempts > 0 ? 'restarting' : 'starting');
  if (!bridgePort) bridgePort = await findFreePort();
  if (!bridgeToken) bridgeToken = crypto.randomBytes(32).toString('hex');
  const dataDir = path.join(app.getPath('userData'), 'local-db');
  const binary = resolveBridgeBinary();
  if (!fs.existsSync(binary)) {
    setBridgeState('failed');
    appendLog(`ERROR bridge binary missing at ${binary}`);
    throw new Error(`Local bridge binary not found at ${binary}`);
  }

  const proc = spawn(
    binary,
    [
      '--port', String(bridgePort),
      '--lan-port', '47890',
      '--token', bridgeToken,
      '--data-dir', dataDir,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  bridgeProcess = proc;

  proc.stdout?.on('data', (chunk) => {
    const s = chunk.toString().trim();
    if (s) appendLog(`bridge: ${s}`);
  });
  proc.stderr?.on('data', (chunk) => {
    const s = chunk.toString().trim();
    if (s) appendLog(`bridge-err: ${s}`);
  });

  proc.on('exit', (code) => {
    if (bridgeProcess === proc) bridgeProcess = null;
    if (isQuitting) return;
    appendLog(`WARN rasava-pos-bridge exited unexpectedly (code=${code})`);
    if (bridgeRestartAttempts >= 5) {
      setBridgeState('failed');
      appendLog('ERROR rasava-pos-bridge exceeded max auto-restart attempts');
      return;
    }
    setBridgeState('restarting');
    bridgeRestartAttempts += 1;
    const delayMs = Math.min(1000 * bridgeRestartAttempts, 5000);
    if (bridgeRestartTimer) clearTimeout(bridgeRestartTimer);
    bridgeRestartTimer = setTimeout(() => {
      if (isQuitting) return;
      void startLocalBridge().catch((err) => {
        appendLog(`ERROR bridge auto-restart failed: ${err.message}`);
        setBridgeState('failed');
      });
    }, delayMs);
  });

  await waitForHealth(bridgePort);
  bridgeRestartAttempts = 0;
  setBridgeState('ready');
  appendLog('INFO rasava-pos-bridge ready');
  startLocalEventStream();
}

async function killExistingBridgeGracefully() {
  stopLocalEventStream();
  if (bridgeRestartTimer) {
    clearTimeout(bridgeRestartTimer);
    bridgeRestartTimer = null;
  }
  const proc = bridgeProcess;
  if (bridgePort && bridgeToken && proc) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      await fetch(`http://127.0.0.1:${bridgePort}/local/shutdown`, {
        method: 'POST',
        headers: { 'X-Bridge-Token': bridgeToken },
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));
    } catch {
      // best effort before terminating process
    }
  }
  if (bridgeProcess) {
    try {
      bridgeProcess.kill();
    } catch {
      // ignore
    }
    bridgeProcess = null;
  }
}

function stopLocalBridge(event) {
  if (isQuitting) return;
  isQuitting = true;
  if (event && typeof event.preventDefault === 'function') {
    event.preventDefault();
    void killExistingBridgeGracefully().finally(() => {
      app.exit(0);
    });
    return;
  }
  void killExistingBridgeGracefully();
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

  if (isDev && process.env.VITE_DEV_SERVER_URL) {
    void mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
}

ipcMain.handle('rasava:meta', () => ({
  appVersion: app.getVersion(),
  osInfo: `${os.type()} ${os.release()} (${os.arch()})`,
}));

ipcMain.handle('rasava:get-settings', () => readSettings());
ipcMain.handle('rasava:save-settings', (_event, next) => writeSettings(next || {}));
ipcMain.handle('rasava:bridge-state', () => bridgeState);
ipcMain.handle('rasava:restart-bridge', async () => {
  bridgeRestartAttempts = 0;
  try {
    await killExistingBridgeGracefully();
    await startLocalBridge();
    return { ok: true, state: bridgeState };
  } catch (err) {
    appendLog(`Bridge restart failed: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, state: bridgeState, error: 'Unable to restart the POS service. Please reopen the app.' };
  }
});
ipcMain.handle('rasava:export-diagnostics', async () => {
  if (!bridgePort || !bridgeToken) return { ok: false, error: 'POS service is still starting.' };
  try {
    const res = await fetch(`http://127.0.0.1:${bridgePort}/local/diagnostics`, {
      headers: { 'X-Bridge-Token': bridgeToken },
      signal: AbortSignal.timeout(10000),
    });
    const diag = await res.json();
    diag.electron = {
      app_version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      bridge_state: bridgeState,
      settings: readSettings(),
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

ipcMain.handle('rasava:bridge', async (_event, { method = 'GET', route, body, staffToken: explicitStaffToken }) => {
  if (!bridgePort || !bridgeToken) {
    return { ok: false, status: 503, error: { code: 'SERVICE_STARTING', message: 'POS service is starting. Please wait a moment.' } };
  }
  if (typeof route !== 'string' || !route.startsWith('/local/')) {
    return { ok: false, status: 400, error: { code: 'INVALID_REQUEST', message: 'Unsupported request.' } };
  }

  try {
    const reqHeaders = {
      'Content-Type': 'application/json',
      'X-Bridge-Token': bridgeToken,
    };
    const activeStaffToken = explicitStaffToken || staffToken;
    if (activeStaffToken) {
      reqHeaders['X-Staff-Token'] = activeStaffToken;
    }
    const res = await fetch(`http://127.0.0.1:${bridgePort}${route}`, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => null);
    if (
      route === '/local/staff/login' ||
      route === '/local/staff/switch' ||
      route === '/local/staff/restore'
    ) {
      if (res.ok && data?.token) {
        staffToken = data.token;
      } else if (!res.ok && route === '/local/staff/restore') {
        staffToken = null;
      }
    } else if (route === '/local/staff/logout') {
      staffToken = null;
    } else if (res.status === 401 && data?.error?.code === 'STAFF_SESSION_REQUIRED') {
      staffToken = null;
    }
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
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    appendLog(`Bridge IPC error (${method} ${route}): ${err instanceof Error ? err.message : String(err)}`);
    return {
      ok: false,
      status: isTimeout ? 504 : 502,
      error: {
        code: isTimeout ? 'REQUEST_TIMEOUT' : 'SERVICE_UNAVAILABLE',
        message: isTimeout
          ? 'The request took too long. Please try again.'
          : 'POS service is temporarily unavailable. Please wait a moment.',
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
      await startLocalBridge();
      createWindow();
    } catch (err) {
      console.error('Failed to boot Rasava Orbit:', err);
      app.quit();
    }
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('before-quit', (event) => stopLocalBridge(event));
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
