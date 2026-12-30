export interface StaffSession {
  token: string;
  staff_member_id: string;
  username: string;
  name: string;
  role_id: string;
  role_name: string;
  is_owner_role: boolean;
  permissions: PermissionCode[];
  max_discount_bps: number;
  max_void_minor: number;
  logged_in_at: number;
}

export type PermissionCode =
  | 'pos.order'
  | 'pos.settle'
  | 'pos.reprint'
  | 'pos.reopen'
  | 'pos.discount'
  | 'pos.waive_charge'
  | 'pos.comp'
  | 'pos.void_item'
  | 'pos.cancel_bill'
  | 'pos.refund'
  | 'kds.manage'
  | 'customers.manage'
  | 'reservations.manage'
  | 'menu.manage'
  | 'inventory.manage'
  | 'reports.view'
  | 'settings.manage';

export type WorkspaceRouteId =
  | 'tables'
  | 'orders'
  | 'kots'
  | 'customers'
  | 'reservations'
  | 'waitlist'
  | 'menu'
  | 'reports'
  | 'settings';

export type NavGroupId = 'floor' | 'guests' | 'backoffice' | 'system';

export interface RouteNavMeta {
  id: WorkspaceRouteId;
  title: string;
  group: NavGroupId;
  requiredAnyPermissions: PermissionCode[];
  showInSidebar?: boolean;
}

export const NAV_GROUP_LABELS: Record<Exclude<NavGroupId, 'system'>, string> = {
  floor: 'Service Floor',
  guests: 'Hospitality',
  backoffice: 'Back Office',
};

export const ROUTE_MANIFEST: RouteNavMeta[] = [
  { id: 'tables', title: 'Floor Matrix', group: 'floor', requiredAnyPermissions: ['pos.order'] },
  { id: 'orders', title: 'Checks & Invoices', group: 'floor', requiredAnyPermissions: ['pos.order', 'pos.settle'] },
  { id: 'kots', title: 'Kitchen Pass', group: 'floor', requiredAnyPermissions: ['kds.manage'] },
  { id: 'customers', title: 'Guest Directory', group: 'guests', requiredAnyPermissions: ['customers.manage'] },
  { id: 'reservations', title: 'Table Bookings', group: 'guests', requiredAnyPermissions: ['reservations.manage'] },
  { id: 'waitlist', title: 'Wait Queue', group: 'guests', requiredAnyPermissions: ['reservations.manage'] },
  { id: 'menu', title: 'Menu Studio', group: 'backoffice', requiredAnyPermissions: ['menu.manage', 'pos.order'] },
  { id: 'reports', title: 'Revenue Insights', group: 'backoffice', requiredAnyPermissions: ['reports.view'] },
  { id: 'settings', title: 'Terminal Setup', group: 'system', requiredAnyPermissions: ['settings.manage'], showInSidebar: false },
];

export function hasPermission(
  session: Pick<StaffSession, 'is_owner_role' | 'permissions'> | null | undefined,
  perm: PermissionCode,
): boolean {
  if (!session) return false;
  if (session.is_owner_role) return true;
  return session.permissions.includes(perm);
}

export function hasAnyPermission(
  session: Pick<StaffSession, 'is_owner_role' | 'permissions'> | null | undefined,
  perms: PermissionCode[],
): boolean {
  if (!session) return false;
  if (!perms.length) return true;
  return perms.some((p) => hasPermission(session, p));
}

export function isRouteAllowed(
  session: Pick<StaffSession, 'is_owner_role' | 'permissions'> | null | undefined,
  route: WorkspaceRouteId,
): boolean {
  const meta = ROUTE_MANIFEST.find((r) => r.id === route);
  if (!meta) return false;
  return hasAnyPermission(session, meta.requiredAnyPermissions);
}

export function firstAllowedRoute(
  session: Pick<StaffSession, 'is_owner_role' | 'permissions'> | null | undefined,
): WorkspaceRouteId | null {
  const found = ROUTE_MANIFEST.find((r) => hasAnyPermission(session, r.requiredAnyPermissions));
  return found?.id ?? null;
}

export function canApplyDiscountBps(
  session: Pick<StaffSession, 'is_owner_role' | 'permissions' | 'max_discount_bps'> | null | undefined,
  bps: number,
): boolean {
  if (!session) return false;
  if (session.is_owner_role) return true;
  return hasPermission(session, 'pos.discount') && bps <= session.max_discount_bps;
}

export function canVoidAmountMinor(
  session: Pick<StaffSession, 'is_owner_role' | 'permissions' | 'max_void_minor'> | null | undefined,
  amountMinor: number,
): boolean {
  if (!session) return false;
  if (session.is_owner_role) return true;
  return hasPermission(session, 'pos.void_item') && amountMinor <= session.max_void_minor;
}
