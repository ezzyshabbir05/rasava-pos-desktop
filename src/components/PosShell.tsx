import { useId, useState, type ComponentType, type FormEvent, type ReactNode } from 'react';
import { AppShell } from '@astryxdesign/core/AppShell';
import { Avatar } from '@astryxdesign/core/Avatar';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { ClickableCard } from '@astryxdesign/core/ClickableCard';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import {
  DropdownMenu,
  DropdownMenuDivider,
  DropdownMenuItem,
} from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { HStack, Layout, LayoutContent, LayoutFooter, StackItem, VStack } from '@astryxdesign/core/Layout';
import {
  SideNav,
  SideNavItem,
  SideNavSection,
  useSideNavCollapse,
  useSideNavRenderMode,
} from '@astryxdesign/core/SideNav';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import {
  BarChart3,
  BookOpenText,
  CalendarClock,
  ClipboardList,
  Clock,
  Flame,
  KeyRound,
  LogOut,
  Moon,
  Plus,
  Settings,
  ShoppingBag,
  Sun,
  Truck,
  Unlink,
  Users,
  UtensilsCrossed,
} from './icons.tsx';
import { WindowTitleBar } from './WindowTitleBar.tsx';
import { PinPadInput } from './PinPadInput.tsx';
import {
  readRememberedStaff,
  rememberStaffSession,
  type RememberedStaffProfile,
} from '../lib/remembered-staff.ts';
import { useThemeMode } from '../lib/theme.tsx';
import type { OrderChannelDto } from '../lib/bridge-types.ts';
import {
  getRouteDisplayTitle,
  isRouteVisibleByCapability,
  type ResolvedDesktopCapabilities,
} from '../lib/capabilities.ts';
import {
  hasAnyPermission,
  hasPermission,
  NAV_GROUP_LABELS,
  ROUTE_MANIFEST,
  type NavGroupId,
  type StaffSession,
  type WorkspaceRouteId,
} from '../lib/permissions.ts';
import type { BridgeLifecycleState } from '../vite-env.d.ts';

const ROUTE_ICONS: Record<WorkspaceRouteId, ComponentType<{ className?: string }>> = {
  tables: UtensilsCrossed,
  orders: ClipboardList,
  kots: Flame,
  customers: Users,
  reservations: CalendarClock,
  waitlist: Clock,
  menu: BookOpenText,
  reports: BarChart3,
  settings: Settings,
};

export interface PosShellProps {
  outletName: string;
  deviceCode: string;
  deviceName: string;
  isSecondary?: boolean;
  session: StaffSession | null;
  syncState: 'LIVE' | 'ONLINE' | 'ERROR' | 'OFFLINE';
  lastSyncError?: string | null;
  bridgeState: BridgeLifecycleState;
  clockSkewSecs: number;
  licenseState: string;
  graceDesc?: string;
  activeRoute: WorkspaceRouteId;
  syncBusy: boolean;
  openOrdersCount?: number;
  runningKotsCount?: number;
  failedPrintJobsCount?: number;
  capabilities?: ResolvedDesktopCapabilities;
  orderChannels?: OrderChannelDto[];
  appUpdateStatus?: string;
  appUpdateLatestVersion?: string;
  appUpdateDownloadUrl?: string;
  onCheckUpdate?: () => void;
  onRetryPrintJobs?: () => void;
  onDismissPrintJobs?: () => void;
  onSelectRoute: (route: WorkspaceRouteId) => void;
  onNewOrder?: (channel: string) => void;
  onSyncNow: () => void;
  onRestartBridge: () => void;
  onOpenUnlink: () => void;
  onSessionChanged: (next: StaffSession) => void;
  onLoggedOut: () => void;
  children: ReactNode;
}

function CreateOrderButton({
  onSelectRoute,
  onNewOrder,
  orderChannels,
  capabilities,
}: {
  onSelectRoute: (r: WorkspaceRouteId) => void;
  onNewOrder?: (channel: string) => void;
  orderChannels?: OrderChannelDto[];
  capabilities?: ResolvedDesktopCapabilities;
}) {
  const { isCollapsed } = useSideNavCollapse();
  const activeChannels = (orderChannels ?? []).filter((c) => c.is_active);
  const showTablesLink = !capabilities || capabilities.tableManagementMode !== 'OFF';
  const nonTableChannels = activeChannels.filter((c) => !c.requires_table);

  return (
    <DropdownMenu
      placement={isCollapsed ? 'end' : 'below'}
      alignment="start"
      menuWidth={220}
      renderTrigger={(triggerProps) => (
        <Button
          label="New Order"
          icon={<Icon icon={Plus} size="sm" />}
          variant="primary"
          isIconOnly={isCollapsed}
          width={isCollapsed ? undefined : '100%'}
          {...triggerProps}
        />
      )}
    >
      {nonTableChannels.length > 0 ? (
        nonTableChannels.map((ch) => (
          <DropdownMenuItem
            key={ch.code}
            icon={ch.requires_address || ch.requires_rider ? Truck : ShoppingBag}
            label={`New ${ch.label}`}
            onClick={() => (onNewOrder ? onNewOrder(ch.code) : onSelectRoute('orders'))}
          />
        ))
      ) : (
        <>
          <DropdownMenuItem
            icon={ShoppingBag}
            label="New Takeaway"
            onClick={() => (onNewOrder ? onNewOrder('TAKEAWAY') : onSelectRoute('orders'))}
          />
          <DropdownMenuItem
            icon={Truck}
            label="New Delivery"
            onClick={() => (onNewOrder ? onNewOrder('DELIVERY') : onSelectRoute('orders'))}
          />
        </>
      )}
      {showTablesLink && (
        <>
          <DropdownMenuDivider />
          <DropdownMenuItem
            icon={UtensilsCrossed}
            label={`New ${capabilities?.labels.dineIn || 'Dine-In'} (Tables)`}
            onClick={() => onSelectRoute('tables')}
          />
        </>
      )}
    </DropdownMenu>
  );
}

function UserFooterMenu({
  outletName,
  deviceCode,
  deviceName,
  isSecondary = false,
  session,
  onSelectRoute,
  onOpenUnlink,
  onSessionChanged,
  onLoggedOut,
}: {
  outletName: string;
  deviceCode: string;
  deviceName: string;
  isSecondary?: boolean;
  session: StaffSession | null;
  onSelectRoute: (r: WorkspaceRouteId) => void;
  onOpenUnlink: () => void;
  onSessionChanged: (next: StaffSession) => void;
  onLoggedOut: () => void;
}) {
  const toast = useToast();
  const electron = window.rasavaElectron;
  const { mode, toggleMode } = useThemeMode();
  const renderMode = useSideNavRenderMode();
  const { isCollapsed } = useSideNavCollapse();
  const [switchOpen, setSwitchOpen] = useState(false);
  const [switchRemembered, setSwitchRemembered] = useState<RememberedStaffProfile[]>([]);
  const [switchSelected, setSwitchSelected] = useState<RememberedStaffProfile | null>(null);
  const [switchUser, setSwitchUser] = useState('');
  const [switchPin, setSwitchPin] = useState('');
  const [switchErr, setSwitchErr] = useState<string | null>(null);
  const [switchBusy, setSwitchBusy] = useState(false);
  const switchFormId = useId();

  const placement =
    renderMode === 'topbar' ? 'below' : renderMode === 'default' && isCollapsed ? 'end' : 'above';
  const alignment =
    renderMode === 'topbar' || (renderMode === 'default' && isCollapsed) ? 'end' : 'start';

  const displayName = session?.name || deviceName || outletName;

  async function performSwitch(targetUsername: string, targetPin: string) {
    if (!electron || switchBusy) return;
    if (!targetUsername.trim() || !/^\d{6}$/.test(targetPin)) {
      setSwitchErr('Enter both username and 6-digit POS PIN.');
      return;
    }
    setSwitchBusy(true);
    setSwitchErr(null);
    try {
      const res = await electron.bridge<StaffSession>('/local/staff/switch', {
        method: 'POST',
        body: { username: targetUsername.trim(), pin: targetPin },
      });
      if (!res.ok || !res.data) {
        setSwitchPin('');
        setSwitchErr(res.error?.message || 'Invalid username or PIN.');
        return;
      }
      rememberStaffSession(res.data);
      onSessionChanged(res.data);
      setSwitchUser('');
      setSwitchPin('');
      setSwitchSelected(null);
      setSwitchOpen(false);
      toast({ type: 'info', body: `Switched operator to ${res.data.name} (${res.data.role_name})` });
    } finally {
      setSwitchBusy(false);
    }
  }

  function handleSwitchOperator(e: FormEvent) {
    e.preventDefault();
    void performSwitch(switchUser, switchPin);
  }

  return (
    <>
      <DropdownMenu
        placement={placement}
        alignment={alignment}
        menuWidth={268}
        renderTrigger={(triggerProps) => (
          <Avatar name={displayName} size={28} shape="circle" {...triggerProps} />
        )}
        header={
          <HStack gap={3} vAlign="center" paddingInline={2} paddingBlock={1.5}>
            <Avatar name={displayName} size={40} shape="circle" />
            <StackItem size="fill">
              <VStack gap={0.5}>
                <HStack gap={1.5} vAlign="center">
                  <Text type="body" weight="semibold" maxLines={1}>
                    {displayName}
                  </Text>
                  {session && <Badge label={session.role_name} variant="info" />}
                </HStack>
                <Text type="label" color="secondary" maxLines={1}>
                  {outletName} · {deviceCode}
                </Text>
              </VStack>
            </StackItem>
          </HStack>
        }
      >
        <DropdownMenuDivider />
        <DropdownMenuItem
          icon={KeyRound}
          label="Switch Operator"
          onClick={() => {
            setSwitchRemembered(readRememberedStaff());
            setSwitchSelected(null);
            setSwitchUser('');
            setSwitchPin('');
            setSwitchErr(null);
            setSwitchOpen(true);
          }}
        />
        <DropdownMenuItem
          icon={mode === 'dark' ? Sun : Moon}
          label={mode === 'dark' ? 'Light Mode' : 'Dark Mode'}
          onClick={toggleMode}
        />
        {hasPermission(session, 'settings.manage') && (
          <DropdownMenuItem icon={Settings} label="Settings" onClick={() => onSelectRoute('settings')} />
        )}
        <DropdownMenuDivider />
        {hasPermission(session, 'settings.manage') && (
          <DropdownMenuItem
            icon={Unlink}
            label={isSecondary ? 'Disconnect from Host' : 'Unlink terminal'}
            variant="destructive"
            onClick={onOpenUnlink}
          />
        )}
        {session && (
          <DropdownMenuItem icon={LogOut} label="Sign out" onClick={onLoggedOut} />
        )}
      </DropdownMenu>

      <Dialog isOpen={switchOpen} onOpenChange={(o) => !o && setSwitchOpen(false)} purpose="form" width={420}>
        <Layout
          header={
            <DialogHeader
              title={switchSelected ? `Switch to ${switchSelected.name}` : 'Switch operator'}
              subtitle={switchSelected ? `@${switchSelected.username} · ${switchSelected.role_name}` : 'Sign in with username and 6-digit PIN'}
              onOpenChange={(o) => !o && setSwitchOpen(false)}
            />
          }
          content={
            <LayoutContent>
              <VStack gap={3} width="100%">
                {switchErr && (
                  <Banner status="error" container="card" title="Switch failed" description={switchErr} />
                )}

                {switchSelected ? (
                  <VStack gap={3} width="100%" hAlign="center">
                    <PinPadInput
                      label="Enter 6-digit POS PIN"
                      value={switchPin}
                      onChange={(next) => {
                        setSwitchPin(next);
                        setSwitchErr(null);
                      }}
                      onComplete={(completedPin) => {
                        void performSwitch(switchSelected.username, completedPin);
                      }}
                      isDisabled={switchBusy}
                      isKeyboardActive={switchOpen}
                    />
                    <Button
                      type="button"
                      label="Back to profiles"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setSwitchSelected(null);
                        setSwitchPin('');
                        setSwitchErr(null);
                      }}
                    />
                  </VStack>
                ) : (
                  <>
                    {switchRemembered.length > 0 && (
                      <VStack gap={2} width="100%">
                        {switchRemembered.map((p) => (
                          <ClickableCard
                            key={p.username}
                            label={`Switch to ${p.name}`}
                            padding={2}
                            width="100%"
                            variant="muted"
                            elevation="none"
                            onClick={() => {
                              setSwitchSelected(p);
                              setSwitchPin('');
                              setSwitchErr(null);
                            }}
                          >
                            <HStack gap={2} vAlign="center" width="100%">
                              <Avatar name={p.name} size={32} shape="circle" />
                              <StackItem size="fill">
                                <VStack gap={0}>
                                  <Text weight="semibold" size="sm">{p.name}</Text>
                                  <Text type="supporting" size="xsm" color="secondary">
                                    @{p.username} · {p.role_name}
                                  </Text>
                                </VStack>
                              </StackItem>
                            </HStack>
                          </ClickableCard>
                        ))}
                      </VStack>
                    )}

                    <form id={switchFormId} onSubmit={handleSwitchOperator} noValidate>
                      <VStack gap={3} width="100%">
                        <TextInput
                          label="Username"
                          placeholder="e.g. rahul"
                          value={switchUser}
                          onChange={(v) => {
                            setSwitchUser(v);
                            setSwitchErr(null);
                          }}
                          width="100%"
                          autoComplete="username"
                          hasAutoFocus={switchRemembered.length === 0}
                          isRequired
                        />
                        <TextInput
                          label="6-digit POS PIN"
                          type="password"
                          inputMode="numeric"
                          placeholder="••••••"
                          value={switchPin}
                          onChange={(v) => {
                            setSwitchPin(v.replace(/\D/g, '').slice(0, 6));
                            setSwitchErr(null);
                          }}
                          width="100%"
                          autoComplete="one-time-code"
                          isRequired
                        />
                      </VStack>
                    </form>
                  </>
                )}
              </VStack>
            </LayoutContent>
          }
          footer={
            <LayoutFooter>
              <HStack gap={2} hAlign="end">
                <Button label="Cancel" variant="secondary" onClick={() => setSwitchOpen(false)} />
                {switchSelected ? (
                  <Button
                    label="Switch Operator"
                    variant="primary"
                    isLoading={switchBusy}
                    isDisabled={switchPin.length !== 6}
                    onClick={() => void performSwitch(switchSelected.username, switchPin)}
                  />
                ) : (
                  <Button
                    label="Switch Operator"
                    variant="primary"
                    type="submit"
                    form={switchFormId}
                    isLoading={switchBusy}
                    isDisabled={!switchUser.trim() || switchPin.length !== 6}
                  />
                )}
              </HStack>
            </LayoutFooter>
          }
        />
      </Dialog>
    </>
  );
}

export function PosShell({
  outletName,
  deviceCode,
  deviceName,
  isSecondary = false,
  session,
  syncState,
  lastSyncError,
  bridgeState,
  clockSkewSecs,
  licenseState,
  graceDesc,
  activeRoute,
  syncBusy,
  openOrdersCount = 0,
  runningKotsCount = 0,
  failedPrintJobsCount = 0,
  capabilities,
  orderChannels,
  appUpdateStatus = 'OK',
  appUpdateLatestVersion,
  appUpdateDownloadUrl,
  onCheckUpdate,
  onRetryPrintJobs,
  onDismissPrintJobs,
  onSelectRoute,
  onNewOrder,
  onSyncNow,
  onRestartBridge,
  onOpenUnlink,
  onSessionChanged,
  onLoggedOut,
  children,
}: PosShellProps) {
  const groups: Array<Exclude<NavGroupId, 'system'>> = ['floor', 'guests', 'backoffice'];
  const showBanner =
    bridgeState !== 'ready' ||
    clockSkewSecs > 300 ||
    licenseState === 'GRACE_PERIOD' ||
    syncState === 'OFFLINE' ||
    syncState === 'ERROR' ||
    failedPrintJobsCount > 0 ||
    appUpdateStatus === 'RECOMMENDED' ||
    appUpdateStatus === 'REQUIRED';

  return (
    <AppShell
      variant="elevated"
      contentPadding={0}
      height="fill"
      topNav={<WindowTitleBar surfaceMode="transparent" />}
      banner={
        showBanner ? (
          <VStack gap={0} width="100%">
            {bridgeState !== 'ready' && (
              <Banner
                status={bridgeState === 'failed' ? 'error' : 'warning'}
                container="section"
                title={bridgeState === 'failed' ? 'Service stopped' : 'Service reconnecting'}
                description="Restoring connection. Please wait."
                endContent={
                  bridgeState === 'failed' ? (
                    <Button label="Restart" size="sm" variant="secondary" clickAction={onRestartBridge} />
                  ) : undefined
                }
              />
            )}
            {clockSkewSecs > 300 && (
              <Banner
                status="warning"
                container="section"
                title="Clock out of sync"
                description={`System time differs by ~${Math.round(clockSkewSecs / 60)} min. Enable Automatic Date & Time.`}
              />
            )}
            {licenseState === 'GRACE_PERIOD' && (
              <Banner
                status="warning"
                container="section"
                title="License expiring soon"
                description={graceDesc || 'Renew your plan to avoid interruption.'}
                endContent={
                  <Button label="Check License" size="sm" variant="secondary" isLoading={syncBusy} clickAction={onSyncNow} />
                }
              />
            )}
            {syncState === 'ERROR' && bridgeState === 'ready' && (
              <Banner
                status="error"
                container="section"
                title="Sync issue"
                description={lastSyncError || 'Unable to sync with Rasava Meridian right now.'}
                endContent={
                  <Button label="Retry" size="sm" variant="secondary" isLoading={syncBusy} clickAction={onSyncNow} />
                }
              />
            )}
            {syncState === 'OFFLINE' && bridgeState === 'ready' && (
              <Banner
                status="info"
                container="section"
                title="Working offline"
                description="Orders and bills continue normally and sync automatically when online."
                endContent={
                  <Button label="Retry" size="sm" variant="secondary" isLoading={syncBusy} clickAction={onSyncNow} />
                }
              />
            )}
            {failedPrintJobsCount > 0 && (
              <Banner
                status="error"
                container="section"
                title={`${failedPrintJobsCount} failed print job(s)`}
                description="Check printer power or connection in Settings."
                endContent={
                  hasPermission(session, 'settings.manage') ? (
                    <HStack gap={1.5}>
                      {onRetryPrintJobs && (
                        <Button label="Retry All" size="sm" variant="secondary" clickAction={onRetryPrintJobs} />
                      )}
                      {onDismissPrintJobs && (
                        <Button label="Dismiss" size="sm" variant="ghost" clickAction={onDismissPrintJobs} />
                      )}
                    </HStack>
                  ) : undefined
                }
              />
            )}
            {(appUpdateStatus === 'RECOMMENDED' || appUpdateStatus === 'REQUIRED') && (
              <Banner
                status={appUpdateStatus === 'REQUIRED' ? 'error' : 'info'}
                container="section"
                title={
                  appUpdateStatus === 'REQUIRED'
                    ? `Update required${appUpdateLatestVersion ? ` (v${appUpdateLatestVersion})` : ''}`
                    : `Update available${appUpdateLatestVersion ? ` (v${appUpdateLatestVersion})` : ''}`
                }
                description={
                  appUpdateStatus === 'REQUIRED'
                    ? 'Please update soon to keep cloud sync and new features working smoothly.'
                    : 'A newer version of Rasava Orbit is ready.'
                }
                endContent={
                  onCheckUpdate || appUpdateDownloadUrl ? (
                    <HStack gap={1.5}>
                      {onCheckUpdate && (
                        <Button label="Update" size="sm" variant="secondary" clickAction={onCheckUpdate} />
                      )}
                      {appUpdateDownloadUrl && (
                        <Button
                          label="Download"
                          size="sm"
                          variant="ghost"
                          onClick={() => window.open(appUpdateDownloadUrl, '_blank', 'noopener,noreferrer')}
                        />
                      )}
                    </HStack>
                  ) : undefined
                }
              />
            )}
          </VStack>
        ) : undefined
      }
      sideNav={
        <SideNav
          collapsible={{ defaultIsCollapsed: false }}
          topContent={
            hasPermission(session, 'pos.order') ? (
              <CreateOrderButton
                onSelectRoute={onSelectRoute}
                onNewOrder={onNewOrder}
                orderChannels={orderChannels}
                capabilities={capabilities}
              />
            ) : undefined
          }
          footerIcons={
            <UserFooterMenu
              outletName={outletName}
              deviceCode={deviceCode}
              deviceName={deviceName}
              isSecondary={isSecondary}
              session={session}
              onSelectRoute={onSelectRoute}
              onOpenUnlink={onOpenUnlink}
              onSessionChanged={onSessionChanged}
              onLoggedOut={onLoggedOut}
            />
          }
        >
          {groups.map((group) => {
            const visible = ROUTE_MANIFEST.filter(
              (item) =>
                item.group === group &&
                item.showInSidebar !== false &&
                hasAnyPermission(session, item.requiredAnyPermissions) &&
                (!capabilities || isRouteVisibleByCapability(item.id, capabilities)),
            );
            if (visible.length === 0) return null;
            return (
              <SideNavSection key={group} title={NAV_GROUP_LABELS[group]}>
                {visible.map((item) => (
                  <SideNavItem
                    key={item.id}
                    label={capabilities ? getRouteDisplayTitle(item.id, item.title, capabilities) : item.title}
                    icon={ROUTE_ICONS[item.id]}
                    isSelected={activeRoute === item.id}
                    endContent={
                      item.id === 'orders' && openOrdersCount > 0 ? (
                        <Badge label={String(openOrdersCount)} variant="neutral" />
                      ) : item.id === 'kots' && runningKotsCount > 0 ? (
                        <Badge label={String(runningKotsCount)} variant="warning" />
                      ) : undefined
                    }
                    onClick={() => onSelectRoute(item.id)}
                  />
                ))}
              </SideNavSection>
            );
          })}
        </SideNav>
      }
    >
      {children}
    </AppShell>
  );
}
