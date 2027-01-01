import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Center } from '@astryxdesign/core/Center';
import { ClickableCard } from '@astryxdesign/core/ClickableCard';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { useToast } from '@astryxdesign/core/Toast';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { Heading, Text } from '@astryxdesign/core/Text';
import { LoginBackground } from './components/LoginBackground.tsx';
import { LogoLoading } from './components/LogoLoading.tsx';
import { MenuPage } from './components/MenuPage.tsx';
import { PairingGate } from './components/PairingGate.tsx';
import { PosShell } from './components/PosShell.tsx';
import { ReportsPage } from './components/ReportsPage.tsx';
import { SeatTableDialog } from './components/SeatTableDialog.tsx';
import { SettingsPage } from './components/SettingsPage.tsx';
import { SetupLinkedScreen } from './components/SetupLinkedScreen.tsx';
import { StaffLoginPage } from './components/StaffLoginPage.tsx';
import type { LocalDiningTable } from './components/TableCard.tsx';
import { TablesPage, type LocalFloorplanPayload } from './components/TablesPage.tsx';
import { TerminalLockScreen } from './components/TerminalLockScreen.tsx';
import { CustomersPage } from './components/pos/CustomersPage.tsx';
import { OrdersBillingPage } from './components/pos/OrdersBillingPage.tsx';
import { PosOrderWorkspace } from './components/pos/PosOrderWorkspace.tsx';
import { ReservationsPage } from './components/pos/ReservationsPage.tsx';
import { RunningKotsPage } from './components/pos/RunningKotsPage.tsx';
import { TableOrderActions, type TableActionRequest } from './components/pos/TableOrderActions.tsx';
import type {
  BackupInfo,
  LocalConfig,
  LocalStatus,
  PairingPollResult,
  PairingSessionInfo,
} from './lib/bridge-types.ts';
import {
  EMPTY_LOCAL_MENU,
  formatINR,
  makeDraftOrder,
  type CustomerDto,
  type LocalMenuPayload,
  type OrderDetail,
  type PosOverviewState,
  type TableSession,
} from './lib/pos-types.ts';
import { getChannelLabel, getOrderStatusDisplay } from './lib/presenters.ts';
import { formatUnixIST } from './lib/format.ts';
import {
  getPreferredLandingRoute,
  getRouteDisplayTitle,
  pickActiveTerminalProfile,
  readStoredTerminalProfileId,
  resolveDesktopCapabilities,
  writeStoredTerminalProfileId,
} from './lib/capabilities.ts';
import {
  firstAllowedRoute,
  isRouteAllowed,
  type StaffSession,
  type WorkspaceRouteId,
} from './lib/permissions.ts';
import type { BridgeLifecycleState, DesktopSettings, SecondaryTerminalConfig } from './vite-env.d.ts';

const ROUTE_TITLES: Record<WorkspaceRouteId, string> = {
  tables: 'Tables',
  orders: 'Orders & Billing',
  kots: 'Kitchen Orders',
  customers: 'Customers',
  reservations: 'Reservations',
  waitlist: 'Waitlist',
  menu: 'Menu',
  reports: 'Reports',
  settings: 'Settings',
};

const EMPTY_POS_STATE: PosOverviewState = {
  orders: [],
  table_sessions: [],
  running_kots_count: 0,
  outbox: { pending: 0, synced: 0, quarantined: 0 },
};

// sessionStorage keeps the opaque token across in-window reloads (Ctrl+R)
// while forcing a fresh staff login on every app restart.
const STAFF_SESSION_TOKEN_KEY = 'rasava_staff_session_token';

function saveStaffSessionToken(token: string | null) {
  try {
    if (token) sessionStorage.setItem(STAFF_SESSION_TOKEN_KEY, token);
    else sessionStorage.removeItem(STAFF_SESSION_TOKEN_KEY);
  } catch {
    // ignore storage errors
  }
}

function readStaffSessionToken(): string | null {
  try {
    return sessionStorage.getItem(STAFF_SESSION_TOKEN_KEY);
  } catch {
    return null;
  }
}

export default function App() {
  const toast = useToast();
  const electron = window.rasavaElectron;

  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [secondaryHostError, setSecondaryHostError] = useState<string | null>(null);
  const [status, setStatus] = useState<LocalStatus | null>(null);
  const [config, setConfig] = useState<LocalConfig | null>(null);
  const [terminalProfileId, setTerminalProfileId] = useState<string | null>(() =>
    readStoredTerminalProfileId(),
  );
  const activeTerminalProfile = pickActiveTerminalProfile(config, terminalProfileId);
  const capabilities = resolveDesktopCapabilities(config, activeTerminalProfile);
  const [menu, setMenu] = useState<LocalMenuPayload>(EMPTY_LOCAL_MENU);
  const [floorplan, setFloorplan] = useState<LocalFloorplanPayload>({ sections: [], tables: [] });
  const [posState, setPosState] = useState<PosOverviewState>(EMPTY_POS_STATE);
  const [customers, setCustomers] = useState<CustomerDto[]>([]);
  const [activeOrder, setActiveOrder] = useState<OrderDetail | null>(null);
  const activeOrderIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeOrderIdRef.current = activeOrder?.id ?? null;
  }, [activeOrder?.id]);
  const [seatDialogTable, setSeatDialogTable] = useState<LocalDiningTable | null>(null);
  const [pickOrderTable, setPickOrderTable] = useState<LocalDiningTable | null>(null);
  const [tableActionRequest, setTableActionRequest] = useState<TableActionRequest | null>(null);
  const [failedPrintJobs, setFailedPrintJobs] = useState(0);
  const [staffSession, setStaffSession] = useState<StaffSession | null>(null);
  const [route, setRoute] = useState<WorkspaceRouteId>('tables');
  const [orderReturnRoute, setOrderReturnRoute] = useState<WorkspaceRouteId>('orders');

  const [pairBusy, setPairBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [unlinkBusy, setUnlinkBusy] = useState(false);

  const [pairingSession, setPairingSession] = useState<PairingSessionInfo | null>(null);
  const [secondaryMaster, setSecondaryMaster] = useState<SecondaryTerminalConfig | null>(null);
  const [pendingLanQueue, setPendingLanQueue] = useState<Array<{
    id: string;
    device_name: string;
    ip: string;
    match_code: string;
    expires_at?: number;
  }>>([]);
  const [dismissedLanIds, setDismissedLanIds] = useState<Set<string>>(() => new Set());
  const [lanMatchCode, setLanMatchCode] = useState('');
  const [lanApproveError, setLanApproveError] = useState<string | null>(null);
  const [lanApproveBusy, setLanApproveBusy] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [pairingExpired, setPairingExpired] = useState(false);
  const [justLinked, setJustLinked] = useState(false);
  const [initialSyncError, setInitialSyncError] = useState<string | null>(null);
  const [lockCheckError, setLockCheckError] = useState<string | null>(null);
  const pairReqSeqRef = useRef(0);
  const isSecondaryRef = useRef(false);
  const canApproveLanRef = useRef(false);
  const [appVersion, setAppVersion] = useState('0.1.0');
  const [osInfo, setOsInfo] = useState('');
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [unlinkNeedsForce, setUnlinkNeedsForce] = useState<string | null>(null);
  const [bridgeState, setBridgeState] = useState<BridgeLifecycleState>('ready');
  const [settings, setSettings] = useState<DesktopSettings>({ launchOnStartup: false, startInFullScreen: false });

  useEffect(() => {
    isSecondaryRef.current = Boolean(secondaryMaster);
  }, [secondaryMaster]);

  useEffect(() => {
    canApproveLanRef.current = Boolean(
      !secondaryMaster &&
        staffSession &&
        (staffSession.is_owner_role || staffSession.permissions.includes('settings.manage')),
    );
  }, [secondaryMaster, staffSession]);

  const pendingLanReq = pendingLanQueue.find((r) => !dismissedLanIds.has(r.id)) ?? null;
  const activeLanReqId = pendingLanReq?.id ?? null;

  useEffect(() => {
    setLanMatchCode('');
    setLanApproveError(null);
  }, [activeLanReqId]);

  const clearLocalWorkspaceState = useCallback(() => {
    setConfig(null);
    setMenu(EMPTY_LOCAL_MENU);
    setFloorplan({ sections: [], tables: [] });
    setPosState(EMPTY_POS_STATE);
    setCustomers([]);
    setActiveOrder(null);
    setSeatDialogTable(null);
    setPickOrderTable(null);
    setTableActionRequest(null);
    setFailedPrintJobs(0);
    saveStaffSessionToken(null);
    setStaffSession(null);
    setPairingSession(null);
    setPairError(null);
    setPollError(null);
    setPairingExpired(false);
    setJustLinked(false);
    setInitialSyncError(null);
    setLockCheckError(null);
    setBootError(null);
    setSecondaryHostError(null);
    setPendingLanQueue([]);
    setDismissedLanIds(new Set());
    setLanMatchCode('');
    setLanApproveError(null);
    setConfirmUnlink(false);
    setConfirmDisconnect(false);
    setUnlinkNeedsForce(null);
  }, []);

  const fetchPendingLanRequests = useCallback(async () => {
    if (!electron || isSecondaryRef.current || !canApproveLanRef.current) return;
    const res = await electron.bridge<{
      pending_requests?: Array<{
        id: string;
        device_name: string;
        ip: string;
        match_code: string;
        expires_at?: number;
      }>;
    }>('/local/lan/status');
    if (res.ok && res.data?.pending_requests) {
      setPendingLanQueue(res.data.pending_requests);
    }
  }, [electron]);

  const loadAll = useCallback(async (): Promise<boolean> => {
    if (!electron) return false;
    try {
      const res = await electron.bridge<LocalStatus>('/local/status');
      if (!res.ok || !res.data) {
        const msg = res.error?.message || 'Unable to load terminal status.';
        if (isSecondaryRef.current) setSecondaryHostError(msg);
        else setBootError(msg);
        return false;
      }
      setBootError(null);
      setSecondaryHostError(null);
      setStatus(res.data);
      if (res.data.paired) {
        const hasStaff = Boolean(readStaffSessionToken());
        const [cfgRes, menuRes, floorRes, posRes, custRes, pjRes] = await Promise.all([
          electron.bridge<LocalConfig>('/local/config'),
          electron.bridge<LocalMenuPayload>('/local/menu'),
          electron.bridge<LocalFloorplanPayload>('/local/floorplan'),
          hasStaff ? electron.bridge<PosOverviewState>('/local/pos/state') : Promise.resolve(null),
          hasStaff ? electron.bridge<{ customers: CustomerDto[] }>('/local/customers') : Promise.resolve(null),
          hasStaff ? electron.bridge<{ failed_count: number }>('/local/print-jobs') : Promise.resolve(null),
        ]);
        if (cfgRes.ok && cfgRes.data) setConfig(cfgRes.data);
        if (menuRes.ok && menuRes.data) setMenu(menuRes.data);
        if (floorRes.ok && floorRes.data) setFloorplan(floorRes.data);
        if (posRes?.ok && posRes.data) setPosState(posRes.data);
        if (custRes?.ok && custRes.data) setCustomers(custRes.data.customers);
        if (pjRes?.ok && pjRes.data) setFailedPrintJobs(pjRes.data.failed_count);
      }
      return true;
    } catch {
      const msg = isSecondaryRef.current
        ? 'Could not reach the Host Terminal. Check that both devices are on the same Wi-Fi.'
        : 'Could not reach the local POS service.';
      if (isSecondaryRef.current) setSecondaryHostError(msg);
      else setBootError(msg);
      return false;
    }
  }, [electron]);

  useEffect(() => {
    (async () => {
      try {
        if (electron) {
          const [meta, st, bs, sec] = await Promise.all([
            electron.getMeta(),
            electron.getSettings(),
            electron.getBridgeState(),
            electron.getSecondaryTerminal(),
          ]);
          setAppVersion(meta.appVersion);
          setOsInfo(meta.osInfo);
          setSettings(st);
          setBridgeState(bs);
          setSecondaryMaster(sec);
          isSecondaryRef.current = Boolean(sec);
          const savedToken = readStaffSessionToken();
          if (savedToken) {
            const restored = await electron.bridge<StaffSession>('/local/staff/restore', {
              method: 'POST',
              body: { token: savedToken },
            });
            if (restored.ok && restored.data) {
              setStaffSession(restored.data);
              canApproveLanRef.current = Boolean(
                !sec &&
                  (restored.data.is_owner_role || restored.data.permissions.includes('settings.manage')),
              );
              setRoute((prev) =>
                isRouteAllowed(restored.data, prev) ? prev : firstAllowedRoute(restored.data) ?? 'tables',
              );
              if (!sec) void fetchPendingLanRequests();
            } else {
              saveStaffSessionToken(null);
            }
          }
          await loadAll();
        }
      } finally {
        setBooting(false);
      }
    })();
  }, [electron, loadAll, fetchPendingLanRequests]);

  useEffect(() => {
    if (!electron) return;
    const unsub = electron.onBridgeStateChanged((next) => {
      setBridgeState(next);
      if (next === 'ready') void loadAll();
    });
    const unsubRt = electron.onRealtimeEvent((ev) => {
      if (ev.type === 'OUTBOX_UPDATED' || ev.type === 'PRINT_QUEUE_UPDATED') {
        if (ev.type === 'PRINT_QUEUE_UPDATED' && readStaffSessionToken()) {
          void electron.bridge<{ failed_count: number }>('/local/print-jobs').then((r) => {
            if (r.ok && r.data) setFailedPrintJobs(r.data.failed_count);
          });
        }
        return;
      }
      if (ev.type === 'LAN_HOST_STATUS') {
        if (ev.reachable) {
          setSecondaryHostError(null);
          void loadAll();
        } else {
          setSecondaryHostError(ev.error || 'Could not reach the Host Terminal.');
        }
        return;
      }
      if (ev.type !== 'CLOCK_SKEW') {
        void loadAll();
      }
      if (ev.type === 'POS_UPDATED' || ev.type === 'SYNCED') {
        const oid = activeOrderIdRef.current;
        if (oid) {
          void electron.bridge<OrderDetail>(`/local/orders/${oid}`).then((r) => {
            if (r.ok && r.data && activeOrderIdRef.current === r.data.id) {
              setActiveOrder(r.data);
            }
          });
        }
      }
      if (ev.type === 'STATION_REVOKED') {
        saveStaffSessionToken(null);
        setStaffSession(null);
        setActiveOrder(null);
        toast({ type: 'error', body: 'This Host Terminal was revoked or transferred.' });
      }
      if (ev.type === 'LAN_DEVICE_REVOKED') {
        clearLocalWorkspaceState();
        setSecondaryMaster(null);
        setStatus(null);
        toast({ type: 'error', body: 'This Node Terminal was disconnected by the Host Terminal.' });
      }
      if (ev.type === 'LAN_PAIR_REQUESTED' && !isSecondaryRef.current && canApproveLanRef.current) {
        void fetchPendingLanRequests();
      }
      if (ev.type === 'STAFF_UPDATED' || ev.type === 'CONFIG_UPDATED') {
        const tok = readStaffSessionToken();
        if (tok) {
          void electron
            .bridge<StaffSession>('/local/staff/restore', { method: 'POST', body: { token: tok } })
            .then((restored) => {
              if (!restored.ok || !restored.data) {
                saveStaffSessionToken(null);
                setStaffSession(null);
                setActiveOrder(null);
                toast({ type: 'error', body: 'Your staff account was deactivated or updated. Sign in again.' });
                return;
              }
              setStaffSession(restored.data);
              setRoute((prev) => {
                if (isRouteAllowed(restored.data, prev)) return prev;
                setActiveOrder(null);
                return firstAllowedRoute(restored.data) ?? 'tables';
              });
            });
        }
      }
    });
    const unsubVer = electron.onVersionMismatch?.((ev) => {
      toast({
        type: 'error',
        body: ev.message || 'An app update is required for compatibility.',
      });
    });
    const handleOnline = () => {
      if (secondaryMaster) return;
      void electron.bridge<LocalStatus>('/local/sync', { method: 'POST' }).then(() => loadAll());
    };
    window.addEventListener('online', handleOnline);
    return () => {
      unsub();
      unsubRt();
      unsubVer?.();
      window.removeEventListener('online', handleOnline);
    };
  }, [electron, loadAll, secondaryMaster, clearLocalWorkspaceState, fetchPendingLanRequests, toast]);

  const handleStartPairing = useCallback(async () => {
    if (!electron) return;
    const seq = ++pairReqSeqRef.current;
    setPairError(null);
    setPollError(null);
    setPairingExpired(false);
    setPairBusy(true);
    try {
      const res = await electron.bridge<PairingSessionInfo>('/local/pairing/start', {
        method: 'POST',
        body: { os_info: osInfo, app_version: appVersion },
      });
      // Ignore stale response if user navigated back or restarted pairing while in flight.
      if (seq !== pairReqSeqRef.current) {
        if (res.ok && res.data) {
          void electron.bridge('/local/pairing/cancel', { method: 'POST' });
        }
        return;
      }
      if (!res.ok || !res.data) {
        setPairingSession(null);
        setPairError(res.error?.message || 'Could not reach Rasava Meridian to generate a link code.');
        return;
      }
      setPairingSession(res.data);
    } catch {
      if (seq === pairReqSeqRef.current) {
        setPairingSession(null);
        setPairError('Could not reach Rasava Meridian. Check your internet connection and try again.');
      }
    } finally {
      if (seq === pairReqSeqRef.current) {
        setPairBusy(false);
      }
    }
  }, [electron, osInfo, appVersion]);

  const handleCancelPairing = useCallback(async () => {
    pairReqSeqRef.current += 1;
    setPairingSession(null);
    setPairError(null);
    setPollError(null);
    setPairingExpired(false);
    setPairBusy(false);
    if (!electron) return;
    await electron.bridge('/local/pairing/cancel', { method: 'POST' });
  }, [electron]);

  const pollPairingOnce = useCallback(async () => {
    if (!electron || !pairingSession || status?.paired || pairingExpired) return;
    const seq = pairReqSeqRef.current;
    try {
      const res = await electron.bridge<PairingPollResult & Partial<LocalStatus>>('/local/pairing/poll', {
        method: 'POST',
      });
      if (seq !== pairReqSeqRef.current) return;
      if (!res.ok || !res.data) {
        setPollError(res.error?.message || 'Unable to reach Rasava Meridian. Retrying automatically…');
        return;
      }
      setPollError(null);
      if (res.data.status === 'APPROVED') {
        setPairingSession(null);
        setPairError(null);
        setPairingExpired(false);
        setLockCheckError(null);
        setInitialSyncError(res.data.initial_sync_error ?? null);
        setJustLinked(true);
        await loadAll();
        toast({
          type: 'info',
          body: `Linked as ${res.data.device?.device_code || 'Host Terminal'}`,
        });
      } else if (res.data.status === 'REJECTED') {
        setPairingSession(null);
        setPairError(res.data.reason || 'Link request was declined in Rasava Meridian.');
      } else if (res.data.status === 'EXPIRED') {
        setPairingExpired(true);
        setPollError(null);
      }
    } catch {
      if (seq === pairReqSeqRef.current) {
        setPollError('Network connection lost. Retrying automatically…');
      }
    }
  }, [electron, pairingSession, status?.paired, pairingExpired, loadAll, toast]);

  function handleSecondaryPaired(sec: SecondaryTerminalConfig) {
    clearLocalWorkspaceState();
    isSecondaryRef.current = true;
    setSecondaryMaster(sec);
    setStatus(null);
    toast({ type: 'info', body: `Connected to Host Terminal as ${sec.deviceName}.` });
    void loadAll();
  }

  async function handleSecondaryDisconnect() {
    if (!electron) return;
    await electron.lanDisconnect();
    isSecondaryRef.current = false;
    clearLocalWorkspaceState();
    setSecondaryMaster(null);
    setStatus(null);
    toast({ type: 'info', body: 'Disconnected from Host Terminal.' });
  }

  async function handleApprovePendingLan(approve: boolean) {
    if (!electron || !pendingLanReq) return;
    const reqId = pendingLanReq.id;
    const reqName = pendingLanReq.device_name;
    setLanApproveError(null);
    setLanApproveBusy(true);
    try {
      const action = approve ? 'approve' : 'reject';
      const res = await electron.bridge(`/local/lan/requests/${reqId}/${action}`, {
        method: 'POST',
        body: approve ? { match_code: lanMatchCode.trim() } : undefined,
      });
      if (!res.ok) {
        const msg = res.error?.message || `Could not ${action} terminal.`;
        if (approve) {
          setLanApproveError(msg);
          return;
        }
        toast({ type: 'error', body: msg });
      } else {
        toast({
          type: 'info',
          body: approve ? `Approved ${reqName}.` : `Rejected ${reqName}.`,
        });
      }
      setLanMatchCode('');
      setLanApproveError(null);
      setPendingLanQueue((prev) => prev.filter((r) => r.id !== reqId));
    } finally {
      setLanApproveBusy(false);
    }
  }

  // Poll Cloud every `poll_interval_secs` until approved, rejected, or expired (client or server).
  useEffect(() => {
    if (!electron || !pairingSession || status?.paired || pairingExpired) return;
    const intervalMs = Math.max(2000, (pairingSession.poll_interval_secs || 3) * 1000);
    const id = window.setInterval(() => {
      void pollPairingOnce();
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [electron, pairingSession, status?.paired, pairingExpired, pollPairingOnce]);

  async function handleSyncNow(forceFull = false) {
    if (!electron) return;
    setSyncBusy(true);
    try {
      const res = await electron.bridge<LocalStatus>('/local/sync', {
        method: 'POST',
        body: forceFull ? { force_full: true } : undefined,
      });
      if (!res.ok || !res.data) {
        const msg = res.error?.message || 'Sync failed';
        setLockCheckError(msg);
        if (justLinked) setInitialSyncError(msg);
        toast({ type: 'error', body: msg });
        return;
      }
      await loadAll();
      if (res.data.online === false) {
        const msg = res.data.sync_message || 'Offline — could not reach Rasava Meridian.';
        setLockCheckError(msg);
        if (justLinked) setInitialSyncError(msg);
      } else {
        setLockCheckError(null);
        setInitialSyncError(null);
      }
      toast({
        type: res.data.online === false ? 'error' : 'info',
        body: res.data.sync_message || 'Synced with Rasava Meridian',
      });
    } finally {
      setSyncBusy(false);
    }
  }

  async function handleBackupNow() {
    if (!electron) return;
    setBackupBusy(true);
    try {
      const res = await electron.bridge<{ backup: BackupInfo }>('/local/backup', { method: 'POST' });
      if (res.ok && res.data) {
        toast({ type: 'info', body: `Backup created: ${res.data.backup.file_name}` });
        await loadAll();
      }
    } finally {
      setBackupBusy(false);
    }
  }

  async function handleUnlink(forceOffline = false) {
    if (!electron) return;
    setUnlinkBusy(true);
    try {
      const res = await electron.bridge<LocalStatus>('/local/unlink', {
        method: 'POST',
        body: { force_offline: forceOffline },
      });
      if (!res.ok || !res.data) {
        if (res.error?.code === 'UNLINK_REQUIRES_ONLINE') setUnlinkNeedsForce(res.error.message);
        else toast({ type: 'error', body: res.error?.message || 'Unlink failed' });
        return;
      }
      setStatus(res.data);
      clearLocalWorkspaceState();
      toast({ type: 'info', body: 'Terminal unlinked.' });
    } finally {
      setUnlinkBusy(false);
    }
  }

  async function handleStartOrder(
    channel: string,
    table?: LocalDiningTable | null,
    session?: TableSession | null,
  ) {
    // Lazy order creation: open a local draft workspace; POST /local/orders fires on first item added.
    setOrderReturnRoute(route);
    setActiveOrder(
      makeDraftOrder({
        channel,
        table: table ? { id: table.id, table_code: table.table_code } : null,
        session: session ?? null,
        actorName: staffSession?.name || status?.device?.device_name || 'Cashier',
      }),
    );
    setRoute('orders');
  }

  async function handleSelectTable(table: LocalDiningTable) {
    const activeOrds = posState.orders.filter(
      (o) => o.table_id === table.id && ['OPEN', 'BILLED', 'HOLD'].includes(o.status),
    );
    if (activeOrds.length > 1) {
      setPickOrderTable(table);
      return;
    }
    if (activeOrds.length === 1) {
      await handleOpenOrder(activeOrds[0]!.id);
      return;
    }
    const existingSession = posState.table_sessions.find((s) => s.table_id === table.id);
    if (existingSession) {
      // Occupied (seated) table -> always open order punching screen directly.
      await handleStartOrder('DINE_IN', table, existingSession);
      return;
    }
    // Vacant table -> open optional guest name & mobile seating dialog.
    setSeatDialogTable(table);
  }

  async function handleReleaseTable(table: LocalDiningTable) {
    if (!electron) return;
    const res = await electron.bridge<{ ok: boolean }>(`/local/tables/${table.id}/release`, {
      method: 'POST',
    });
    if (!res.ok) {
      toast({ type: 'error', body: res.error?.message || 'Could not release table' });
      return;
    }
    toast({ type: 'info', body: `Table ${table.table_code} released.` });
    void loadAll();
  }

  async function handleOpenOrder(orderId: string) {
    if (!electron) return;
    const res = await electron.bridge<OrderDetail>(`/local/orders/${orderId}`);
    if (!res.ok || !res.data) {
      toast({ type: 'error', body: res.error?.message || 'Could not load order' });
      return;
    }
    setOrderReturnRoute(route);
    setActiveOrder(res.data);
    setRoute('orders');
  }

  async function handleLogoutStaff() {
    if (electron && staffSession) {
      await electron.bridge('/local/staff/logout', { method: 'POST', body: { token: staffSession.token } });
    }
    setActiveOrder(null);
    setSeatDialogTable(null);
    setPickOrderTable(null);
    setTableActionRequest(null);
    saveStaffSessionToken(null);
    setStaffSession(null);
  }

  if (booting) {
    return (
      <LoginBackground>
        <Center axis="both" height="100%">
          <LogoLoading label="Starting Rasava Orbit..." />
        </Center>
      </LoginBackground>
    );
  }

  if (!electron) {
    return (
      <Center axis="both" height="100%">
        <Card padding={6}>
          <Heading level={4}>Rasava Orbit</Heading>
          <Text color="secondary">Open this screen from the installed desktop application.</Text>
        </Card>
      </Center>
    );
  }

  const isSecondary = Boolean(secondaryMaster);
  const canApproveLan = Boolean(
    !isSecondary &&
      staffSession &&
      (staffSession.is_owner_role || staffSession.permissions.includes('settings.manage')),
  );

  if (!status?.paired && !isSecondary && bootError) {
    return (
      <LoginBackground>
        <Center axis="both" padding={6} height="100%">
          <Card padding={6} maxWidth={460} width="100%" elevation="low">
            <VStack gap={4} width="100%">
              <VStack gap={1}>
                <Heading level={3} weight="bold">
                  Could not load terminal status
                </Heading>
                <Text color="secondary">
                  Rasava Orbit could not check whether this computer is already linked. Try again before setting up from scratch.
                </Text>
              </VStack>
              <Banner status="error" container="card" title="Startup check failed" description={bootError} />
              <HStack gap={2} justify="end" width="100%">
                <Button
                  label="Restart Local Service"
                  variant="secondary"
                  onClick={() => void electron.restartBridge()}
                />
                <Button
                  label="Retry"
                  variant="primary"
                  onClick={() => void loadAll()}
                />
              </HStack>
            </VStack>
          </Card>
        </Center>
      </LoginBackground>
    );
  }

  if (!status?.paired && !isSecondary) {
    return (
      <PairingGate
        session={pairingSession}
        pairError={pairError}
        pollError={pollError}
        pairBusy={pairBusy}
        bridgeState={bridgeState}
        onStartPairing={() => void handleStartPairing()}
        onCancelPairing={() => void handleCancelPairing()}
        onRetryPoll={() => void pollPairingOnce()}
        onPairingExpired={() => {
          setPairingExpired(true);
          setPollError(null);
        }}
        onRestartBridge={() => void electron.restartBridge()}
        onSecondaryPaired={handleSecondaryPaired}
      />
    );
  }

  if (!status?.paired) {
    return (
      <LoginBackground>
        <Center axis="both" padding={6} height="100%">
          <Card padding={6} maxWidth={460} width="100%" elevation="low">
            <VStack gap={4} width="100%" hAlign="center">
              <LogoLoading
                label={`Connecting to ${secondaryMaster?.outletName || 'Host Terminal'}...`}
              />
              {secondaryMaster?.baseUrl && (
                <Text type="supporting" color="secondary">
                  {secondaryMaster.deviceName} · {secondaryMaster.baseUrl}
                </Text>
              )}
              {secondaryHostError && (
                <Banner
                  status="warning"
                  container="card"
                  title="Host Terminal unreachable"
                  description={secondaryHostError}
                />
              )}
              <HStack gap={2} justify="center" wrap="wrap" width="100%">
                <Button
                  label="Retry Connection"
                  variant="primary"
                  size="sm"
                  onClick={() => void loadAll()}
                />
                <Button
                  label="Disconnect"
                  variant="secondary"
                  size="sm"
                  onClick={() => void handleSecondaryDisconnect()}
                />
              </HStack>
            </VStack>
          </Card>
        </Center>
      </LoginBackground>
    );
  }

  const outlet = status.outlet;
  const device = status.device;
  const lic = status.license;
  if (!outlet || !device || !lic) {
    return (
      <LoginBackground>
        <Center axis="both" padding={6} height="100%">
          <Card padding={6} maxWidth={460} width="100%" elevation="low">
            <VStack gap={4} width="100%">
              <Heading level={3} weight="bold">Incomplete terminal data</Heading>
              <Text color="secondary">
                Terminal metadata was incomplete. Retry loading or restart the local service.
              </Text>
              <HStack gap={2} justify="end" width="100%">
                <Button label="Retry" variant="primary" onClick={() => void loadAll()} />
              </HStack>
            </VStack>
          </Card>
        </Center>
      </LoginBackground>
    );
  }
  const actorName = staffSession?.name || device.device_name;
  const isLocked = [
    'EXPIRED_LOCK',
    'SUSPENDED',
    'CANCELLED',
    'PENDING_ACTIVATION',
    'REVOKED',
    'CLOCK_TAMPER_LOCK',
    'TAMPERED_LOCK',
  ].includes(status.license_state);

  const disconnectDialog = (
    <AlertDialog
      isOpen={confirmDisconnect}
      onOpenChange={(open) => setConfirmDisconnect(open)}
      title="Disconnect from Host Terminal?"
      description={`This Node Terminal will disconnect from ${outlet.trade_name} and return to setup. No outlet data is deleted on the Host Terminal.`}
      cancelLabel="Cancel"
      actionLabel="Disconnect"
      actionVariant="destructive"
      onAction={() => void handleSecondaryDisconnect()}
    />
  );

  const unlinkDialog = unlinkNeedsForce ? (
    <Dialog
      isOpen={confirmUnlink}
      onOpenChange={(open) => {
        setConfirmUnlink(open);
        if (!open) setUnlinkNeedsForce(null);
      }}
      width={440}
      purpose="form"
    >
      <Layout
        header={
          <DialogHeader
            title="Unlink while offline?"
            subtitle="Rasava Meridian could not be reached to release this computer cleanly."
            onOpenChange={(open) => {
              setConfirmUnlink(open);
              if (!open) setUnlinkNeedsForce(null);
            }}
          />
        }
        content={
          <LayoutContent>
            <Banner status="warning" title="Manual release required" description={unlinkNeedsForce} />
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack gap={2} hAlign="end">
              <Button label="Cancel" variant="secondary" onClick={() => setConfirmUnlink(false)} />
              <Button
                label="Unlink Anyway"
                variant="destructive"
                isLoading={unlinkBusy}
                clickAction={() => handleUnlink(true)}
              />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  ) : (
    <AlertDialog
      isOpen={confirmUnlink}
      onOpenChange={(open) => {
        setConfirmUnlink(open);
        if (!open) setUnlinkNeedsForce(null);
      }}
      title="Unlink this computer?"
      description={`This computer will disconnect from ${outlet.trade_name} and return to setup. You can link it again anytime.`}
      cancelLabel="Cancel"
      actionLabel="Unlink Computer"
      actionVariant="destructive"
      isActionLoading={unlinkBusy}
      onAction={() => handleUnlink(false)}
    />
  );

  if (isLocked) {
    return (
      <>
        <TerminalLockScreen
          outletName={outlet.trade_name}
          deviceCode={device.device_code}
          licenseState={status.license_state}
          revokedReason={status.revoked_reason}
          lastCloudSyncUtc={lic.last_cloud_sync_utc}
          checkError={lockCheckError}
          syncBusy={syncBusy}
          onCheckOnline={() => void handleSyncNow(false)}
          onOpenUnlink={() => (isSecondary ? setConfirmDisconnect(true) : setConfirmUnlink(true))}
        />
        {isSecondary ? disconnectDialog : unlinkDialog}
      </>
    );
  }

  const staffCount = status.staff_count ?? 0;
  const menuCount = status.menu_count ?? menu.items.length;

  if (justLinked) {
    return (
      <SetupLinkedScreen
        outletName={outlet.trade_name}
        deviceCode={device.device_code}
        staffCount={staffCount}
        menuCount={menuCount}
        initialSyncError={initialSyncError}
        syncBusy={syncBusy}
        onRetrySync={() => void handleSyncNow(true)}
        onContinue={() => setJustLinked(false)}
      />
    );
  }

  const effectiveSyncState: 'LIVE' | 'ONLINE' | 'ERROR' | 'OFFLINE' =
    status.sync_state ?? (status.realtime_connected ? 'LIVE' : status.cloud_reachable ? 'ONLINE' : 'OFFLINE');

  if (!staffSession) {
    return (
      <>
        <StaffLoginPage
          outletName={outlet.trade_name}
          deviceCode={device.device_code}
          isSecondary={isSecondary}
          hostBaseUrl={secondaryMaster?.baseUrl}
          staffCount={staffCount}
          syncState={effectiveSyncState}
          bridgeState={bridgeState}
          onRestartBridge={() => void electron.restartBridge()}
          onSynced={() => void loadAll()}
          onOpenTerminalReset={() => (isSecondary ? setConfirmDisconnect(true) : setConfirmUnlink(true))}
          onLoggedIn={(sess) => {
            saveStaffSessionToken(sess.token);
            setStaffSession(sess);
            setActiveOrder(null);
            setRoute(getPreferredLandingRoute(sess, capabilities));
            void loadAll();
            if (!isSecondary && (sess.is_owner_role || sess.permissions.includes('settings.manage'))) {
              canApproveLanRef.current = true;
              void fetchPendingLanRequests();
            }
          }}
        />
        {isSecondary ? disconnectDialog : unlinkDialog}
      </>
    );
  }

  const currentPageTitle =
    route === 'orders' && activeOrder
      ? activeOrder.table_code
        ? `Table ${activeOrder.table_code} · ${activeOrder.order_number}`
        : `${getChannelLabel(activeOrder.order_channel_code)} · ${activeOrder.order_number}`
      : getRouteDisplayTitle(route, ROUTE_TITLES[route], capabilities);

  return (
    <PosShell
      outletName={outlet.trade_name}
      deviceCode={device.device_code}
      deviceName={device.device_name}
      isSecondary={isSecondary}
      session={staffSession}
      syncState={effectiveSyncState}
      lastSyncError={status.last_sync_error}
      bridgeState={bridgeState}
      clockSkewSecs={status.clock_skew_secs ?? 0}
      licenseState={status.license_state}
      graceDesc={`Expired on ${formatUnixIST(lic.valid_until_utc)}. Grace ends ${formatUnixIST(lic.grace_until_utc)}.`}
      activeRoute={route}
      pageTitle={currentPageTitle}
      syncBusy={syncBusy}
      openOrdersCount={posState.orders.filter((o) => ['OPEN', 'BILLED', 'HOLD'].includes(o.status)).length}
      runningKotsCount={posState.running_kots_count}
      failedPrintJobsCount={failedPrintJobs}
      capabilities={capabilities}
      orderChannels={config?.order_channels}
      appUpdateStatus={status.app_update?.status ?? 'OK'}
      appUpdateLatestVersion={status.app_update?.latest_version}
      appUpdateDownloadUrl={status.app_update?.download_url}
      onCheckUpdate={async () => {
        const res = await electron.checkForUpdates?.();
        if (!res) return;
        if (res.status === 'AVAILABLE') {
          toast({ type: 'info', body: `Downloading update v${res.latestVersion}…` });
          const dl = await electron.downloadUpdate?.();
          if (dl?.ok) {
            await electron.installUpdate?.();
          } else {
            toast({ type: 'error', body: dl?.error || 'Could not download update.' });
          }
        } else if (res.status === 'DEV_MODE') {
          toast({ type: 'info', body: `Running dev build v${res.currentVersion}` });
        } else if (res.status === 'UP_TO_DATE') {
          toast({ type: 'info', body: `Up to date (v${res.currentVersion})` });
        } else {
          toast({ type: 'error', body: res.error || 'Update check unavailable.' });
        }
      }}
      onRetryPrintJobs={async () => {
        await electron.bridge('/local/print-jobs/retry', { method: 'POST' });
        void loadAll();
      }}
      onDismissPrintJobs={async () => {
        await electron.bridge('/local/print-jobs/dismiss', { method: 'POST' });
        void loadAll();
      }}
      onSelectRoute={(next) => {
        setActiveOrder(null);
        setRoute(next);
      }}
      onNewOrder={(channel) => void handleStartOrder(channel)}
      onSyncNow={() => void handleSyncNow(false)}
      onRestartBridge={() => void electron.restartBridge()}
      onOpenUnlink={() => (isSecondary ? setConfirmDisconnect(true) : setConfirmUnlink(true))}
      onSessionChanged={(next) => {
        saveStaffSessionToken(next.token);
        setStaffSession(next);
        if (!isRouteAllowed(next, route)) {
          setActiveOrder(null);
          setRoute(firstAllowedRoute(next) ?? 'tables');
        }
      }}
      onLoggedOut={() => void handleLogoutStaff()}
    >
      {route === 'orders' && activeOrder ? (
        <PosOrderWorkspace
          order={activeOrder}
          menu={menu}
          floorplan={floorplan}
          customers={customers}
          paymentMethods={config?.payment_methods}
          discounts={config?.discounts}
          cookingPresets={(config?.cooking_instructions ?? []).map((p) => p.text)}
          actorName={actorName}
          outletName={outlet.trade_name}
          gstin={outlet.gstin}
          session={staffSession}
          onOrderUpdated={(next) => {
            setActiveOrder(next);
            void loadAll();
          }}
          onMenuChanged={() => void loadAll()}
          onBack={() => {
            setActiveOrder(null);
            setRoute(orderReturnRoute);
            void loadAll();
          }}
        />
      ) : (
        <Layout
          height="fill"
          content={
            <LayoutContent padding={5}>
              <ErrorBoundary scope="section" resetKey={route}>
            {route === 'settings' && (
              <SettingsPage
                status={status}
                config={config}
                settings={settings}
                isSecondary={isSecondary}
                secondaryMaster={secondaryMaster}
                selectedTerminalProfileId={terminalProfileId}
                onSelectTerminalProfile={(id) => {
                  writeStoredTerminalProfileId(id);
                  setTerminalProfileId(id);
                }}
                syncBusy={syncBusy}
                backupBusy={backupBusy}
                onRefreshData={() => void handleSyncNow(true)}
                onBackupNow={() => void handleBackupNow()}
                onExportDiagnostics={() => {
                  void electron.exportDiagnostics().then((r) => {
                    if (r.ok) toast({ type: 'info', body: 'Diagnostics exported.' });
                  });
                }}
                onDisconnectMaster={() => void handleSecondaryDisconnect()}
                onSaveSettings={(next) => {
                  void electron.saveSettings(next).then(setSettings);
                }}
                onChanged={() => void loadAll()}
              />
            )}

            {route === 'tables' && (
              <TablesPage
                floorplan={floorplan}
                orders={posState.orders}
                tableSessions={posState.table_sessions}
                onSelectTable={(t) => void handleSelectTable(t)}
                onEditGuest={(t) => setSeatDialogTable(t)}
                onReleaseTable={(t) => void handleReleaseTable(t)}
                onMoveTable={(t) => setTableActionRequest({ kind: 'move', table: t })}
                onMergeTransfer={(t) => setTableActionRequest({ kind: 'merge_transfer', table: t })}
                onSplitOrder={(t) => setTableActionRequest({ kind: 'split', table: t })}
                onManageCharges={(t) => setTableActionRequest({ kind: 'charges', table: t })}
                onPrintEstimate={(t) => setTableActionRequest({ kind: 'estimate', table: t })}
                onSettleBill={(t) => setTableActionRequest({ kind: 'settle', table: t })}
                onReopenOrder={(t) => setTableActionRequest({ kind: 'reopen', table: t })}
              />
            )}

            {route === 'orders' && !activeOrder && (
              <OrdersBillingPage
                orders={posState.orders}
                customers={customers}
                paymentMethods={config?.payment_methods}
                actorName={actorName}
                outletName={outlet.trade_name}
                gstin={outlet.gstin}
                session={staffSession}
                onOpenOrder={(id) => void handleOpenOrder(id)}
                onNewChannelOrder={(ch) => void handleStartOrder(ch)}
                onRefresh={() => void loadAll()}
              />
            )}

            {route === 'kots' && (
              <RunningKotsPage
                kitchenStations={config?.kitchen_stations ?? []}
                warningMinutes={capabilities.kdsWarningMinutes}
                overdueMinutes={capabilities.kdsOverdueMinutes}
                onChanged={() => void loadAll()}
              />
            )}
            {route === 'customers' && (
              <CustomersPage
                customers={customers}
                actorName={actorName}
                onChanged={() => void loadAll()}
              />
            )}
            {route === 'reservations' && <ReservationsPage mode="reservations" />}
            {route === 'waitlist' && <ReservationsPage mode="waitlist" />}
            {route === 'menu' && (
              <MenuPage
                menu={menu}
                actorName={actorName}
                onToggleAvailability={async (itemId, nextAvail, autoTurnOnAt) => {
                  const res = await electron.bridge<{ synced_cloud: boolean }>(
                    `/local/menu/${itemId}/availability`,
                    { method: 'POST', body: { is_available: nextAvail, auto_turn_on_at: autoTurnOnAt ?? null } },
                  );
                  if (!res.ok) throw new Error(res.error?.message || 'Unable to update availability.');
                  await loadAll();
                  toast({
                    type: 'info',
                    body: nextAvail ? 'Marked available.' : 'Marked unavailable.',
                  });
                }}
              />
            )}
            {route === 'reports' && (
              <ReportsPage
                actorName={actorName}
                onChanged={() => void loadAll()}
              />
            )}
              </ErrorBoundary>
          </LayoutContent>
        }
      />
      )}

      <SeatTableDialog
        table={seatDialogTable}
        session={
          seatDialogTable
            ? posState.table_sessions.find((s) => s.table_id === seatDialogTable.id) ?? null
            : null
        }
        customers={customers}
        onClose={() => setSeatDialogTable(null)}
        onSeated={() => {
          setSeatDialogTable(null);
          void loadAll();
          toast({ type: 'info', body: 'Guests seated on table.' });
        }}
        onSeatAndOrder={(table, sess) => {
          setSeatDialogTable(null);
          void loadAll();
          void handleStartOrder('DINE_IN', table, sess);
        }}
        onReleased={() => {
          setSeatDialogTable(null);
          void loadAll();
          toast({ type: 'info', body: 'Table released.' });
        }}
      />

      <TableOrderActions
        request={tableActionRequest}
        floorplan={floorplan}
        menu={menu}
        orders={posState.orders}
        tableSessions={posState.table_sessions}
        customers={customers}
        paymentMethods={config?.payment_methods}
        actorName={actorName}
        session={staffSession}
        onClearRequest={() => setTableActionRequest(null)}
        onOpenOrder={(id) => void handleOpenOrder(id)}
        onChanged={() => void loadAll()}
      />

      <Dialog
        isOpen={Boolean(pickOrderTable)}
        onOpenChange={(open) => !open && setPickOrderTable(null)}
        width={420}
        purpose="form"
      >
        <Layout
          header={
            <DialogHeader
              title={pickOrderTable ? `Table ${pickOrderTable.table_code} — Active Orders` : 'Active Orders'}
              subtitle="Select an order to open."
              onOpenChange={(open) => !open && setPickOrderTable(null)}
            />
          }
          content={
            <LayoutContent>
              <VStack gap={2} width="100%">
                {pickOrderTable &&
                  posState.orders
                    .filter((o) => o.table_id === pickOrderTable.id && ['OPEN', 'BILLED', 'HOLD'].includes(o.status))
                    .map((ord) => {
                      const st = getOrderStatusDisplay(ord.status);
                      return (
                        <ClickableCard
                          key={ord.id}
                          label={`Open ${ord.order_number}`}
                          padding={3}
                          width="100%"
                          variant="muted"
                          elevation="none"
                          onClick={() => {
                            setPickOrderTable(null);
                            void handleOpenOrder(ord.id);
                          }}
                        >
                          <HStack justify="between" vAlign="center" width="100%">
                            <VStack gap={0.5}>
                              <Text weight="semibold" size="sm">{ord.order_number}</Text>
                              <Text type="supporting" size="xsm" color="secondary">
                                {ord.guest_name || 'Walk-in guest'} · {st.label}
                              </Text>
                            </VStack>
                            <Text weight="bold" size="sm" hasTabularNumbers>
                              {formatINR(ord.subtotal_minor)}
                            </Text>
                          </HStack>
                        </ClickableCard>
                      );
                    })}
              </VStack>
            </LayoutContent>
          }
          footer={
            <LayoutFooter>
              <HStack gap={2} hAlign="end">
                <Button label="Cancel" variant="secondary" onClick={() => setPickOrderTable(null)} />
              </HStack>
            </LayoutFooter>
          }
        />
      </Dialog>

      {isSecondary ? disconnectDialog : unlinkDialog}

      {canApproveLan && pendingLanReq && (
        <Dialog
          isOpen
          width={440}
          purpose="form"
          onOpenChange={(open) => {
            // Dismissing the prompt keeps the request pending in Settings instead of silently rejecting it.
            if (!open && !lanApproveBusy) {
              setDismissedLanIds((prev) => {
                const next = new Set(prev);
                next.add(pendingLanReq.id);
                return next;
              });
            }
          }}
        >
          <Layout
            header={
              <DialogHeader
                title={`Approve "${pendingLanReq.device_name}"?`}
                subtitle={`Request from ${pendingLanReq.ip}`}
                onOpenChange={(open) => {
                  if (!open && !lanApproveBusy) {
                    setDismissedLanIds((prev) => {
                      const next = new Set(prev);
                      next.add(pendingLanReq.id);
                      return next;
                    });
                  }
                }}
              />
            }
            content={
              <LayoutContent>
                <VStack gap={3} width="100%">
                  <Text color="secondary">
                    A Node Terminal is requesting access to this outlet. Enter the 4-digit match code shown on its screen to approve.
                  </Text>
                  {lanApproveError && (
                    <Banner status="error" container="card" title="Approval failed" description={lanApproveError} />
                  )}
                  <TextInput
                    label="4-digit match code"
                    placeholder="0000"
                    value={lanMatchCode}
                    onChange={(val) => {
                      setLanMatchCode(String(val).replace(/\D/g, '').slice(0, 4));
                      setLanApproveError(null);
                    }}
                    inputMode="numeric"
                    hasAutoFocus
                    width="100%"
                  />
                </VStack>
              </LayoutContent>
            }
            footer={
              <LayoutFooter>
                <HStack gap={2} hAlign="end" width="100%">
                  <Button
                    label="Reject"
                    variant="ghost"
                    isDisabled={lanApproveBusy}
                    onClick={() => void handleApprovePendingLan(false)}
                  />
                  <Button
                    label="Approve Terminal"
                    variant="primary"
                    isLoading={lanApproveBusy}
                    isDisabled={lanMatchCode.trim().length !== 4}
                    onClick={() => void handleApprovePendingLan(true)}
                  />
                </HStack>
              </LayoutFooter>
            }
          />
        </Dialog>
      )}
    </PosShell>
  );
}
