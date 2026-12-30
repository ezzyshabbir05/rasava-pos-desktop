const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rasavaElectron', {
  getMeta: () => ipcRenderer.invoke('rasava:meta'),
  bridge: (route, options = {}) =>
    ipcRenderer.invoke('rasava:bridge', {
      route,
      method: options.method || 'GET',
      body: options.body,
      staffToken: options.staffToken,
    }),
  getWindowState: () => ipcRenderer.invoke('rasava:window-state'),
  minimizeWindow: () => ipcRenderer.invoke('rasava:window-minimize'),
  toggleMaximizeWindow: () => ipcRenderer.invoke('rasava:window-toggle-maximize'),
  closeWindow: () => ipcRenderer.invoke('rasava:window-close'),
  onWindowStateChanged: (cb) => {
    const listener = (_e, st) => cb(st);
    ipcRenderer.on('rasava:window-state', listener);
    return () => ipcRenderer.removeListener('rasava:window-state', listener);
  },
  getSettings: () => ipcRenderer.invoke('rasava:get-settings'),
  saveSettings: (next) => ipcRenderer.invoke('rasava:save-settings', next),
  getSecondaryTerminal: () => ipcRenderer.invoke('rasava:get-secondary'),
  lanDiscover: () => ipcRenderer.invoke('rasava:lan-discover'),
  lanHealth: (baseUrl) => ipcRenderer.invoke('rasava:lan-health', baseUrl),
  lanPairRequest: (payload) => ipcRenderer.invoke('rasava:lan-pair-request', payload),
  lanPairPoll: (payload) => ipcRenderer.invoke('rasava:lan-pair-poll', payload),
  lanDisconnect: () => ipcRenderer.invoke('rasava:lan-disconnect'),
  getBridgeState: () => ipcRenderer.invoke('rasava:bridge-state'),
  restartBridge: () => ipcRenderer.invoke('rasava:restart-bridge'),
  onBridgeStateChanged: (cb) => {
    const listener = (_e, st) => cb(st);
    ipcRenderer.on('rasava:bridge-state', listener);
    return () => ipcRenderer.removeListener('rasava:bridge-state', listener);
  },
  onRealtimeEvent: (cb) => {
    const listener = (_e, ev) => cb(ev);
    ipcRenderer.on('rasava:realtime-event', listener);
    return () => ipcRenderer.removeListener('rasava:realtime-event', listener);
  },
  onVersionMismatch: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('rasava:version-mismatch', listener);
    return () => ipcRenderer.removeListener('rasava:version-mismatch', listener);
  },
  checkForUpdates: () => ipcRenderer.invoke('rasava:update-check'),
  downloadUpdate: () => ipcRenderer.invoke('rasava:update-download'),
  installUpdate: () => ipcRenderer.invoke('rasava:update-install'),
  exportDiagnostics: () => ipcRenderer.invoke('rasava:export-diagnostics'),
});
