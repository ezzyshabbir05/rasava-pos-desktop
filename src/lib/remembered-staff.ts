import type { StaffSession } from './permissions.ts';

export interface RememberedStaffProfile {
  staff_member_id: string;
  username: string;
  name: string;
  role_name: string;
  last_used_at: number;
}

const STORAGE_KEY = 'rasava_remembered_staff_v1';

/**
 * Stores ONLY non-secret profile metadata (never the PIN or any hash) for staff who
 * have successfully signed in on this specific terminal.
 */
export function readRememberedStaff(): RememberedStaffProfile[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (x): x is RememberedStaffProfile =>
          Boolean(x) &&
          typeof x.staff_member_id === 'string' &&
          typeof x.username === 'string' &&
          typeof x.name === 'string' &&
          typeof x.role_name === 'string',
      )
      .sort((a, b) => (b.last_used_at || 0) - (a.last_used_at || 0));
  } catch {
    return [];
  }
}

function writeRememberedStaff(list: RememberedStaffProfile[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(0, 24)));
  } catch {
    // ignore storage errors
  }
}

export function rememberStaffSession(session: StaffSession): RememberedStaffProfile[] {
  const prev = readRememberedStaff().filter(
    (p) => p.staff_member_id !== session.staff_member_id && p.username.toLowerCase() !== session.username.toLowerCase(),
  );
  const next: RememberedStaffProfile[] = [
    {
      staff_member_id: session.staff_member_id,
      username: session.username,
      name: session.name,
      role_name: session.role_name,
      last_used_at: Date.now(),
    },
    ...prev,
  ];
  writeRememberedStaff(next);
  return next;
}

export function forgetRememberedStaff(usernameOrId: string): RememberedStaffProfile[] {
  const needle = usernameOrId.toLowerCase();
  const next = readRememberedStaff().filter(
    (p) => p.staff_member_id !== usernameOrId && p.username.toLowerCase() !== needle,
  );
  writeRememberedStaff(next);
  return next;
}

export function pruneRememberedStaff(activeIds: string[]): RememberedStaffProfile[] {
  const activeSet = new Set(activeIds);
  const prev = readRememberedStaff();
  const next = prev.filter((p) => activeSet.has(p.staff_member_id));
  if (next.length !== prev.length) writeRememberedStaff(next);
  return next;
}

export function clearAllRememberedStaff(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}
