/**
 * Canonical role normalizer — the ONE place the client turns a raw
 * users/{uid}.role string into a role it can compare against.
 *
 * Why this exists (isolation round, Dec 14 2026 — P1): useRoleAccess
 * lowercased the raw role and then compared it to the camelCase literal
 * 'projectManager', which can never match a lowercased string. Every real
 * PM therefore fell through to the default and was treated as 'client'
 * by useRoleAccess (client UI, client home route) while RoleGuard — which
 * had its own copy matching 'projectmanager' — treated the same user as a
 * PM. Two copies, two answers. Both now call this function.
 *
 * Contract:
 *  - Comparison is case-insensitive and ignores '_' and '-' and spaces,
 *    so 'projectManager', 'project_manager', 'ProjectManager', 'PM' all
 *    resolve to 'projectManager'.
 *  - Unknown / empty input returns 'unknown' — NOT 'client' and never a
 *    staff role. Callers decide the least-privileged fallback for their
 *    surface (UI wrappers map 'unknown' to 'client', the historical UI
 *    behavior; the server denies it).
 *  - Legacy aliases that historically meant something else (accountant /
 *    team / employee) are deliberately NOT promoted to staff here — role
 *    escalation must come from an admin writing a real role, never from a
 *    normalizer guessing.
 *
 * Server parity: functions/src/middleware/rbac.ts normalizeRole() cannot
 * import this file (functions compiles src/ only — importing ../shared
 * would move the lib/ output root). The parity test in
 * client/src/lib/__tests__/roleNormalize.test.tsx asserts both functions
 * agree on every canonical role and every known alias.
 *
 * Firestore rules compare the RAW stored string (getUserRole() ==
 * 'projectManager'), so the canonical value stored on user docs must stay
 * exactly the strings returned here.
 */
export type CanonicalRole =
  | 'admin'
  | 'gc'
  | 'projectManager'
  | 'pending_gc'
  | 'client'
  | 'sub'
  | 'designer'
  | 'unknown';

const ROLE_ALIASES: Record<string, CanonicalRole> = {
  admin: 'admin',
  gc: 'gc',
  projectmanager: 'projectManager',
  pm: 'projectManager',
  pendinggc: 'pending_gc',
  pendingteam: 'pending_gc',
  client: 'client',
  homeowner: 'client',
  sub: 'sub',
  subcontractor: 'sub',
  designer: 'designer',
};

export function canonicalRole(raw: unknown): CanonicalRole {
  if (typeof raw !== 'string') return 'unknown';
  const key = raw.trim().toLowerCase().replace(/[\s_-]/g, '');
  return ROLE_ALIASES[key] ?? 'unknown';
}

/** Staff = admin, gc, projectManager (project-operational). */
export function isStaffRole(raw: unknown): boolean {
  const r = canonicalRole(raw);
  return r === 'admin' || r === 'gc' || r === 'projectManager';
}

/** GC-only = admin, gc (financials, settings, company-wide data). */
export function isGcOnlyRole(raw: unknown): boolean {
  const r = canonicalRole(raw);
  return r === 'admin' || r === 'gc';
}

/**
 * Wave20 facet fix: hasRole() compared raw lowercased strings, so a stored
 * 'projectManager' never matched an allowed 'project_manager' and a stored
 * 'sub' never matched 'subcontractor' (documents PO section), while other
 * call sites used 'Admin'/'ProjectManager'. Compare canonical forms on
 * BOTH sides. Unknown/deactivated user roles match nothing — not even an
 * allowed list containing 'unknown' — so this can never widen access
 * beyond the aliases canonicalRole already defines.
 */
export function hasCanonicalRole(
  userRole: unknown,
  allowed: string | string[],
): boolean {
  const mine = canonicalRole(userRole);
  if (mine === 'unknown') return false;
  const list = Array.isArray(allowed) ? allowed : [allowed];
  return list.some((r) => canonicalRole(r) === mine);
}
