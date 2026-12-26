import { orgHeaderValue } from './orgHeader';

/**
 * Builder2 singleton scope for settings/{key} docs. Legacy mode / the
 * legacy org keep the historic bare id (nothing moves in prod); any
 * other active org reads/writes settings/{key}__{orgId} and can never
 * read or overwrite the legacy singleton. Firestore rules bind the
 * __{orgId} suffix to an active membership of that org.
 */
export function settingsDocId(key: string, activeOrgId: string | null = orgHeaderValue()): string {
  return activeOrgId && activeOrgId !== 'skyeline' ? `${key}__${activeOrgId}` : key;
}

/** Dual-read row filter mirroring server filterDocsForOrg. */
export function filterRowsForActiveOrg<T>(
  rows: T[],
  activeOrgId: string | null = orgHeaderValue(),
): T[] {
  const orgOf = (r: T) => (r as { orgId?: unknown }).orgId;
  if (!activeOrgId) {
    return rows.filter((r) => orgOf(r) == null || orgOf(r) === '' || orgOf(r) === 'skyeline');
  }
  return rows.filter((r) => {
    const o = orgOf(r);
    if (o == null || o === '') return activeOrgId === 'skyeline';
    return o === activeOrgId;
  });
}

/** Stamp for new global-collection docs (empty in legacy mode). */
export function orgStamp(activeOrgId: string | null = orgHeaderValue()): { orgId: string } | Record<string, never> {
  return activeOrgId ? { orgId: activeOrgId } : {};
}
