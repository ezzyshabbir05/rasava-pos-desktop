const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rasavaElectron', {
  getMeta: () => ipcRenderer.invoke('rasava:meta'),
  bridge: (route, options = {}) =>
    ipcRenderer.invoke('rasava:bridge', {
      route,
      method: options.method || 'GET',
      body: options.body,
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
});
