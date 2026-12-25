/// <reference types="vite/client" />

export interface BridgeResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: { code: string; message: string };
}

export interface DesktopMeta {
  appVersion: string;
  osInfo: string;
  defaultDeviceName: string;
  defaultApiUrl: string;
}

export interface WindowState {
  isFullScreen: boolean;
  isMaximized: boolean;
}

declare global {
  interface Window {
    rasavaElectron?: {
      getMeta: () => Promise<DesktopMeta>;
      bridge: <T = unknown>(
        route: string,
        options?: { method?: 'GET' | 'POST'; body?: unknown },
      ) => Promise<BridgeResult<T>>;
      getWindowState: () => Promise<WindowState>;
      minimizeWindow: () => Promise<void>;
      toggleMaximizeWindow: () => Promise<boolean>;
      closeWindow: () => Promise<void>;
      onWindowStateChanged: (cb: (st: WindowState) => void) => () => void;
    };
  }
}
