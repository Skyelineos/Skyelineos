import { canonicalRole } from '@shared/roleNormalize';

/** UI role vocabulary used by useRoleAccess / RoleGuard / route guards. */
export type UiRole = 'client' | 'subcontractor' | 'designer' | 'projectManager' | 'gc' | 'admin';

/**
 * Map a raw users/{uid}.role to the UI vocabulary through the ONE canonical
 * normalizer (shared/roleNormalize.ts).
 *
 * Isolation round (Dec 14 2026 — P1): useRoleAccess used to lowercase the
 * role and then match `case 'projectManager'`, which a lowercased string can
 * never equal — every PM fell through to 'client' there, while RoleGuard
 * (its own copy) called the same user a PM. Both now call this.
 * 'sub' → 'subcontractor' (UI name); unknown / pending → 'client', the
 * least-privileged UI role, as before.
 */
export function toUiRole(userRole: unknown): UiRole {
  switch (canonicalRole(userRole)) {
    case 'admin':
      return 'admin';
    case 'gc':                  // Skyeline Team — full GC access (Tyler)
      return 'gc';
    case 'projectManager':      // PM — operational delegate, NO financials
      return 'projectManager';
    case 'sub':
      return 'subcontractor';
    case 'designer':
      return 'designer';
    case 'client':
    default:
      return 'client';
  }
}
