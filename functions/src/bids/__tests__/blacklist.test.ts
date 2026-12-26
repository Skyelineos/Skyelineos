import { describe, test, expect } from '@jest/globals';
import { blacklistedVendorIndexes } from '../blacklist';

// Fake Firestore: one where('blacklisted','==',true).get() load.
function fakeDb(contacts: Record<string, any>, failLoad = false) {
  return {
    collection: () => ({
      where: (f: string, _op: string, value: any) => ({
        get: async () => {
          if (failLoad) throw new Error('load failed');
          const docs = Object.entries(contacts)
            .filter(([, c]: any) => c[f] === value)
            .map(([id, c]: any) => ({ id, data: () => c }));
          return { docs, empty: docs.length === 0 };
        },
      }),
    }),
  } as any;
}

describe('blacklistedVendorIndexes', () => {
  const db = fakeDb({
    aaron: {
      name: 'Aaron',
      email: 'Aaron@AweseomeTrimwork.com', // stored mixed-case
      phone: '(801) 234-9308', // stored formatted
      blacklisted: true,
    },
    wade: { name: 'Wade', email: 'wade@fullcurlcarpentry.com', phone: '8016162431' },
  });

  test('blocks by contactId, allows clean sub', async () => {
    const blocked = await blacklistedVendorIndexes(db, [
      { contactId: 'aaron', vendorName: 'Aaron' },
      { contactId: 'wade', vendorName: 'Wade' },
    ]);
    expect([...blocked]).toEqual([0]);
  });

  test('blocks by email, any case spelling', async () => {
    for (const email of ['aaron@aweseometrimwork.com', 'AARON@AWESEOMETRIMWORK.COM']) {
      const blocked = await blacklistedVendorIndexes(db, [
        { vendorName: 'Awesome Trimwork', email },
      ]);
      expect([...blocked]).toEqual([0]);
    }
  });

  test('blocks phone-only vendor, any formatting', async () => {
    const blocked = await blacklistedVendorIndexes(db, [
      { vendorName: 'Awesome Trimwork', phone: '8012349308' },
      { vendorName: 'Awesome Trimwork', phone: '+1 801-234-9308' },
      { vendorName: 'Wade', phone: '(801) 616-2431' },
    ]);
    expect([...blocked]).toEqual([0, 1]);
  });

  test('fail-closed: load failure blocks every vendor', async () => {
    const blocked = await blacklistedVendorIndexes(fakeDb({}, true), [
      { vendorName: 'Someone', email: 'x@y.com' },
      { contactId: 'wade', vendorName: 'Wade' },
    ]);
    expect([...blocked]).toEqual([0, 1]);
  });

  test('no blacklisted contacts = nobody blocked', async () => {
    const blocked = await blacklistedVendorIndexes(fakeDb({ wade: { email: 'w@x.com' } }), [
      { vendorName: 'Wade', email: 'w@x.com' },
    ]);
    expect(blocked.size).toBe(0);
  });
});

// Night Dec 25-26, 2026 — Builder 2 isolation: the gate loaded EVERY
// org's blacklisted/archived contacts and matched by email/phone
// globally, so one builder's blacklist blocked another builder's bid
// outreach to the same sub. Now scoped to the project's org
// (dual-read: unstamped legacy contacts belong to skyeline only).
describe('blacklist gate is org-scoped', () => {
  const orgDb = fakeDb({
    // Tyler's legacy (unstamped) blacklist — must keep blocking skyeline.
    aaron: { email: 'aaron@trim.example', phone: '8012349308', blacklisted: true },
    // Another builder's blacklist of a different sub.
    b2sub: { email: 'sub@shared.example', phone: '8015550100', blacklisted: true, orgId: 'builder2' },
    // Another builder archived a sub skyeline still uses.
    b2arch: { email: 'arch@shared.example', archived: true, orgId: 'builder2' },
  });
  const vendors = [
    { contactId: 'aaron', email: 'aaron@trim.example', phone: '8012349308' },
    { contactId: 'b2sub', email: 'sub@shared.example', phone: '8015550100' },
    { email: 'arch@shared.example' },
  ];

  test('legacy/skyeline scope: Tyler blacklist blocks, builder2 rows do not leak in', async () => {
    expect([...await blacklistedVendorIndexes(orgDb, vendors, null)]).toEqual([0]);
    expect([...await blacklistedVendorIndexes(orgDb, vendors, 'skyeline')]).toEqual([0]);
  });

  test('builder2 scope: its own blacklist+archived block, legacy skyeline row does not', async () => {
    expect([...await blacklistedVendorIndexes(orgDb, vendors, 'builder2')]).toEqual([1, 2]);
  });

  test('email/phone-only match respects org too (no contactId)', async () => {
    const v = [{ email: 'SUB@shared.example' }, { phone: '+1 801-555-0100' }];
    expect((await blacklistedVendorIndexes(orgDb, v, 'skyeline')).size).toBe(0);
    expect([...await blacklistedVendorIndexes(orgDb, v, 'builder2')]).toEqual([0, 1]);
  });
});
