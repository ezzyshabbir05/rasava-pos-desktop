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

export interface SecondaryTerminalConfig {
  baseUrl: string;
  lanToken: string;
  deviceName: string;
  outletCode?: string;
  outletName?: string;
  stationCode?: string;
}

export interface DesktopSettings {
  launchOnStartup: boolean;
  startInFullScreen: boolean;
  secondaryTerminal?: SecondaryTerminalConfig | null;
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
      getSecondaryTerminal: () => Promise<SecondaryTerminalConfig | null>;
      lanDiscover: () => Promise<{ ok: boolean; masters: Array<{ instance_name: string; base_url: string; ip: string; port: number; outlet_code: string; outlet_name: string; station_code: string; version: string }> }>;
      lanHealth: (baseUrl: string) => Promise<{ ok: boolean; baseUrl?: string; data?: { outlet_name?: string; station_code?: string; outlet_code?: string }; error?: string }>;
      lanPairRequest: (payload: { baseUrl: string; deviceName: string }) => Promise<{ ok: boolean; baseUrl?: string; data?: { request_id: string; poll_secret: string; match_code: string; device_name: string; outlet_name?: string; station_code?: string }; error?: string }>;
      lanPairPoll: (payload: { baseUrl: string; requestId: string; pollSecret: string }) => Promise<{ ok: boolean; status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED'; match_code?: string; secondaryTerminal?: SecondaryTerminalConfig }>;
      lanDisconnect: () => Promise<{ ok: boolean }>;
      getBridgeState: () => Promise<BridgeLifecycleState>;
      restartBridge: () => Promise<{ ok: boolean; state: BridgeLifecycleState; error?: string }>;
      onBridgeStateChanged: (cb: (st: BridgeLifecycleState) => void) => () => void;
      onRealtimeEvent: (cb: (ev: { type: string; client_id?: string; realtime_connected?: boolean; ts: number }) => void) => () => void;
      exportDiagnostics: () => Promise<{ ok: boolean; canceled?: boolean; filePath?: string; error?: string }>;
    };
  }
}
