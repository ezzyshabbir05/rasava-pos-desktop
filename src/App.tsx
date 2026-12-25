import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AspectRatio } from '@astryxdesign/core/AspectRatio';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Center } from '@astryxdesign/core/Center';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, Layout, LayoutContent, StackItem, VStack } from '@astryxdesign/core/Layout';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Section } from '@astryxdesign/core/Section';
import { Switch } from '@astryxdesign/core/Switch';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { Token } from '@astryxdesign/core/Token';
import {
  CalendarClock,
  ClipboardList,
  Clock,
  Database,
  Download,
  Flame,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  Users,
} from 'lucide-react';
import { LoginBackground } from './components/LoginBackground.tsx';
import { LogoLoading } from './components/LogoLoading.tsx';
import { MenuPage, type LocalMenuPayload } from './components/MenuPage.tsx';
import { PosShell } from './components/PosShell.tsx';
import { StaffLoginPage } from './components/StaffLoginPage.tsx';
import { TablesPage, type LocalFloorplanPayload } from './components/TablesPage.tsx';
import { WindowTitleBar } from './components/WindowTitleBar.tsx';
import { WorkspaceHeader } from './components/WorkspaceHeader.tsx';
import { RasavaLogo } from './icons.tsx';
import { formatUnixDateTimeIST, formatUnixIST } from './lib/format.ts';
import type { StaffSession, WorkspaceRouteId } from './lib/permissions.ts';
import type { BridgeLifecycleState, DesktopSettings } from './vite-env.d.ts';

const COVER_IMAGE_URL = './Rasava_Login_Image.png';

interface BackupInfo {
  file_name: string;
  size_bytes: number;
  created_at: number;
}

interface LocalStatus {
  paired: boolean;
  license_state: string;
  revoked_reason?: string | null;
  days_remaining?: number;
  sync_state?: 'LIVE' | 'ONLINE' | 'ERROR' | 'OFFLINE';
  realtime_connected?: boolean;
  cloud_reachable?: boolean;
  last_sync_error?: string | null;
  sync_cursors?: {
    settings_version: number;
    staff_version: number;
    catalog_version: number;
    tables_version: number;
  };
  clock_skew_secs?: number;
  staff_count?: number;
  lease_kid?: string;
  lease_version?: number;
  online?: boolean;
  sync_message?: string;
  device?: {
    device_id: string;
    device_code: string;
    device_name: string;
    device_role: string;
    device_status: string;
    paired_at: number;
  };
  outlet?: {
    outlet_id: string;
    outlet_code: string;
    trade_name: string;
    legal_name: string;
    gstin: string | null;
    gst_state_code: string | null;
    fssai_number: string | null;
    address_line1: string;
    city: string;
    state_name: string;
    pincode: string;
    phone: string;
    day_cutoff_hour: number;
  };
  license?: {
    plan_code: string | null;
    plan_name: string | null;
    status: string;
    valid_until_utc: number;
    grace_until_utc: number;
    last_cloud_sync_utc: number;
  };
  db: {
    path: string;
    journal_mode: string;
    size_bytes: number;
    integrity?: string;
    last_backup?: BackupInfo | null;
  };
}

interface PairPreview {
  outlet_id: string;
  outlet_code: string;
  trade_name: string;
  city: string;
  state_name: string;
  device_code: string;
  device_name: string;
  role: string;
  is_transfer: boolean;
  replaces_device_code?: string | null;
}

interface LocalConfig {
  outlet_settings: {
    gst_registration_type: string;
    tax_pricing_mode: string;
    round_off_mode: string;
    discount_base: string;
    invoice_number_template: string;
    kot_prefix: string;
    kds_warning_min: number;
    kds_overdue_min: number;
    require_manager_pin_for_cancel: boolean;
    require_manager_pin_for_reprint: boolean;
  } | null;
  tax_groups: Array<{ id: string; name: string; tax_regime: string }>;
  kitchen_stations: Array<{ id: string; code: string; name: string }>;
  cooking_instructions: Array<{ id: string; text: string }>;
  staff_count: number;
  roles_count: number;
}

interface SyncLogRow extends Record<string, unknown> {
  id: number;
  event_type: string;
  status: string;
  message: string;
  created_at: number;
}

export default function App() {
  const toast = useToast();
  const electron = window.rasavaElectron;

  const [booting, setBooting] = useState(true);
  const [status, setStatus] = useState<LocalStatus | null>(null);
  const [config, setConfig] = useState<LocalConfig | null>(null);
  const [menu, setMenu] = useState<LocalMenuPayload>({ categories: [], items: [], price_overrides: [] });
  const [floorplan, setFloorplan] = useState<LocalFloorplanPayload>({ sections: [], tables: [] });
  const [logs, setLogs] = useState<SyncLogRow[]>([]);
  const [staffSession, setStaffSession] = useState<StaffSession | null>(null);
  const [route, setRoute] = useState<WorkspaceRouteId>('tables');

  const [pairBusy, setPairBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [unlinkBusy, setUnlinkBusy] = useState(false);

  const [syncCode, setSyncCode] = useState('');
  const [preview, setPreview] = useState<PairPreview | null>(null);
  const [pairError, setPairError] = useState<string | null>(null);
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
        const [cfgRes, logRes, menuRes, floorRes] = await Promise.all([
          electron.bridge<LocalConfig>('/local/config'),
          electron.bridge<{ logs: SyncLogRow[] }>('/local/sync-logs'),
          electron.bridge<LocalMenuPayload>('/local/menu'),
          electron.bridge<LocalFloorplanPayload>('/local/floorplan'),
        ]);
        if (cfgRes.ok && cfgRes.data) setConfig(cfgRes.data);
        if (logRes.ok && logRes.data) setLogs(logRes.data.logs);
        if (menuRes.ok && menuRes.data) setMenu(menuRes.data);
        if (floorRes.ok && floorRes.data) setFloorplan(floorRes.data);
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
      if (ev.type === 'DEVICE_REVOKED') {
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

  async function handlePreview(e: FormEvent) {
    e.preventDefault();
    if (!electron || !syncCode.trim()) return;
    setPairError(null);
    setPairBusy(true);
    try {
      const res = await electron.bridge<PairPreview>('/local/pair/preview', {
        method: 'POST',
        body: { sync_code: syncCode },
      });
      if (!res.ok || !res.data) {
        setPairError(res.error?.message || 'Could not verify Sync Code.');
        return;
      }
      setPreview(res.data);
    } finally {
      setPairBusy(false);
    }
  }

  async function handleConfirmPair() {
    if (!electron) return;
    setPairError(null);
    setPairBusy(true);
    try {
      const res = await electron.bridge<LocalStatus>('/local/pair', {
        method: 'POST',
        body: { sync_code: syncCode, os_info: osInfo, app_version: appVersion },
      });
      if (!res.ok || !res.data) {
        setPairError(res.error?.message || 'Pairing failed.');
        return;
      }
      setStatus(res.data);
      setSyncCode('');
      setPreview(null);
      await loadAll();
      toast({ type: 'info', body: `Connected to ${res.data.outlet?.trade_name}` });
    } finally {
      setPairBusy(false);
    }
  }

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
      setMenu({ categories: [], items: [], price_overrides: [] });
      setFloorplan({ sections: [], tables: [] });
      setLogs([]);
      setStaffSession(null);
      setSyncCode('');
      setPreview(null);
      setPairError(null);
      setConfirmUnlink(false);
      setUnlinkNeedsForce(null);
      toast({ type: 'info', body: 'This PC has been unlinked.' });
    } finally {
      setUnlinkBusy(false);
    }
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

  // 1. Unpaired PC -> Exact Rasava-The-Great Split Card Sync Code Pairing
  if (!status?.paired) {
    return (
      <LoginBackground>
        <Layout
          height="fill"
          style={{ background: 'transparent' }}
          header={<WindowTitleBar surfaceMode="transparent" />}
          content={
            <LayoutContent padding={0} isScrollable={false}>
              <Center axis="both" padding={6} height="100%">
                <Card padding={6} width="100%" maxWidth={960} elevation="low">
                  <Grid columns={{ minWidth: 280, max: 2, repeat: 'fit' }} gap={8} align="stretch">
                    <VStack gap={6} height="100%" justify="between">
                      <HStack gap={2} vAlign="center" justify="between" width="100%">
                        <HStack gap={2} vAlign="center">
                          <Icon icon={RasavaLogo} color="accent" />
                          <Heading level={5} weight="bold">Rasava Orbit</Heading>
                        </HStack>
                        <Badge label="Master Station" variant="info" />
                      </HStack>

                      <StackItem size="fill">
                        <Center axis="both" height="100%" width="100%">
                          {!preview ? (
                            <form onSubmit={handlePreview} style={{ width: '100%' }}>
                              <VStack gap={5} width="100%">
                                <VStack gap={1} width="100%">
                                  <Heading level={2} weight="bold">Connect Outlet</Heading>
                                  <Text color="secondary" size="sm">
                                    Enter the 12-character Master Station Sync Code from your dashboard.
                                  </Text>
                                </VStack>
                                {pairError && <Banner status="error" title="Pairing Error" description={pairError} />}
                                <FormLayout>
                                  <TextInput
                                    label="Master Station Sync Code"
                                    placeholder="ABCD-EFGH-JKLM"
                                    value={syncCode}
                                    onChange={(v) => setSyncCode(v.toUpperCase())}
                                    startIcon={KeyRound}
                                    size="lg"
                                    width="100%"
                                    isRequired
                                  />
                                </FormLayout>
                                <Button
                                  type="submit"
                                  label="Verify Sync Code"
                                  variant="primary"
                                  size="lg"
                                  width="100%"
                                  isLoading={pairBusy}
                                  icon={<Icon icon={KeyRound} size="sm" />}
                                />
                              </VStack>
                            </form>
                          ) : (
                            <VStack gap={4} width="100%">
                              <VStack gap={1} width="100%">
                                <Heading level={2} weight="bold">Confirm Master Station</Heading>
                                <Text color="secondary" size="sm">Verify the assigned outlet and terminal.</Text>
                              </VStack>
                              <Card variant="muted" padding={4} width="100%">
                                <MetadataList columns="single">
                                  <MetadataListItem label="Outlet">
                                    {preview.trade_name} ({preview.city}, {preview.state_name})
                                  </MetadataListItem>
                                  <MetadataListItem label="Terminal Name">{preview.device_name}</MetadataListItem>
                                  <MetadataListItem label="Reference ID">
                                    <Text type="code">{preview.device_code}</Text>
                                  </MetadataListItem>
                                  <MetadataListItem label="Role">
                                    <Token label={preview.role} color="blue" size="sm" />
                                  </MetadataListItem>
                                </MetadataList>
                              </Card>
                              {preview.is_transfer && (
                                <Banner
                                  status="warning"
                                  title={`Replaces ${preview.replaces_device_code || 'current Master Station'}`}
                                  description="Confirming revokes the previous Master Station immediately."
                                />
                              )}
                              {pairError && <Banner status="error" title="Could Not Link" description={pairError} />}
                              <HStack gap={2} width="100%">
                                <Button label="Back" variant="secondary" width="100%" onClick={() => setPreview(null)} />
                                <Button
                                  label={preview.is_transfer ? 'Transfer & Link' : 'Confirm & Link'}
                                  variant="primary"
                                  width="100%"
                                  isLoading={pairBusy}
                                  clickAction={handleConfirmPair}
                                />
                              </HStack>
                            </VStack>
                          )}
                        </Center>
                      </StackItem>

                      <VStack hAlign="center" width="100%">
                        <Text type="supporting" color="secondary">Secured by Rasava Cloud</Text>
                      </VStack>
                    </VStack>
                    <Card variant="muted" padding={0} elevation="none" width="100%">
                      <AspectRatio ratio={4 / 5} fit="cover">
                        <img src={COVER_IMAGE_URL} alt="Rasava dining experience" />
                      </AspectRatio>
                    </Card>
                  </Grid>
                </Card>
              </Center>
            </LayoutContent>
          }
        />
      </LoginBackground>
    );
  }

  const outlet = status.outlet!;
  const device = status.device!;
  const lic = status.license!;
  const isLocked = ['EXPIRED_LOCK', 'SUSPENDED', 'REVOKED', 'CLOCK_TAMPER_LOCK', 'TAMPERED_LOCK'].includes(
    status.license_state,
  );

  const unlinkDialog = (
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
          title="Unlink This PC?"
          subtitle="Clears local device identity, DPAPI keys, staff cache, and license lease."
          onOpenChange={(open) => {
            setConfirmUnlink(open);
            if (!open) setUnlinkNeedsForce(null);
          }}
        />
        {unlinkNeedsForce && (
          <Banner status="warning" title="Offline Unlink Warning" description={unlinkNeedsForce} />
        )}
        <HStack justify="end" gap={2}>
          <Button label="Cancel" variant="secondary" onClick={() => setConfirmUnlink(false)} />
          {unlinkNeedsForce ? (
            <Button
              label="Force Offline Unlink"
              variant="destructive"
              isLoading={unlinkBusy}
              clickAction={() => handleUnlink(true)}
            />
          ) : (
            <Button
              label="Unlink PC"
              variant="destructive"
              isLoading={unlinkBusy}
              clickAction={() => handleUnlink(false)}
            />
          )}
        </HStack>
      </VStack>
    </Dialog>
  );

  // 2. Hard License / Security Lock Screen
  if (isLocked) {
    return (
      <>
        <LoginBackground>
          <Layout
            height="fill"
            style={{ background: 'transparent' }}
            header={<WindowTitleBar surfaceMode="transparent" />}
            content={
              <LayoutContent padding={0} isScrollable={false}>
                <Center axis="both" padding={6} height="100%">
                  <Card padding={6} width="100%" maxWidth={480} elevation="low">
                    <VStack gap={4} hAlign="center">
                      <Icon icon={ShieldAlert} size="lg" color="error" />
                      <Heading level={3}>{outlet.trade_name}</Heading>
                      <Token label={status.license_state} color="red" />
                      <Banner
                        status="error"
                        title="Terminal Locked"
                        description={status.revoked_reason || 'Please check license online or contact support.'}
                      />
                      <HStack gap={2}>
                        <Button label="Check License Online" variant="primary" isLoading={syncBusy} clickAction={() => handleSyncNow(false)} />
                        <Button label="Unlink This PC" variant="secondary" onClick={() => setConfirmUnlink(true)} />
                      </HStack>
                    </VStack>
                  </Card>
                </Center>
              </LayoutContent>
            }
          />
        </LoginBackground>
        {unlinkDialog}
      </>
    );
  }

  // 3. Paired + Staff profiles exist -> Offline Staff Password / Quick PIN Login
  if ((status.staff_count ?? 0) > 0 && !staffSession) {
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

  const logColumns: TableColumn<SyncLogRow>[] = [
    { key: 'created_at', header: 'Time (IST)', width: pixel(165), renderCell: (l) => <Text size="sm">{formatUnixDateTimeIST(l.created_at)}</Text> },
    { key: 'event_type', header: 'Event', width: pixel(120), renderCell: (l) => <Token label={l.event_type} color="gray" size="sm" /> },
    {
      key: 'status',
      header: 'Status',
      width: pixel(105),
      renderCell: (l) => (
        <Token label={l.status} color={l.status === 'SUCCESS' ? 'green' : l.status === 'OFFLINE' ? 'yellow' : 'red'} size="sm" />
      ),
    },
    { key: 'message', header: 'Details', width: proportional(1, { minWidth: 220 }), renderCell: (l) => <Text size="sm">{l.message}</Text> },
  ];

  // 4. Exact Rasava-The-Great PosShell Workspace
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
      onSelectRoute={setRoute}
      onSyncNow={() => void handleSyncNow(false)}
      onRestartBridge={() => void electron.restartBridge()}
      onOpenUnlink={() => setConfirmUnlink(true)}
      onSessionChanged={setStaffSession}
      onLoggedOut={() => void handleLogoutStaff()}
    >
      <Layout
        height="fill"
        header={
          <WorkspaceHeader
            title={
              route === 'tables'
                ? 'Dining Tables'
                : route === 'orders'
                  ? 'Orders & Billing'
                  : route === 'kots'
                    ? 'Running KOTs'
                    : route === 'customers'
                      ? 'Customers & Credits'
                      : route === 'reservations'
                        ? 'Reservations'
                        : route === 'waitlist'
                          ? 'Waitlist'
                          : route === 'menu'
                            ? 'Menu Catalog'
                            : route === 'reports'
                              ? 'Reports & Day-End'
                              : 'Settings & Device'
            }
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
            {(status.staff_count ?? 0) === 0 && route !== 'settings' && (
              <VStack gap={4}>
                <Banner
                  status="info"
                  title="Add Your First Staff PIN on app.rasava.in"
                  description="Once you create a Manager or Cashier profile with a Quick PIN in the Owner Dashboard, this terminal automatically syncs it and enables offline PIN login."
                  endContent={<Button label="Sync Now" size="sm" variant="secondary" clickAction={() => handleSyncNow(false)} />}
                />
              </VStack>
            )}

            {route === 'settings' && (
              <VStack gap={5}>
                <Grid columns={{ minWidth: 280, max: 2, repeat: 'fit' }} gap={4}>
                  <Card padding={5}>
                    <VStack gap={3}>
                      <Heading level={4}>Terminal & Offline License</Heading>
                      <MetadataList columns="single">
                        <MetadataListItem label="Outlet">{outlet.trade_name} ({outlet.outlet_code})</MetadataListItem>
                        <MetadataListItem label="Terminal">{device.device_name} · <Text type="code">{device.device_code}</Text></MetadataListItem>
                        <MetadataListItem label="Plan">{lic.plan_name || '—'} · Valid until {formatUnixIST(lic.valid_until_utc)}</MetadataListItem>
                        <MetadataListItem label="Lease">{status.lease_kid || '—'} (v{status.lease_version ?? 1})</MetadataListItem>
                        <MetadataListItem label="Last Cloud Sync">{formatUnixDateTimeIST(lic.last_cloud_sync_utc)}</MetadataListItem>
                        {status.sync_cursors && (
                          <MetadataListItem label="Sync Versions">
                            <Text type="code">
                              settings v{status.sync_cursors.settings_version} · staff v{status.sync_cursors.staff_version} · catalog v{status.sync_cursors.catalog_version} · tables v{status.sync_cursors.tables_version}
                            </Text>
                          </MetadataListItem>
                        )}
                        {status.last_sync_error && (
                          <MetadataListItem label="Last Error">
                            <Token label={status.last_sync_error} color="red" size="sm" />
                          </MetadataListItem>
                        )}
                      </MetadataList>
                      <HStack gap={2}>
                        <Button
                          label="Force Full Sync"
                          size="sm"
                          variant="secondary"
                          isLoading={syncBusy}
                          clickAction={() => handleSyncNow(true)}
                        />
                      </HStack>
                    </VStack>
                  </Card>

                  <Card padding={5}>
                    <VStack gap={3}>
                      <Heading level={4}>Synced Billing Config (Cloud)</Heading>
                      {config?.outlet_settings ? (
                        <MetadataList columns="single">
                          <MetadataListItem label="GST Mode">{config.outlet_settings.gst_registration_type}</MetadataListItem>
                          <MetadataListItem label="Tax Pricing">{config.outlet_settings.tax_pricing_mode}</MetadataListItem>
                          <MetadataListItem label="Invoice Template"><Text type="code">{config.outlet_settings.invoice_number_template}</Text></MetadataListItem>
                          <MetadataListItem label="KOT Prefix"><Text type="code">{config.outlet_settings.kot_prefix}</Text></MetadataListItem>
                          <MetadataListItem label="Synced Staff / Roles">{config.staff_count} staff · {config.roles_count} roles</MetadataListItem>
                          <MetadataListItem label="Tax Groups / Stations">{config.tax_groups.length} taxes · {config.kitchen_stations.length} stations</MetadataListItem>
                        </MetadataList>
                      ) : (
                        <Text color="secondary">Press Sync Now to pull outlet billing configuration.</Text>
                      )}
                    </VStack>
                  </Card>

                  <Card padding={5}>
                    <VStack gap={3}>
                      <HStack gap={2} vAlign="center">
                        <Icon icon={Database} />
                        <Heading level={4}>Local SQLite Database (DPAPI)</Heading>
                      </HStack>
                      <MetadataList columns="single">
                        <MetadataListItem label="Journal Mode"><Token label={status.db.journal_mode.toUpperCase()} color="green" size="sm" /></MetadataListItem>
                        <MetadataListItem label="Integrity"><Token label={(status.db.integrity || 'ok').toUpperCase()} color={status.db.integrity === 'ok' ? 'green' : 'red'} size="sm" /></MetadataListItem>
                        <MetadataListItem label="Size">{Math.round(status.db.size_bytes / 1024)} KB</MetadataListItem>
                        <MetadataListItem label="Last Backup">
                          {status.db.last_backup ? formatUnixDateTimeIST(status.db.last_backup.created_at) : 'Scheduled shortly'}
                        </MetadataListItem>
                      </MetadataList>
                      <HStack gap={2} wrap="wrap">
                        <Button label="Backup Local DB" size="sm" variant="secondary" isLoading={backupBusy} clickAction={handleBackupNow} />
                        <Button
                          label="Export Diagnostics"
                          size="sm"
                          variant="secondary"
                          icon={<Icon icon={Download} size="sm" />}
                          clickAction={async () => {
                            const r = await electron.exportDiagnostics();
                            if (r.ok) toast({ type: 'info', body: 'Diagnostics exported.' });
                          }}
                        />
                      </HStack>
                    </VStack>
                  </Card>

                  <Card padding={5}>
                    <VStack gap={3}>
                      <Heading level={4}>Startup & Display</Heading>
                      <Switch
                        label="Launch automatically on startup"
                        description="Starts Rasava Orbit when Windows logs in."
                        value={settings.launchOnStartup}
                        onChange={async (checked) => setSettings(await electron.saveSettings({ ...settings, launchOnStartup: checked }))}
                      />
                      <Switch
                        label="Start in fullscreen kiosk mode"
                        description="Opens maximized with no window border (F11 toggles)."
                        value={settings.startInFullScreen}
                        onChange={async (checked) => setSettings(await electron.saveSettings({ ...settings, startInFullScreen: checked }))}
                      />
                    </VStack>
                  </Card>
                </Grid>

                <Section variant="section" padding={4}>
                  <VStack gap={3}>
                    <Heading level={4}>Local Sync Activity</Heading>
                    <Table<SyncLogRow> data={logs} columns={logColumns} idKey="id" hasHover />
                  </VStack>
                </Section>
              </VStack>
            )}

            {route === 'tables' && (
              <TablesPage floorplan={floorplan} onSyncNow={() => void handleSyncNow(false)} />
            )}
            {route === 'orders' && (
              <EmptyState title="Orders & Billing (Milestone 2C)" description="Offline-first KOT, split/merge/move bills, and FIFO outbox sync." icon={<Icon icon={ClipboardList} size="lg" />} />
            )}
            {route === 'kots' && (
              <EmptyState title="Running KOTs (Milestone 2C)" description="Kitchen station routing and KDS status board." icon={<Icon icon={Flame} size="lg" />} />
            )}
            {route === 'customers' && (
              <EmptyState title="Customers & Khata Credits (Milestone 2C)" description="Customer directory and append-only credit ledger." icon={<Icon icon={Users} size="lg" />} />
            )}
            {route === 'reservations' && (
              <EmptyState title="Reservations (Milestone 2C)" description="Upcoming bookings and table assignment." icon={<Icon icon={CalendarClock} size="lg" />} />
            )}
            {route === 'waitlist' && (
              <EmptyState title="Waitlist (Milestone 2C)" description="Walk-in queue and quoted wait times." icon={<Icon icon={Clock} size="lg" />} />
            )}
            {route === 'menu' && (
              <MenuPage
                menu={menu}
                onSyncNow={() => void handleSyncNow(false)}
                onToggleAvailability={async (itemId, nextAvail) => {
                  const res = await electron.bridge<{ synced_cloud: boolean }>(
                    `/local/menu/${itemId}/availability`,
                    { method: 'POST', body: { is_available: nextAvail } },
                  );
                  if (!res.ok) throw new Error(res.error?.message || 'Failed to update stock');
                  await loadAll();
                  toast({
                    type: 'info',
                    body: res.data?.synced_cloud
                      ? `Updated & synced to Rasava Cloud.`
                      : `Saved locally (will sync when online).`,
                  });
                }}
              />
            )}
            {route === 'reports' && (
              <EmptyState title="Shifts & Day-End Z-Report (Milestone 2D)" description="X-Report, cash denominations, and Cloud reconciliation checksum." icon={<Icon icon={Users} size="lg" />} />
            )}
          </LayoutContent>
        }
      />

      {unlinkDialog}
    </PosShell>
  );
}
