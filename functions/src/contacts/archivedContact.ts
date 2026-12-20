/**
 * Wave17 canonical archived-contact predicate (server copy; client mirror
 * in shared/contactArchive.ts — keep in sync). Archive = do-not-use only:
 * it never deactivates a linked user (Tyler decision pending), but an
 * archived/blacklisted contact must not be claimed, linked, listed in
 * pickers, notified, or bid-invited.
 */
export const ARCHIVED_CONTACT_STATUSES = [
  'archived', 'deactivated', 'disabled', 'inactive', 'suspended', 'deleted',
] as const;

export function isArchivedContact(data: any): boolean {
  if (!data || typeof data !== 'object') return false;
  if (data.isActive === false || data.active === false || data.archived === true) return true;
  return (ARCHIVED_CONTACT_STATUSES as readonly string[])
    .includes(String(data.status || '').trim().toLowerCase());
}

/** Claimable/linkable/notifiable: neither archived nor blacklisted. */
export function isUsableContact(data: any): boolean {
  return !!data && !isArchivedContact(data) && data.blacklisted !== true;
}
