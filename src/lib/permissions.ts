export interface StaffSession {
  token: string;
  staff_id: string;
  username: string;
  name: string;
  role_id: string;
  role_name: string;
  is_super_role: boolean;
  permissions: string[];
  max_discount_pct: number;
  max_void_minor: number;
  logged_in_at: number;
}

export type PermissionCode =
  | 'pos.order'
  | 'pos.settle'
  | 'pos.refund'
  | 'pos.void_item'
  | 'pos.reopen'
  | 'pos.discount'
  | 'kds.manage'
  | 'menu.manage'
  | 'reports.view'
  | 'settings.manage'
  | 'staff.manage'
  | 'customers.manage'
  | 'reservations.manage';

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
  floor: 'Front of House',
  guests: 'Guests & Bookings',
  backoffice: 'Catalog & Supply',
};

export const ROUTE_MANIFEST: RouteNavMeta[] = [
  { id: 'tables', title: 'Dining Tables', group: 'floor', requiredAnyPermissions: ['pos.order'] },
  { id: 'orders', title: 'Orders', group: 'floor', requiredAnyPermissions: ['pos.order', 'pos.settle'] },
  { id: 'kots', title: 'Running KOTs', group: 'floor', requiredAnyPermissions: ['kds.manage'] },
  { id: 'customers', title: 'Customers and Credits', group: 'guests', requiredAnyPermissions: ['customers.manage'] },
  { id: 'reservations', title: 'Reservations', group: 'guests', requiredAnyPermissions: ['reservations.manage'] },
  { id: 'waitlist', title: 'Waitlist', group: 'guests', requiredAnyPermissions: ['reservations.manage'] },
  { id: 'menu', title: 'Menu Catalog', group: 'backoffice', requiredAnyPermissions: ['menu.manage', 'pos.order'] },
  { id: 'reports', title: 'Reports', group: 'backoffice', requiredAnyPermissions: ['reports.view'] },
  { id: 'settings', title: 'Settings', group: 'system', requiredAnyPermissions: ['settings.manage', 'staff.manage'], showInSidebar: false },
];

export function hasPermission(
  session: Pick<StaffSession, 'is_super_role' | 'permissions'> | null | undefined,
  perm: PermissionCode,
): boolean {
  if (!session) return true; // Allows viewing setup/device shell before first staff profile is synced
  if (session.is_super_role) return true;
  return session.permissions.includes('*') || session.permissions.includes(perm);
}

export function hasAnyPermission(
  session: Pick<StaffSession, 'is_super_role' | 'permissions'> | null | undefined,
  perms: PermissionCode[],
): boolean {
  if (!session || !perms.length) return true;
  return perms.some((p) => hasPermission(session, p));
}
