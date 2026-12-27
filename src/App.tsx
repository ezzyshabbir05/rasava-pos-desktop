import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Center } from '@astryxdesign/core/Center';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, Layout, LayoutContent, VStack } from '@astryxdesign/core/Layout';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { Token } from '@astryxdesign/core/Token';
import { RefreshCw } from 'lucide-react';
import { LoginBackground } from './components/LoginBackground.tsx';
import { LogoLoading } from './components/LogoLoading.tsx';
import { MenuPage } from './components/MenuPage.tsx';
import { PairingGate } from './components/PairingGate.tsx';
import {
  isValidSecondarySession,
  SecondaryTerminalView,
  type SecondarySession,
} from './components/SecondaryTerminalView.tsx';
import { PosShell } from './components/PosShell.tsx';
import { ReportsPage } from './components/ReportsPage.tsx';
import { SettingsPage } from './components/SettingsPage.tsx';
import { SetupLinkedScreen, SetupRequiredScreen } from './components/SetupRequiredScreen.tsx';
import { StaffLoginPage } from './components/StaffLoginPage.tsx';
import { TablesPage, type LocalFloorplanPayload } from './components/TablesPage.tsx';
import { TerminalLockScreen } from './components/TerminalLockScreen.tsx';
import { WorkspaceHeader } from './components/WorkspaceHeader.tsx';
import { CustomersPage } from './components/pos/CustomersPage.tsx';
import { OrdersBillingPage } from './components/pos/OrdersBillingPage.tsx';
import { PosOrderWorkspace } from './components/pos/PosOrderWorkspace.tsx';
import { ReservationsPage } from './components/pos/ReservationsPage.tsx';
import { RunningKotsPage } from './components/pos/RunningKotsPage.tsx';
import type {
  BackupInfo,
  LocalConfig,
  LocalStatus,
  PairingPollResult,
  PairingSessionInfo,
  SyncLogRow,
} from './lib/bridge-types.ts';
import {
  EMPTY_LOCAL_MENU,
  type CustomerDto,
  type LocalMenuPayload,
  type OrderDetail,
  type PosOverviewState,
} from './lib/pos-types.ts';
import { formatUnixIST } from './lib/format.ts';
import type { StaffSession, WorkspaceRouteId } from './lib/permissions.ts';
import type { BridgeLifecycleState, DesktopSettings } from './vite-env.d.ts';

const ROUTE_TITLES: Record<WorkspaceRouteId, string> = {
  tables: 'Dining Tables',
  orders: 'Orders & Billing',
  kots: 'Running KOTs',
  customers: 'Customers & Credits',
  reservations: 'Reservations',
  waitlist: 'Waitlist',
  menu: 'Menu Catalog',
  reports: 'Reports & Day-End',
  settings: 'Settings & Device',
};

const EMPTY_POS_STATE: PosOverviewState = {
  orders: [],
  running_kots_count: 0,
  outbox: { pending: 0, synced: 0, quarantined: 0 },
};

const SECONDARY_SESSION_KEY = 'rasava_secondary_terminal';

export default function App() {
  const toast = useToast();
  const electron = window.rasavaElectron;

  const [booting, setBooting] = useState(true);
  const [status, setStatus] = useState<LocalStatus | null>(null);
  const [config, setConfig] = useState<LocalConfig | null>(null);
  const [menu, setMenu] = useState<LocalMenuPayload>(EMPTY_LOCAL_MENU);
  const [floorplan, setFloorplan] = useState<LocalFloorplanPayload>({ sections: [], tables: [] });
  const [posState, setPosState] = useState<PosOverviewState>(EMPTY_POS_STATE);
  const [customers, setCustomers] = useState<CustomerDto[]>([]);
  const [activeOrder, setActiveOrder] = useState<OrderDetail | null>(null);
  const [failedPrintJobs, setFailedPrintJobs] = useState(0);
  const [logs, setLogs] = useState<SyncLogRow[]>([]);
  const [staffSession, setStaffSession] = useState<StaffSession | null>(null);
  const [route, setRoute] = useState<WorkspaceRouteId>('tables');

  const [pairBusy, setPairBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [unlinkBusy, setUnlinkBusy] = useState(false);

  const [pairingSession, setPairingSession] = useState<PairingSessionInfo | null>(null);
  const [secondarySession, setSecondarySession] = useState<SecondarySession | null>(() => {
    try {
      const raw = localStorage.getItem(SECONDARY_SESSION_KEY);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      if (isValidSecondarySession(parsed)) return parsed;
      localStorage.removeItem(SECONDARY_SESSION_KEY);
      return null;
    } catch {
      return null;
    }
  });
  const [pairError, setPairError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [pairingExpired, setPairingExpired] = useState(false);
  const [justLinked, setJustLinked] = useState(false);
  const pairReqSeqRef = useRef(0);
  const autoCheckBusyRef = useRef(false);
  const [appVersion, setAppVersion] = useState('0.1.0');
  const [osInfo, setOsInfo] = useState('');
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [unlinkNeedsForce, setUnlinkNeedsForce] = useState<string | null>(null);
  const [bridgeState, setBridgeState] = useState<BridgeLifecycleState>('ready');
  const [settings, setSettings] = useState<DesktopSettings>({ launchOnStartup: false, startInFullScreen: false });

  const loadAll = useCallback(async () => {
    if (!electron) return;
    const res = await electron.bridge<LocalStatus>('/local/status');
    if (res.ok && res.data) {
      setStatus(res.data);
      if (res.data.paired) {
        const [cfgRes, logRes, menuRes, floorRes, posRes, custRes, pjRes] = await Promise.all([
          electron.bridge<LocalConfig>('/local/config'),
          electron.bridge<{ logs: SyncLogRow[] }>('/local/sync-logs'),
          electron.bridge<LocalMenuPayload>('/local/menu'),
          electron.bridge<LocalFloorplanPayload>('/local/floorplan'),
          electron.bridge<PosOverviewState>('/local/pos/state'),
          electron.bridge<{ customers: CustomerDto[] }>('/local/customers'),
          electron.bridge<{ failed_count: number }>('/local/print-jobs'),
        ]);
        if (cfgRes.ok && cfgRes.data) setConfig(cfgRes.data);
        if (logRes.ok && logRes.data) setLogs(logRes.data.logs);
        if (menuRes.ok && menuRes.data) setMenu(menuRes.data);
        if (floorRes.ok && floorRes.data) setFloorplan(floorRes.data);
        if (posRes.ok && posRes.data) setPosState(posRes.data);
        if (custRes.ok && custRes.data) setCustomers(custRes.data.customers);
        if (pjRes.ok && pjRes.data) setFailedPrintJobs(pjRes.data.failed_count);
      }
    }
  }, [electron]);

  useEffect(() => {
    (async () => {
      try {
        if (electron) {
          const [meta, st, bs] = await Promise.all([
            electron.getMeta(),
            electron.getSettings(),
            electron.getBridgeState(),
          ]);
          setAppVersion(meta.appVersion);
          setOsInfo(meta.osInfo);
          setSettings(st);
          setBridgeState(bs);
          await loadAll();
        }
      } finally {
        setBooting(false);
      }
    })();
  }, [electron, loadAll]);

  useEffect(() => {
    if (!electron) return;
    const unsub = electron.onBridgeStateChanged((next) => {
      setBridgeState(next);
      if (next === 'ready') void loadAll();
    });
    const unsubRt = electron.onRealtimeEvent((ev) => {
      void loadAll();
      if (ev.type === 'STATION_REVOKED') {
        setStaffSession(null);
        toast({ type: 'error', body: 'This Master Station was revoked or transferred.' });
      }
    });
    const handleOnline = () => {
      void electron.bridge<LocalStatus>('/local/sync', { method: 'POST' }).then(() => loadAll());
    };
    window.addEventListener('online', handleOnline);
    return () => {
      unsub();
      unsubRt();
      window.removeEventListener('online', handleOnline);
    };
  }, [electron, loadAll, toast]);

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
        setPairError(res.error?.message || 'Could not reach Rasava Cloud to generate a link code.');
        return;
      }
      setPairingSession(res.data);
    } catch {
      if (seq === pairReqSeqRef.current) {
        setPairingSession(null);
        setPairError('Could not reach Rasava Cloud. Check your internet connection and try again.');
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
        setPollError(res.error?.message || 'Unable to reach Rasava Cloud. Retrying automatically…');
        return;
      }
      setPollError(null);
      if (res.data.status === 'APPROVED') {
        setPairingSession(null);
        setPairError(null);
        setPairingExpired(false);
        setJustLinked(true);
        await loadAll();
        toast({
          type: 'info',
          body: `Linked as ${res.data.device?.device_code || 'Master Station'}`,
        });
      } else if (res.data.status === 'REJECTED') {
        setPairingSession(null);
        setPairError(res.data.reason || 'Link request was declined in Rasava Cloud.');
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

  function handleSecondaryPaired(sec: SecondarySession) {
    setSecondarySession(sec);
    try {
      localStorage.setItem(SECONDARY_SESSION_KEY, JSON.stringify(sec));
    } catch {
      // ignore storage errors
    }
    toast({ type: 'info', body: `Connected to Master Station as ${sec.deviceName}.` });
  }

  const handleSecondaryUpdated = useCallback((sec: SecondarySession) => {
    setSecondarySession(sec);
    try {
      localStorage.setItem(SECONDARY_SESSION_KEY, JSON.stringify(sec));
    } catch {
      // ignore storage errors
    }
  }, []);

  function handleSecondaryDisconnect() {
    setSecondarySession(null);
    try {
      localStorage.removeItem(SECONDARY_SESSION_KEY);
    } catch {
      // ignore storage errors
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

  const handleAutoCheckSetup = useCallback(() => {
    if (!electron || autoCheckBusyRef.current) return;
    autoCheckBusyRef.current = true;
    void electron
      .bridge<LocalStatus>('/local/sync', { method: 'POST' })
      .then((res) => {
        if (res.ok && res.data?.online !== false) {
          return loadAll();
        }
        return undefined;
      })
      .finally(() => {
        autoCheckBusyRef.current = false;
      });
  }, [electron, loadAll]);

  async function handleSyncNow(forceFull = false) {
    if (!electron) return;
    setSyncBusy(true);
    try {
      const res = await electron.bridge<LocalStatus>('/local/sync', {
        method: 'POST',
        body: forceFull ? { force_full: true } : undefined,
      });
      if (!res.ok || !res.data) {
        toast({ type: 'error', body: res.error?.message || 'Sync failed' });
        return;
      }
      await loadAll();
      toast({
        type: res.data.online === false ? 'error' : 'info',
        body: res.data.sync_message || 'Synced with Rasava Cloud',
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
      setConfig(null);
      setMenu(EMPTY_LOCAL_MENU);
      setFloorplan({ sections: [], tables: [] });
      setPosState(EMPTY_POS_STATE);
      setCustomers([]);
      setActiveOrder(null);
      setFailedPrintJobs(0);
      setLogs([]);
      setStaffSession(null);
      setPairingSession(null);
      setPairError(null);
      setPollError(null);
      setPairingExpired(false);
      setJustLinked(false);
      setConfirmUnlink(false);
      setUnlinkNeedsForce(null);
      toast({ type: 'info', body: 'This PC has been unlinked.' });
    } finally {
      setUnlinkBusy(false);
    }
  }

  async function handleStartOrder(channel: 'DINE_IN' | 'TAKEAWAY' | 'DELIVERY', tableId?: string) {
    if (!electron) return;
    const res = await electron.bridge<OrderDetail>('/local/orders', {
      method: 'POST',
      body: {
        channel_code: channel,
        table_id: tableId ?? null,
        actor_name: staffSession?.name || status?.device?.device_name || 'Cashier',
      },
    });
    if (!res.ok || !res.data) {
      toast({ type: 'error', body: res.error?.message || 'Could not start order' });
      return;
    }
    setActiveOrder(res.data);
    setRoute('orders');
    void loadAll();
  }

  async function handleOpenOrder(orderId: string) {
    if (!electron) return;
    const res = await electron.bridge<OrderDetail>(`/local/orders/${orderId}`);
    if (!res.ok || !res.data) {
      toast({ type: 'error', body: res.error?.message || 'Could not load order' });
      return;
    }
    setActiveOrder(res.data);
    setRoute('orders');
  }

  async function handleLogoutStaff() {
    if (electron && staffSession) {
      await electron.bridge('/local/staff/logout', { method: 'POST', body: { token: staffSession.token } });
    }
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
          <Heading level={4}>Rasava Orbit Desktop</Heading>
          <Text color="secondary">Launch this app inside Electron to access the local SQLite bridge.</Text>
        </Card>
      </Center>
    );
  }

  if (!status?.paired) {
    if (secondarySession) {
      return (
        <SecondaryTerminalView
          session={secondarySession}
          onSessionUpdated={handleSecondaryUpdated}
          onDisconnect={handleSecondaryDisconnect}
        />
      );
    }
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

  const outlet = status.outlet!;
  const device = status.device!;
  const lic = status.license!;
  const actorName = staffSession?.name || device.device_name;
  const isLocked = ['EXPIRED_LOCK', 'SUSPENDED', 'REVOKED', 'CLOCK_TAMPER_LOCK', 'TAMPERED_LOCK'].includes(
    status.license_state,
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
      <VStack gap={4}>
        <DialogHeader
          title="Unlink while offline?"
          subtitle="Rasava Cloud could not be reached to release this computer cleanly."
          onOpenChange={(open) => {
            setConfirmUnlink(open);
            if (!open) setUnlinkNeedsForce(null);
          }}
        />
        <Banner status="warning" title="Manual release required" description={unlinkNeedsForce} />
        <HStack justify="end" gap={2}>
          <Button label="Cancel" variant="secondary" onClick={() => setConfirmUnlink(false)} />
          <Button
            label="Unlink Anyway"
            variant="destructive"
            isLoading={unlinkBusy}
            clickAction={() => handleUnlink(true)}
          />
        </HStack>
      </VStack>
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
          licenseState={status.license_state}
          revokedReason={status.revoked_reason}
          syncBusy={syncBusy}
          onCheckOnline={() => void handleSyncNow(false)}
          onOpenUnlink={() => setConfirmUnlink(true)}
        />
        {unlinkDialog}
      </>
    );
  }

  // Never expose PosShell without at least one synced staff user AND an authenticated staff session.
  // Menu items and floorplan tables are optional at pairing time (exact Petpooja behavior).
  const staffCount = status.staff_count ?? 0;
  const menuCount = status.menu_count ?? menu.items.length;
  if (staffCount === 0) {
    return (
      <>
        <SetupRequiredScreen
          outletName={outlet.trade_name}
          deviceCode={device.device_code}
          staffCount={staffCount}
          menuCount={menuCount}
          syncBusy={syncBusy}
          onSyncNow={() => void handleSyncNow(false)}
          onAutoCheck={handleAutoCheckSetup}
          onOpenUnlink={() => setConfirmUnlink(true)}
        />
        {unlinkDialog}
      </>
    );
  }

  if (justLinked) {
    return (
      <SetupLinkedScreen
        outletName={outlet.trade_name}
        deviceCode={device.device_code}
        staffCount={staffCount}
        menuCount={menuCount}
        onContinue={() => setJustLinked(false)}
      />
    );
  }

  if (!staffSession) {
    return (
      <StaffLoginPage
        outletName={outlet.trade_name}
        deviceCode={device.device_code}
        realtimeConnected={Boolean(status.realtime_connected)}
        onLoggedIn={(sess) => {
          setStaffSession(sess);
          setRoute('tables');
        }}
      />
    );
  }

  const effectiveSyncState: 'LIVE' | 'ONLINE' | 'ERROR' | 'OFFLINE' =
    status.sync_state ?? (status.realtime_connected ? 'LIVE' : status.cloud_reachable ? 'ONLINE' : 'OFFLINE');

  return (
    <PosShell
      outletName={outlet.trade_name}
      deviceCode={device.device_code}
      deviceName={device.device_name}
      session={staffSession}
      syncState={effectiveSyncState}
      lastSyncError={status.last_sync_error}
      bridgeState={bridgeState}
      clockSkewSecs={status.clock_skew_secs ?? 0}
      licenseState={status.license_state}
      graceDesc={`Expired on ${formatUnixIST(lic.valid_until_utc)}. Grace ends ${formatUnixIST(lic.grace_until_utc)}.`}
      activeRoute={route}
      syncBusy={syncBusy}
      openOrdersCount={posState.orders.filter((o) => ['OPEN', 'BILLED', 'HOLD'].includes(o.status)).length}
      runningKotsCount={posState.running_kots_count}
      failedPrintJobsCount={failedPrintJobs}
      appUpdateStatus={status.app_update?.status ?? 'OK'}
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
      onOpenUnlink={() => setConfirmUnlink(true)}
      onSessionChanged={setStaffSession}
      onLoggedOut={() => void handleLogoutStaff()}
    >
      {route === 'orders' && activeOrder ? (
        <PosOrderWorkspace
          order={activeOrder}
          menu={menu}
          floorplan={floorplan}
          allOrders={posState.orders}
          customers={customers}
          cookingPresets={(config?.cooking_instructions ?? []).map((p) => p.text)}
          actorName={actorName}
          outletName={outlet.trade_name}
          gstin={outlet.gstin}
          requirePinForCancel={Boolean(config?.outlet_settings?.require_manager_approval_for_cancel)}
          requirePinForReprint={Boolean(config?.outlet_settings?.require_manager_approval_for_reprint)}
          requirePinForDiscountBps={config?.outlet_settings?.require_manager_approval_for_discount_bps ?? 0}
          onOrderUpdated={(next) => {
            setActiveOrder(next);
            void loadAll();
          }}
          onMenuChanged={() => void loadAll()}
          onBack={() => {
            setActiveOrder(null);
            void loadAll();
          }}
        />
      ) : (
        <Layout
          height="fill"
          header={
            <WorkspaceHeader
              title={ROUTE_TITLES[route]}
              endContent={
                <HStack gap={2} vAlign="center">
                  <Token
                    label={
                      effectiveSyncState === 'LIVE'
                        ? 'Live Sync'
                        : effectiveSyncState === 'ONLINE'
                          ? 'Cloud Online'
                          : effectiveSyncState === 'ERROR'
                            ? 'Sync Error'
                            : 'Offline Mode'
                    }
                    color={
                      effectiveSyncState === 'LIVE'
                        ? 'green'
                        : effectiveSyncState === 'ONLINE'
                          ? 'blue'
                          : effectiveSyncState === 'ERROR'
                            ? 'red'
                            : 'yellow'
                    }
                    size="sm"
                  />
                  <Button
                    label="Sync Now"
                    size="sm"
                    variant="secondary"
                    icon={<Icon icon={RefreshCw} size="sm" />}
                    isLoading={syncBusy}
                    clickAction={() => handleSyncNow(false)}
                  />
                </HStack>
              }
            />
          }
          content={
            <LayoutContent padding={5}>
            {route === 'settings' && (
              <SettingsPage
                status={status}
                config={config}
                outbox={posState.outbox}
                logs={logs}
                settings={settings}
                syncBusy={syncBusy}
                backupBusy={backupBusy}
                onForceFullSync={() => void handleSyncNow(true)}
                onFlushOutbox={() => {
                  void electron.bridge('/local/outbox/flush', { method: 'POST' }).then(async (r) => {
                    if (r.ok) {
                      await loadAll();
                      toast({ type: 'info', body: 'Outbox flush attempted.' });
                    }
                  });
                }}
                onBackupNow={() => void handleBackupNow()}
                onExportDiagnostics={() => {
                  void electron.exportDiagnostics().then((r) => {
                    if (r.ok) toast({ type: 'info', body: 'Diagnostics exported.' });
                  });
                }}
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
                onSyncNow={() => void handleSyncNow(false)}
                onSelectTable={(t) => void handleStartOrder('DINE_IN', t.id)}
              />
            )}

            {route === 'orders' && !activeOrder && (
              <OrdersBillingPage
                orders={posState.orders}
                customers={customers}
                actorName={actorName}
                outletName={outlet.trade_name}
                gstin={outlet.gstin}
                requirePinForReprint={Boolean(config?.outlet_settings?.require_manager_approval_for_reprint)}
                requirePinForCancel={Boolean(config?.outlet_settings?.require_manager_approval_for_cancel)}
                onOpenOrder={(id) => void handleOpenOrder(id)}
                onNewChannelOrder={(ch) => void handleStartOrder(ch)}
                onRefresh={() => void loadAll()}
              />
            )}

            {route === 'kots' && <RunningKotsPage onChanged={() => void loadAll()} />}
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
                onSyncNow={() => void handleSyncNow(false)}
                onToggleAvailability={async (itemId, nextAvail, autoTurnOnAt) => {
                  const res = await electron.bridge<{ synced_cloud: boolean }>(
                    `/local/menu/${itemId}/availability`,
                    { method: 'POST', body: { is_available: nextAvail, auto_turn_on_at: autoTurnOnAt ?? null } },
                  );
                  if (!res.ok) throw new Error(res.error?.message || 'Failed to update stock');
                  await loadAll();
                  toast({
                    type: 'info',
                    body: res.data?.synced_cloud
                      ? 'Updated & synced to Rasava Cloud.'
                      : 'Saved locally (will sync when online).',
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
          </LayoutContent>
        }
      />
      )}

      {unlinkDialog}
    </PosShell>
  );
}
