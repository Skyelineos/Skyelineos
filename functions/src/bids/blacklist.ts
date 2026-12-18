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
    const snap = await db
      .collection('contacts')
      .where('blacklisted', '==', true)
      .get();
    ids = new Set(snap.docs.map((d) => d.id));
    emails = new Set(
      snap.docs.map((d) => normalizeEmail(d.data()?.email)).filter(Boolean),
    );
    phones = new Set(
      snap.docs.map((d) => normalizePhone(d.data()?.phone)).filter(Boolean),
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
