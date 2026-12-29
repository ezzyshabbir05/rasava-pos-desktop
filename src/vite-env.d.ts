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
}

export interface DesktopSettings {
  launchOnStartup: boolean;
  startInFullScreen: boolean;
}

export type BridgeLifecycleState = 'starting' | 'ready' | 'restarting' | 'failed';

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
        options?: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown; staffToken?: string },
      ) => Promise<BridgeResult<T>>;
      getWindowState: () => Promise<WindowState>;
      minimizeWindow: () => Promise<void>;
      toggleMaximizeWindow: () => Promise<boolean>;
      closeWindow: () => Promise<void>;
      onWindowStateChanged: (cb: (st: WindowState) => void) => () => void;
      getSettings: () => Promise<DesktopSettings>;
      saveSettings: (next: DesktopSettings) => Promise<DesktopSettings>;
      getBridgeState: () => Promise<BridgeLifecycleState>;
      restartBridge: () => Promise<{ ok: boolean; state: BridgeLifecycleState; error?: string }>;
      onBridgeStateChanged: (cb: (st: BridgeLifecycleState) => void) => () => void;
      onRealtimeEvent: (cb: (ev: { type: string; realtime_connected?: boolean; ts: number }) => void) => () => void;
      exportDiagnostics: () => Promise<{ ok: boolean; canceled?: boolean; filePath?: string; error?: string }>;
    };
  }
}
