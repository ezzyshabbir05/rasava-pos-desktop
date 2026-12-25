const { app, BrowserWindow, ipcMain, Menu, screen } = require('electron');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_API_URL = process.env.RASAVA_API_URL || 'https://api.rasava.in';
const isDev = !app.isPackaged;

let bridgeProcess = null;
let bridgePort = null;
let bridgeToken = null;
let mainWindow = null;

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
  const binName = process.platform === 'win32' ? 'rasava-local-bridge.exe' : 'rasava-local-bridge';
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
  bridgePort = await findFreePort();
  bridgeToken = crypto.randomBytes(32).toString('hex');
  const dataDir = path.join(app.getPath('userData'), 'local-db');
  const binary = resolveBridgeBinary();

  bridgeProcess = spawn(
    binary,
    [
      '--port', String(bridgePort),
      '--token', bridgeToken,
      '--data-dir', dataDir,
      '--api-url', DEFAULT_API_URL,
    ],
    { stdio: isDev ? 'inherit' : 'ignore', windowsHide: true },
  );

  bridgeProcess.on('exit', (code) => {
    bridgeProcess = null;
    if (code !== 0 && code !== null) {
      console.error(`rasava-local-bridge exited with code ${code}`);
    }
  });

  await waitForHealth(bridgePort);
}

function stopLocalBridge() {
  if (bridgeProcess) {
    try {
      bridgeProcess.kill();
    } catch {
      // ignore
    }
    bridgeProcess = null;
  }
}

function installAppMenu() {
  const menu = Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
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

  if (winState.isMaximized) mainWindow.maximize();
  if (winState.isFullScreen) mainWindow.setFullScreen(true);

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
  defaultDeviceName: os.hostname() || 'POS-Counter-1',
  defaultApiUrl: DEFAULT_API_URL,
}));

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

ipcMain.handle('rasava:bridge', async (_event, { method = 'GET', route, body }) => {
  if (!bridgePort || !bridgeToken) {
    return { ok: false, status: 503, error: { code: 'BRIDGE_NOT_READY', message: 'Local bridge is starting...' } };
  }
  if (typeof route !== 'string' || !route.startsWith('/local/')) {
    return { ok: false, status: 400, error: { code: 'INVALID_ROUTE', message: 'Disallowed local route' } };
  }

  try {
    const res = await fetch(`http://127.0.0.1:${bridgePort}${route}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Token': bridgeToken,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: data?.error || { code: 'BRIDGE_ERROR', message: `Bridge error (${res.status})` },
      };
    }
    return { ok: true, status: res.status, data };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: { code: 'BRIDGE_UNREACHABLE', message: err instanceof Error ? err.message : 'Local bridge unreachable' },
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

app.on('before-quit', stopLocalBridge);
app.on('window-all-closed', () => {
  stopLocalBridge();
  if (process.platform !== 'darwin') app.quit();
});
