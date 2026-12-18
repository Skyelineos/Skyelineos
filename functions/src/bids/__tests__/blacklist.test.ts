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
