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
 * Returns the set of vendor indexes that are blacklisted.
 * `db` is injectable for tests.
 */
export async function blacklistedVendorIndexes(
  db: admin.firestore.Firestore,
  vendors: BlacklistCheckVendor[],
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
    const docs = snaps.flatMap((s) => s.docs)
      .filter((d) => d.data()?.blacklisted === true || isArchivedContact(d.data()));
    ids = new Set(docs.map((d) => d.id));
    emails = new Set(
      docs.map((d) => normalizeEmail(d.data()?.email)).filter(Boolean),
    );
    phones = new Set(
      docs.map((d) => normalizePhone(d.data()?.phone)).filter(Boolean),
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
