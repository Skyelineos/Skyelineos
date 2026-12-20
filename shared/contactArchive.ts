/**
 * Wave17 canonical archived-contact predicate (client copy; server mirror
 * in functions/src/contacts/archivedContact.ts — keep in sync). Archive =
 * do-not-use only; it never deactivates a linked user.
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

export function isUsableContact(data: any): boolean {
  return !!data && !isArchivedContact(data) && data.blacklisted !== true;
}
