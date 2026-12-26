// Wave28: bid solicitation dispatch must never email the fabricated
// Utah County seed addresses (info@<slug>.com — some domains may be
// real companies). Queue stamps emailIsPlaceholder; send refuses on
// the flag OR on a seed-set match (rows queued before the flag).

import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: jest.fn(async () => ({ error: null })) },
  })),
}));

import {
  queueSolicitationsForProject,
  sendSolicitationEmail,
} from '../bidSolicitation';
import {
  UTAH_COUNTY_CONTRACTORS,
  isPlaceholderSeedEmail,
} from '../utahCountyContractors';

function fakeDb(seed: Record<string, any>) {
  const store = new Map(Object.entries(seed));
  const writes: any[] = [];
  const docRef = (path: string): any => ({
    id: path.split('/').pop(),
    get: async () => ({
      exists: store.has(path),
      id: path.split('/').pop(),
      data: () => store.get(path),
    }),
    update: async (patch: any) => { writes.push({ path, patch }); },
    set: async (data: any) => { store.set(path, data); writes.push({ path, data }); },
    delete: async () => { store.delete(path); },
  });
  const db: any = {
    collection: (name: string) => ({
      doc: (id?: string) => docRef(`${name}/${id || `auto-${store.size}`}`),
      where: () => ({
        where: () => ({ get: async () => ({ docs: [] }) }),
        get: async () => ({ docs: [] }),
      }),
    }),
    batch: () => {
      const ops: any[] = [];
      return {
        set: (ref: any, data: any) => ops.push({ ref, data }),
        commit: async () => {
          for (const op of ops) {
            store.set(`bid_solicitations/${op.ref.id}`, op.data);
            writes.push(op);
          }
        },
      };
    },
  };
  return { db, store, writes };
}

const PROJECT = { name: 'Test Project', address: '1 Test Way' };

describe('isPlaceholderSeedEmail', () => {
  test('matches every seed email, case/space-insensitive, nothing else', () => {
    for (const c of UTAH_COUNTY_CONTRACTORS) {
      expect(isPlaceholderSeedEmail(c.email)).toBe(true);
      expect(isPlaceholderSeedEmail(` ${c.email.toUpperCase()} `)).toBe(true);
    }
    expect(isPlaceholderSeedEmail('real@realcompany.com')).toBe(false);
    expect(isPlaceholderSeedEmail('')).toBe(false);
    expect(isPlaceholderSeedEmail(undefined)).toBe(false);
  });
});

describe('sendSolicitationEmail placeholder guard', () => {
  const OLD = process.env.RESEND_API_KEY;
  beforeEach(() => { process.env.RESEND_API_KEY = 'test-key'; });
  afterEach(() => {
    if (OLD === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = OLD;
  });

  test('refuses a flagged placeholder row even with Resend configured', async () => {
    const { db, writes } = fakeDb({
      'projects/p1': PROJECT,
      'bid_solicitations/s1': {
        projectId: 'p1', trade: 'concrete', status: 'queued',
        contractorName: 'Alpine Concrete Inc',
        contractorEmail: 'info@alpineconcrete.com',
        emailIsPlaceholder: true,
      },
    });
    const r = await sendSolicitationEmail(db, 's1');
    expect(r.sent).toBe(false);
    expect(r.skippedReason).toBe('placeholder_email');
    expect(r.newStatus).toBe('queued');
    expect(writes).toEqual([]);
  });

  test('refuses a pre-flag queued seed row via seed-set match', async () => {
    const { db } = fakeDb({
      'projects/p1': PROJECT,
      'bid_solicitations/s2': {
        projectId: 'p1', trade: 'framing', status: 'queued',
        contractorName: 'Alpine Framing Co',
        contractorEmail: 'info@alpineframing.com',
        // no emailIsPlaceholder — queued before wave28
      },
    });
    const r = await sendSolicitationEmail(db, 's2');
    expect(r.sent).toBe(false);
    expect(r.skippedReason).toBe('placeholder_email');
  });

  test('a real email is not blocked by the guard', async () => {
    delete process.env.RESEND_API_KEY; // proves it got past the guard
    const { db } = fakeDb({
      'projects/p1': PROJECT,
      'bid_solicitations/s3': {
        projectId: 'p1', trade: 'concrete', status: 'queued',
        contractorName: 'Real Concrete',
        contractorEmail: 'bids@realconcrete.example.org',
        emailIsPlaceholder: false,
      },
    });
    const r = await sendSolicitationEmail(db, 's3');
    expect(r.skippedReason).toBeUndefined();
    expect(r.error).toMatch(/Resend not configured/);
  });
});

describe('queueSolicitationsForProject placeholder stamp', () => {
  test('seed rows are stamped, override rows are not', async () => {
    const { db, store } = fakeDb({ 'projects/p1': PROJECT });
    const seeded = await queueSolicitationsForProject(db, {
      projectId: 'p1', trades: ['concrete'],
    });
    expect(seeded.created.length).toBeGreaterThan(0);
    expect(seeded.created.every((c) => c.emailIsPlaceholder === true)).toBe(true);

    const { db: db2 } = fakeDb({ 'projects/p1': PROJECT });
    const override = await queueSolicitationsForProject(db2, {
      projectId: 'p1', trades: ['concrete'],
      contractorsByTrade: {
        concrete: [{ contractorName: 'Real', contractorEmail: 'bids@real.example.org' }],
      },
    });
    expect(override.created).toHaveLength(1);
    expect(override.created[0].emailIsPlaceholder).toBe(false);
    expect(store.size).toBeGreaterThan(1);
  });
});
