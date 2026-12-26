/**
 * Sub blacklist gate for bid outreach (Tyler, Dec 17, 2026).
 * A contact with blacklisted===true must never receive a bid invitation,
 * even if a stale client / draft package still lists them.
 * Method (Claude check Dec 17): load every blacklisted contact once
 * (the set is tiny), compare in memory with normalized email
 * (trim+lowercase) and phone (last 10 digits) — stored formatting
 * like "(801) 234-9308" or "Aaron@X.com" cannot slip past.
 * Fail-closed: if the load throws, every vendor is blocked.
 */
import * as admin from 'firebase-admin';
import { isArchivedContact } from '../contacts/archivedContact';
import { filterDocsForOrg, effectiveOrgId } from '../lib/tenantAuth';

export interface BlacklistCheckVendor {
  contactId?: string;
  vendorName?: string;
  email?: string;
  phone?: string;
}

export const isBlacklistedData = (data: any): boolean => data?.blacklisted === true;

export const normalizeEmail = (s: unknown): string =>
  String(s || '').trim().toLowerCase();

export const normalizePhone = (s: unknown): string => {
  const d = String(s || '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : '';
};

/**
 * Org whose blacklist applies to a project's bid outreach: the
 * project's own effective org (unstamped legacy project = skyeline).
 * Missing project = null (legacy mode). The staff gate has already
 * authorized the caller on this project, so the project stamp — not
 * caller membership — decides whose do-not-use list applies.
 */
export async function blacklistOrgIdForProject(
  db: admin.firestore.Firestore,
  projectId: string,
): Promise<string | null> {
  if (!projectId) return null;
  const snap = await db.collection('projects').doc(projectId).get();
  return snap.exists ? effectiveOrgId((snap.data() as any)?.orgId) : null;
}

/**
 * Returns the set of vendor indexes that are blacklisted.
 * `db` is injectable for tests.
 * Builder 2 (Dec 25, 2026): org-scoped via filterDocsForOrg, same
 * dual-read helper as the global staff lists (PR #198) — one
 * builder's blacklist/archived contact must not block another
 * builder's outreach to the same sub (email/phone match). null =
 * legacy mode (unstamped + skyeline only, Tyler's gate unchanged);
 * another org sees only its own stamped rows, and unstamped legacy
 * rows never apply outside skyeline.
 */
export async function blacklistedVendorIndexes(
  db: admin.firestore.Firestore,
  vendors: BlacklistCheckVendor[],
  orgId: string | null = null,
): Promise<Set<number>> {
  const blocked = new Set<number>();
  let ids: Set<string>;
  let emails: Set<string>;
  let phones: Set<string>;
  try {
    // Wave17: archived contacts are do-not-use too — same gate as
    // blacklisted. Load every do-not-use shape (sets are tiny).
    const queries = [
      db.collection('contacts').where('blacklisted', '==', true).get(),
      db.collection('contacts').where('isActive', '==', false).get(),
      db.collection('contacts').where('archived', '==', true).get(),
      db.collection('contacts').where('status', 'in',
        ['archived', 'deactivated', 'disabled', 'inactive', 'suspended', 'deleted']).get(),
    ];
    const snaps = await Promise.all(queries);
    const rows: any[] = snaps.flatMap((s) => s.docs)
      .map((d) => ({ ...(d.data() || {}), id: d.id }))
      .filter((r: any) => r.blacklisted === true || isArchivedContact(r));
    const docs = filterDocsForOrg(rows, orgId);
    ids = new Set(docs.map((d: any) => d.id));
    emails = new Set(
      docs.map((d: any) => normalizeEmail(d.email)).filter(Boolean),
    );
    phones = new Set(
      docs.map((d: any) => normalizePhone(d.phone)).filter(Boolean),
    );
  } catch (e) {
    console.error('[blacklist] load failed — blocking all vendors:', e);
    vendors.forEach((_, i) => blocked.add(i));
    return blocked;
  }
  vendors.forEach((v, i) => {
    if (v.contactId && ids.has(v.contactId)) blocked.add(i);
    else if (normalizeEmail(v.email) && emails.has(normalizeEmail(v.email))) blocked.add(i);
    else if (normalizePhone(v.phone) && phones.has(normalizePhone(v.phone))) blocked.add(i);
  });
  return blocked;
}
