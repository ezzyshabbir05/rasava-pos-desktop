import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AppShell } from '@astryxdesign/core/AppShell';
import { AspectRatio } from '@astryxdesign/core/AspectRatio';
import { Avatar } from '@astryxdesign/core/Avatar';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Center } from '@astryxdesign/core/Center';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { DropdownMenu, DropdownMenuDivider, DropdownMenuItem } from '@astryxdesign/core/DropdownMenu';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { Grid } from '@astryxdesign/core/Grid';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, Layout, LayoutContent, LayoutHeader, StackItem, VStack } from '@astryxdesign/core/Layout';
import { Link } from '@astryxdesign/core/Link';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Section } from '@astryxdesign/core/Section';
import { SideNav, SideNavItem, SideNavSection, useSideNavCollapse } from '@astryxdesign/core/SideNav';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { Token } from '@astryxdesign/core/Token';
import {
  Database,
  History,
  KeyRound,
  Moon,
  RefreshCw,
  Settings,
  ShieldAlert,
  Store,
  Sun,
  Unlink,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { LoginBackground } from './components/LoginBackground.tsx';
import { LogoLoading } from './components/LogoLoading.tsx';
import { WindowTitleBar } from './components/WindowTitleBar.tsx';
import { RasavaLogo } from './icons.tsx';
import { useThemeMode } from './lib/theme.tsx';

const COVER_IMAGE_URL = './Rasava_Login_Image.png';

interface LocalStatus {
  paired: boolean;
  license_state: string;
  default_api_url?: string;
  api_base_url?: string;
  days_remaining?: number;
  lease_kid?: string | null;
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
    timezone: string;
    financial_year_start: number;
    day_cutoff_hour: number;
    synced_at: number;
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
  };
}

interface SyncLogRow extends Record<string, unknown> {
  id: number;
  event_type: string;
  status: string;
  message: string;
  created_at: number;
}

type DesktopTab = 'overview' | 'logs' | 'device';
type TokenColor = 'default' | 'red' | 'orange' | 'yellow' | 'green' | 'teal' | 'cyan' | 'blue' | 'purple' | 'pink' | 'gray';

function formatUnixIST(unixSec?: number | null): string {
  if (!unixSec) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(new Date(unixSec * 1000));
}

function formatUnixDateTimeIST(unixSec?: number | null): string {
  if (!unixSec) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(unixSec * 1000));
}

function stateBadge(state: string): { label: string; color: TokenColor } {
  switch (state) {
    case 'ACTIVE':
      return { label: 'Active', color: 'green' };
    case 'GRACE_PERIOD':
      return { label: 'Grace Period', color: 'yellow' };
    case 'EXPIRED_LOCK':
      return { label: 'Expired', color: 'red' };
    case 'SUSPENDED':
      return { label: 'Suspended', color: 'purple' };
    case 'REVOKED':
      return { label: 'Revoked', color: 'red' };
    case 'CLOCK_TAMPER_LOCK':
      return { label: 'Clock Tampered', color: 'red' };
    case 'TAMPERED_LOCK':
      return { label: 'Signature Invalid', color: 'red' };
    default:
      return { label: state, color: 'gray' };
  }
}

function TerminalUserMenu({
  outletName,
  deviceName,
  deviceCode,
  onSyncNow,
  onOpenUnlink,
}: {
  outletName: string;
  deviceName: string;
  deviceCode: string;
  onSyncNow: () => void;
  onOpenUnlink: () => void;
}) {
  const { mode, toggleMode } = useThemeMode();
  const { isCollapsed } = useSideNavCollapse();

  return (
    <DropdownMenu
      placement={isCollapsed ? 'end' : 'above'}
      alignment="start"
      menuWidth={260}
      renderTrigger={(triggerProps) => (
        <Avatar name={outletName} size={28} shape="circle" {...triggerProps} />
      )}
      header={
        <HStack gap={3} vAlign="center" paddingInline={2} paddingBlock={1.5}>
          <Avatar name={outletName} size={40} shape="circle" />
          <VStack gap={0.5} style={{ minWidth: 0, flex: 1 }}>
            <Text weight="semibold" maxLines={1}>
              {outletName}
            </Text>
            <Text type="label" color="secondary" maxLines={1}>
              {deviceName} · {deviceCode}
            </Text>
          </VStack>
        </HStack>
      }
    >
      <DropdownMenuDivider />
      <DropdownMenuItem icon={RefreshCw} label="Sync License Now" onClick={onSyncNow} />
      <DropdownMenuItem
        icon={mode === 'dark' ? Sun : Moon}
        label={mode === 'dark' ? 'Light Mode' : 'Dark Mode'}
        onClick={toggleMode}
      />
      <DropdownMenuDivider />
      <DropdownMenuItem
        icon={Unlink}
        label="Unlink This PC"
        variant="destructive"
        onClick={onOpenUnlink}
      />
    </DropdownMenu>
  );
}

export default function App() {
  const toast = useToast();
  const electron = window.rasavaElectron;

  const [booting, setBooting] = useState(true);
  const [status, setStatus] = useState<LocalStatus | null>(null);
  const [logs, setLogs] = useState<SyncLogRow[]>([]);
  const [tab, setTab] = useState<DesktopTab>('overview');
  const [busy, setBusy] = useState(false);

  // Pair form
  const [syncCode, setSyncCode] = useState('');
  const [deviceName, setDeviceName] = useState('Main Counter PC');
  const [apiUrl, setApiUrl] = useState('https://api.rasava.in');
  const [appVersion, setAppVersion] = useState('0.1.0');
  const [osInfo, setOsInfo] = useState('');
  const [pairError, setPairError] = useState<string | null>(null);
  const [confirmUnlink, setConfirmUnlink] = useState(false);

  const loadStatus = useCallback(async () => {
    if (!electron) return;
    const res = await electron.bridge<LocalStatus>('/local/status');
    if (res.ok && res.data) {
      setStatus(res.data);
      if (res.data.paired) {
        const logRes = await electron.bridge<{ logs: SyncLogRow[] }>('/local/sync-logs');
        if (logRes.ok && logRes.data) setLogs(logRes.data.logs);
      }
    }
  }, [electron]);

  useEffect(() => {
    (async () => {
      try {
        if (electron) {
          const meta = await electron.getMeta();
          setDeviceName(meta.defaultDeviceName);
          setApiUrl(meta.defaultApiUrl);
          setAppVersion(meta.appVersion);
          setOsInfo(meta.osInfo);
          await loadStatus();
        }
      } finally {
        setBooting(false);
      }
    })();
  }, [electron, loadStatus]);

  async function handlePair(e: FormEvent) {
    e.preventDefault();
    if (!electron) return;
    setPairError(null);
    if (!syncCode.trim()) {
      setPairError('Enter your 12-character Sync Code from app.rasava.in or admin.rasava.in.');
      return;
    }
    setBusy(true);
    try {
      const res = await electron.bridge<LocalStatus>('/local/pair', {
        method: 'POST',
        body: {
          sync_code: syncCode,
          device_name: deviceName,
          api_base_url: apiUrl,
          os_info: osInfo,
          app_version: appVersion,
        },
      });
      if (!res.ok || !res.data) {
        setPairError(res.error?.message || 'Pairing failed');
        return;
      }
      setStatus(res.data);
      setSyncCode('');
      toast({ type: 'info', body: `Connected to ${res.data.outlet?.trade_name}` });
      const logRes = await electron.bridge<{ logs: SyncLogRow[] }>('/local/sync-logs');
      if (logRes.ok && logRes.data) setLogs(logRes.data.logs);
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncNow() {
    if (!electron) return;
    setBusy(true);
    try {
      const res = await electron.bridge<LocalStatus>('/local/sync', { method: 'POST' });
      if (!res.ok || !res.data) {
        toast({ type: 'error', body: res.error?.message || 'Sync failed' });
        return;
      }
      setStatus(res.data);
      toast({
        type: res.data.online === false ? 'error' : 'info',
        body: res.data.sync_message || 'Sync completed',
      });
      const logRes = await electron.bridge<{ logs: SyncLogRow[] }>('/local/sync-logs');
      if (logRes.ok && logRes.data) setLogs(logRes.data.logs);
    } finally {
      setBusy(false);
    }
  }

  async function handleUnlink() {
    if (!electron) return;
    setBusy(true);
    try {
      const res = await electron.bridge<LocalStatus>('/local/unlink', { method: 'POST' });
      if (res.ok && res.data) {
        setStatus(res.data);
        setLogs([]);
        setConfirmUnlink(false);
        toast({ type: 'info', body: 'This PC has been unlinked.' });
      }
    } finally {
      setBusy(false);
    }
  }

  const logColumns: TableColumn<SyncLogRow>[] = [
    {
      key: 'created_at',
      header: 'Time (IST)',
      width: pixel(165),
      renderCell: (l) => <Text>{formatUnixDateTimeIST(l.created_at)}</Text>,
    },
    {
      key: 'event_type',
      header: 'Event',
      width: pixel(120),
      renderCell: (l) => <Token label={l.event_type} color="gray" size="sm" />,
    },
    {
      key: 'status',
      header: 'Status',
      width: pixel(110),
      renderCell: (l) => (
        <Token
          label={l.status}
          color={l.status === 'SUCCESS' ? 'green' : l.status === 'OFFLINE' ? 'yellow' : 'red'}
          size="sm"
        />
      ),
    },
    {
      key: 'message',
      header: 'Details',
      width: proportional(2, { minWidth: 220 }),
    },
  ];

  // Boot Screen — Shimmer Logo on Warm Rasava Canvas
  if (booting) {
    return (
      <LoginBackground>
        <Layout
          height="fill"
          style={{ background: 'transparent' }}
          header={<WindowTitleBar surfaceMode="transparent" />}
          content={
            <LayoutContent padding={0} isScrollable={false}>
              <LogoLoading label="Starting Rasava Orbit & local SQLite engine..." />
            </LayoutContent>
          }
        />
      </LoginBackground>
    );
  }

  // Screen 1 — Split-Card Sync Code Login (inspired directly by Rasava-The-Great)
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
                    {/* Form Column */}
                    <VStack gap={6} height="100%" justify="between">
                      <HStack gap={2} vAlign="center" justify="between" width="100%">
                        <HStack gap={2} vAlign="center">
                          <Icon icon={RasavaLogo} color="accent" />
                          <Heading level={5} weight="bold">
                            Rasava
                          </Heading>
                        </HStack>
                        <Token
                          label={status?.db.journal_mode?.toUpperCase() || 'WAL'}
                          color="green"
                          size="sm"
                        />
                      </HStack>

                      <StackItem size="fill">
                        <Center axis="both" height="100%" width="100%">
                          <form onSubmit={handlePair} style={{ width: '100%' }} noValidate>
                            <VStack gap={5} width="100%">
                              <VStack gap={1.5} width="100%">
                                <Heading level={2} weight="bold">
                                  Link your terminal
                                </Heading>
                                <Text color="secondary" size="sm">
                                  Enter your Sync Code from Rasava Dashboard to connect this PC.
                                </Text>
                              </VStack>

                              <FormLayout>
                                <TextInput
                                  label="Sync Code"
                                  placeholder="ABCD-EFGH-JKLM"
                                  value={syncCode}
                                  onChange={(v) => {
                                    setSyncCode(v.toUpperCase());
                                    if (pairError) setPairError(null);
                                  }}
                                  status={pairError ? { type: 'error', message: pairError } : undefined}
                                  startIcon={KeyRound}
                                  size="lg"
                                  width="100%"
                                  isRequired
                                />
                                <TextInput
                                  label="Terminal Name"
                                  placeholder="Main Cash Counter"
                                  value={deviceName}
                                  onChange={setDeviceName}
                                  size="lg"
                                  width="100%"
                                  isRequired
                                />
                              </FormLayout>

                              <Collapsible trigger="Advanced Server Settings" defaultIsOpen={false}>
                                <TextInput
                                  label="Cloud API URL"
                                  value={apiUrl}
                                  onChange={setApiUrl}
                                  placeholder="https://api.rasava.in"
                                  width="100%"
                                />
                              </Collapsible>

                              <Button
                                type="submit"
                                label="Connect Terminal"
                                variant="primary"
                                size="lg"
                                width="100%"
                                isLoading={busy}
                                icon={<Icon icon={KeyRound} size="sm" />}
                              />
                            </VStack>
                          </form>
                        </Center>
                      </StackItem>

                      <VStack hAlign="center" width="100%">
                        <Text type="supporting" color="secondary" justify="center">
                          Connected to <Link href="https://rasava.in" type="supporting">{apiUrl}</Link>
                        </Text>
                      </VStack>
                    </VStack>

                    {/* Split Image Column */}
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

  const badge = stateBadge(status.license_state);
  const isLocked = ['EXPIRED_LOCK', 'SUSPENDED', 'REVOKED', 'CLOCK_TAMPER_LOCK', 'TAMPERED_LOCK'].includes(
    status.license_state,
  );
  const outlet = status.outlet!;
  const device = status.device!;
  const lic = status.license!;

  // Hard Lock Screen (Tamper / Clock Rollback / Expired / Suspended / Revoked)
  if (isLocked) {
    const lockMsg =
      status.license_state === 'TAMPERED_LOCK'
        ? 'Local license signature verification failed. Please check online or re-link this PC.'
        : status.license_state === 'CLOCK_TAMPER_LOCK'
          ? 'System clock appears to have moved backward. Restore accurate date/time and sync online.'
          : status.license_state === 'REVOKED'
            ? 'This terminal was revoked from the web dashboard. Unlink and enter a new Sync Code.'
            : status.license_state === 'SUSPENDED'
              ? 'This outlet license is currently suspended by Rasava Admin.'
              : 'This outlet license and grace period have expired. Please renew to resume.';

    return (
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
                    <Token label={badge.label} color={badge.color} />
                    <Banner status="error" title="Terminal Locked" description={lockMsg} />
                    <HStack gap={2} wrap="wrap" justify="center">
                      <Button
                        label="Check License Online"
                        variant="primary"
                        icon={<Icon icon={RefreshCw} size="sm" />}
                        isLoading={busy}
                        clickAction={handleSyncNow}
                      />
                      <Button
                        label="Unlink This PC"
                        variant="secondary"
                        icon={<Icon icon={Unlink} size="sm" />}
                        onClick={() => setConfirmUnlink(true)}
                      />
                    </HStack>
                  </VStack>
                </Card>
              </Center>
            </LayoutContent>
          }
        />
        <Dialog isOpen={confirmUnlink} onOpenChange={setConfirmUnlink} width={420} purpose="form">
          <VStack gap={4}>
            <DialogHeader
              title="Unlink This PC?"
              subtitle="Clears local device identity and license cache."
              onOpenChange={setConfirmUnlink}
            />
            <HStack justify="end" gap={2}>
              <Button label="Cancel" variant="secondary" onClick={() => setConfirmUnlink(false)} />
              <Button label="Unlink" variant="destructive" isLoading={busy} clickAction={handleUnlink} />
            </HStack>
          </VStack>
        </Dialog>
      </LoginBackground>
    );
  }

  // Paired Workspace Shell — Matches Rasava-The-Great DashboardShell
  return (
    <AppShell
      variant="elevated"
      contentPadding={0}
      height="fill"
      topNav={<WindowTitleBar surfaceMode="transparent" />}
      banner={
        status.license_state === 'GRACE_PERIOD' ? (
          <Banner
            status="warning"
            container="section"
            title="License in Grace Period"
            description={`Expired on ${formatUnixIST(lic.valid_until_utc)}. Grace ends ${formatUnixIST(lic.grace_until_utc)}. Please renew soon.`}
            endContent={
              <Button
                label="Check License"
                variant="secondary"
                size="sm"
                isLoading={busy}
                clickAction={handleSyncNow}
              />
            }
          />
        ) : undefined
      }
      sideNav={
        <SideNav
          collapsible={{ defaultIsCollapsed: false }}
          topContent={
            <Button
              label="Sync Now"
              icon={<Icon icon={RefreshCw} size="sm" />}
              variant="primary"
              width="100%"
              isLoading={busy}
              clickAction={handleSyncNow}
            />
          }
          footerIcons={
            <TerminalUserMenu
              outletName={outlet.trade_name}
              deviceName={device.device_name}
              deviceCode={device.device_code}
              onSyncNow={() => void handleSyncNow()}
              onOpenUnlink={() => setConfirmUnlink(true)}
            />
          }
        >
          <SideNavSection title="Terminal">
            <SideNavItem
              label="Overview"
              icon={Store}
              isSelected={tab === 'overview'}
              onClick={() => setTab('overview')}
            />
            <SideNavItem
              label="Sync Logs"
              icon={History}
              isSelected={tab === 'logs'}
              endContent={<Badge label={String(logs.length)} variant="neutral" />}
              onClick={() => setTab('logs')}
            />
            <SideNavItem
              label="Device & DB"
              icon={Settings}
              isSelected={tab === 'device'}
              onClick={() => setTab('device')}
            />
          </SideNavSection>
        </SideNav>
      }
    >
      <Layout
        height="fill"
        header={
          <LayoutHeader hasDivider padding={4}>
            <HStack justify="between" vAlign="center" wrap="wrap" gap={3}>
              <VStack gap={1}>
                <HStack gap={2} vAlign="center" wrap="wrap">
                  <Heading level={3} weight="bold">
                    {outlet.trade_name}
                  </Heading>
                  <Token label={badge.label} color={badge.color} size="sm" />
                  <Token
                    label={status.online === false ? 'Offline Mode' : 'Online Ready'}
                    color={status.online === false ? 'yellow' : 'teal'}
                    icon={<Icon icon={status.online === false ? WifiOff : Wifi} size="xsm" />}
                    size="sm"
                  />
                </HStack>
                <Text color="secondary" size="sm">
                  {outlet.outlet_code} · {outlet.city}, {outlet.state_name} · {device.device_name}
                </Text>
              </VStack>
              <Button
                label="Sync Now"
                variant="secondary"
                icon={<Icon icon={RefreshCw} size="sm" />}
                isLoading={busy}
                clickAction={handleSyncNow}
              />
            </HStack>
          </LayoutHeader>
        }
        content={
          <LayoutContent padding={6}>
            <VStack gap={5}>
              {tab === 'overview' && (
                <VStack gap={5}>
                  <Grid columns={{ minWidth: 200, max: 4, repeat: 'fit' }} gap={4}>
                    <Card padding={4}>
                      <VStack gap={1}>
                        <Text color="secondary" size="sm">Offline License</Text>
                        <Token label={badge.label} color={badge.color} size="sm" />
                        <Text color="secondary" size="sm">Ed25519 verified locally</Text>
                      </VStack>
                    </Card>
                    <Card padding={4}>
                      <VStack gap={1}>
                        <Text color="secondary" size="sm">Active Plan</Text>
                        <Heading level={4}>{lic.plan_name || '—'}</Heading>
                        <Text color="secondary" size="sm">Lease v{status.lease_version ?? 1}</Text>
                      </VStack>
                    </Card>
                    <Card padding={4}>
                      <VStack gap={1}>
                        <Text color="secondary" size="sm">Valid Until (IST)</Text>
                        <Heading level={4}>{formatUnixIST(lic.valid_until_utc)}</Heading>
                        <Text color="secondary" size="sm">{status.days_remaining ?? 0} days remaining</Text>
                      </VStack>
                    </Card>
                    <Card padding={4}>
                      <VStack gap={1}>
                        <Text color="secondary" size="sm">Last Cloud Sync</Text>
                        <Heading level={4}>{formatUnixIST(lic.last_cloud_sync_utc)}</Heading>
                        <Text color="secondary" size="sm">Works fully offline</Text>
                      </VStack>
                    </Card>
                  </Grid>

                  <Section variant="section" padding={4}>
                    <VStack gap={3}>
                      <Heading level={4}>Outlet Profile (Cached Locally)</Heading>
                      <MetadataList columns="multi">
                        <MetadataListItem label="Legal Name">{outlet.legal_name}</MetadataListItem>
                        <MetadataListItem label="Outlet Code">{outlet.outlet_code}</MetadataListItem>
                        <MetadataListItem label="GSTIN">{outlet.gstin || 'Unregistered / None'}</MetadataListItem>
                        <MetadataListItem label="State Code">{outlet.gst_state_code || '—'}</MetadataListItem>
                        <MetadataListItem label="FSSAI">{outlet.fssai_number || '—'}</MetadataListItem>
                        <MetadataListItem label="Phone">{outlet.phone}</MetadataListItem>
                        <MetadataListItem label="Address">
                          {outlet.address_line1}, {outlet.city}, {outlet.state_name} - {outlet.pincode}
                        </MetadataListItem>
                        <MetadataListItem label="Day Cutoff">
                          {String(outlet.day_cutoff_hour).padStart(2, '0')}:00 AM IST
                        </MetadataListItem>
                      </MetadataList>
                    </VStack>
                  </Section>
                </VStack>
              )}

              {tab === 'logs' && (
                <VStack gap={3}>
                  <Heading level={4}>Local Sync Activity</Heading>
                  {logs.length === 0 ? (
                    <EmptyState
                      title="No sync logs yet"
                      description="Pairing and cloud heartbeat events appear here."
                      icon={<Icon icon={History} size="lg" />}
                    />
                  ) : (
                    <Table<SyncLogRow> data={logs} columns={logColumns} idKey="id" hasHover />
                  )}
                </VStack>
              )}

              {tab === 'device' && (
                <Grid columns={{ minWidth: 280, max: 2, repeat: 'fit' }} gap={4}>
                  <Card padding={5}>
                    <VStack gap={3}>
                      <Heading level={4}>Terminal Identity</Heading>
                      <MetadataList columns="single">
                        <MetadataListItem label="Device Name">{device.device_name}</MetadataListItem>
                        <MetadataListItem label="Device Code">
                          <Text type="code">{device.device_code}</Text>
                        </MetadataListItem>
                        <MetadataListItem label="Role">{device.device_role}</MetadataListItem>
                        <MetadataListItem label="Paired At">{formatUnixDateTimeIST(device.paired_at)}</MetadataListItem>
                        <MetadataListItem label="Cloud API">
                          <Text type="code">{status.api_base_url}</Text>
                        </MetadataListItem>
                        <MetadataListItem label="Lease Key ID">
                          <Text type="code">{status.lease_kid || '—'}</Text>
                        </MetadataListItem>
                      </MetadataList>
                    </VStack>
                  </Card>

                  <Card padding={5}>
                    <VStack gap={3}>
                      <HStack gap={2} vAlign="center">
                        <Icon icon={Database} />
                        <Heading level={4}>Local SQLite Database</Heading>
                      </HStack>
                      <MetadataList columns="single">
                        <MetadataListItem label="Journal Mode">
                          <Token label={status.db.journal_mode.toUpperCase()} color="green" size="sm" />
                        </MetadataListItem>
                        <MetadataListItem label="File Size">
                          {`${Math.round(status.db.size_bytes / 1024)} KB`}
                        </MetadataListItem>
                        <MetadataListItem label="Path">
                          <Text type="code">{status.db.path}</Text>
                        </MetadataListItem>
                      </MetadataList>
                    </VStack>
                  </Card>
                </Grid>
              )}
            </VStack>
          </LayoutContent>
        }
      />

      <Dialog isOpen={confirmUnlink} onOpenChange={setConfirmUnlink} width={440} purpose="form">
        <VStack gap={4}>
          <DialogHeader
            title="Unlink This PC?"
            subtitle="Clears local device identity, outlet cache, and license lease from this computer."
            onOpenChange={setConfirmUnlink}
          />
          <HStack justify="end" gap={2}>
            <Button label="Cancel" variant="secondary" onClick={() => setConfirmUnlink(false)} />
            <Button label="Unlink PC" variant="destructive" isLoading={busy} clickAction={handleUnlink} />
          </HStack>
        </VStack>
      </Dialog>
    </AppShell>
  );
}
