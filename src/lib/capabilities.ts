import type { LocalConfig, TerminalProfileDto } from './bridge-types.ts';
import {
  firstAllowedRoute,
  hasAnyPermission,
  ROUTE_MANIFEST,
  type StaffSession,
  type WorkspaceRouteId,
} from './permissions.ts';

export interface ResolvedDesktopCapabilities {
  outletType: string;
  defaultPosMode: 'TABLES' | 'QUICK_ORDER' | 'ACTIVE_CHECKS' | 'TOKEN_QUEUE' | 'DELIVERY_HUB';
  paymentTiming: 'PAY_FIRST' | 'PAY_LATER' | 'BY_CHANNEL';
  tableManagementMode: 'OFF' | 'SIMPLE_GRID' | 'FULL_FLOORPLAN';
  kotMode: 'FULL' | 'KDS_ONLY' | 'OFF_DIRECT_COUNTER';
  posDensity: 'COMPACT_GRID' | 'STANDARD' | 'VISUAL_CARDS';
  showItemImagesInPos: boolean;
  reservationsEnabled: boolean;
  waitlistEnabled: boolean;
  guestCaptureMode: 'OFF' | 'OPTIONAL' | 'PROMPT_PHONE' | 'REQUIRED_PHONE';
  tokenMode: 'ORDER_SEQ' | 'DAILY_TOKEN' | 'HYBRID';
  kdsWarningMinutes: number;
  kdsOverdueMinutes: number;
  allowedRoutesOverride: string[];
  labels: {
    tables?: string;
    orders?: string;
    kots?: string;
    dineIn?: string;
  };
}

const TERMINAL_PROFILE_KEY = 'rasava.pos.terminal_profile_id';

export function readStoredTerminalProfileId(): string | null {
  try {
    return window.localStorage.getItem(TERMINAL_PROFILE_KEY);
  } catch {
    return null;
  }
}

export function writeStoredTerminalProfileId(id: string | null): void {
  try {
    if (!id) window.localStorage.removeItem(TERMINAL_PROFILE_KEY);
    else window.localStorage.setItem(TERMINAL_PROFILE_KEY, id);
  } catch {
    // ignore storage errors
  }
}

export function pickActiveTerminalProfile(
  config: LocalConfig | null,
  selectedId: string | null,
): TerminalProfileDto | null {
  const list = (config?.terminal_profiles ?? []).filter((p) => p.is_active);
  if (list.length === 0) return null;
  if (selectedId) {
    const match = list.find((p) => p.id === selectedId);
    if (match) return match;
  }
  return list.find((p) => p.is_default) ?? null;
}

export function resolveDesktopCapabilities(
  config: LocalConfig | null,
  profile: TerminalProfileDto | null = null,
): ResolvedDesktopCapabilities {
  const op = config?.outlet_settings?.operational_config;
  const outletType = config?.outlet_type ?? 'DINE_IN';
  const defaultNoTables = ['QSR', 'CLOUD_KITCHEN', 'BAKERY', 'SWEET_SHOP_MITHAI', 'DESSERT_ICE_CREAM', 'FOOD_TRUCK_KIOSK', 'FOOD_COURT', 'CATERING_BANQUET'].includes(outletType);
  const tableMode = op?.service?.tableManagementMode ?? (defaultNoTables ? 'OFF' : 'FULL_FLOORPLAN');

  return {
    outletType,
    defaultPosMode:
      profile?.default_pos_mode ??
      op?.service?.defaultPosMode ??
      (defaultNoTables ? 'QUICK_ORDER' : 'TABLES'),
    paymentTiming: op?.service?.paymentTiming ?? (defaultNoTables ? 'PAY_FIRST' : 'PAY_LATER'),
    tableManagementMode: tableMode,
    kotMode: op?.kitchen?.kotMode ?? 'FULL',
    posDensity: profile?.pos_density ?? op?.catalog?.posDensity ?? 'STANDARD',
    showItemImagesInPos: op?.catalog?.showItemImagesInPos ?? false,
    reservationsEnabled: op?.hospitality?.reservationsEnabled ?? !defaultNoTables,
    waitlistEnabled: op?.hospitality?.waitlistEnabled ?? !defaultNoTables,
    guestCaptureMode: op?.hospitality?.guestCaptureMode ?? 'OPTIONAL',
    tokenMode: op?.token?.numberingMode ?? 'ORDER_SEQ',
    kdsWarningMinutes: config?.outlet_settings?.kds_warning_minutes ?? 10,
    kdsOverdueMinutes: config?.outlet_settings?.kds_overdue_minutes ?? 20,
    allowedRoutesOverride: Array.isArray(profile?.allowed_routes) ? profile.allowed_routes : [],
    labels: op?.labels ?? {},
  };
}

export function isRouteVisibleByCapability(
  route: WorkspaceRouteId,
  caps: ResolvedDesktopCapabilities,
): boolean {
  if (caps.allowedRoutesOverride.length > 0 && route !== 'settings') {
    if (!caps.allowedRoutesOverride.includes(route)) return false;
  }
  if (route === 'tables') return caps.tableManagementMode !== 'OFF';
  if (route === 'reservations') return caps.reservationsEnabled && caps.tableManagementMode !== 'OFF';
  if (route === 'waitlist') return caps.waitlistEnabled && caps.tableManagementMode !== 'OFF';
  if (route === 'kots') return caps.kotMode !== 'OFF_DIRECT_COUNTER';
  if (route === 'customers') return caps.guestCaptureMode !== 'OFF';
  return true;
}

export function getRouteDisplayTitle(
  route: WorkspaceRouteId,
  fallback: string,
  caps: ResolvedDesktopCapabilities,
): string {
  if (route === 'tables' && caps.labels.tables) return caps.labels.tables;
  if (route === 'orders' && caps.labels.orders) return caps.labels.orders;
  if (route === 'kots' && caps.labels.kots) return caps.labels.kots;
  return fallback;
}

export function getPreferredLandingRoute(
  session: StaffSession | null,
  caps: ResolvedDesktopCapabilities,
): WorkspaceRouteId {
  const target: WorkspaceRouteId =
    caps.defaultPosMode === 'TABLES' && caps.tableManagementMode !== 'OFF' ? 'tables' : 'orders';
  const meta = ROUTE_MANIFEST.find((r) => r.id === target);
  if (
    meta &&
    hasAnyPermission(session, meta.requiredAnyPermissions) &&
    isRouteVisibleByCapability(target, caps)
  ) {
    return target;
  }
  const firstCapVisible = ROUTE_MANIFEST.find(
    (r) =>
      isRouteVisibleByCapability(r.id, caps) &&
      hasAnyPermission(session, r.requiredAnyPermissions),
  );
  return firstCapVisible?.id ?? firstAllowedRoute(session) ?? 'orders';
}
