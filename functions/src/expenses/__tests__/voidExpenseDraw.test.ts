/** Voided expenses must never bill a draw. */
import { describe, test, expect, jest } from '@jest/globals';
import { buildTradeLineItems, removeExpenseFromAnyOpenDrawPeriod } from '../drawRoutes';

jest.mock('firebase-admin', () => ({
  firestore: {
    FieldValue: {
      serverTimestamp: () => 'TS',
      arrayUnion: (v: any) => ({ __arrayUnion: v }),
    },
    Timestamp: { now: () => 'NOW' },
  },
}));

function makeDb(seed: Record<string, any>) {
  const store = new Map(Object.entries(seed));
  const docRef = (path: string): any => ({
    id: path.split('/').pop(),
    get: async () => ({
      id: path.split('/').pop(), exists: store.has(path),
      data: () => store.get(path), ref: docRef(path),
    }),
    update: async (data: any) => store.set(path, { ...store.get(path), ...data }),
    collection: (n: string) => colRef(`${path}/${n}`),
  });
  const colRef = (path: string): any => ({
    doc: (id: string) => docRef(`${path}/${id}`),
    where: (field: string, op: string, value: any) => ({
      get: async () => {
        const docs = Array.from(store.entries())
          .filter(([p]) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/'))
          .filter(([, d]) => op === 'array-contains'
            ? Array.isArray(d?.[field]) && d[field].includes(value)
            : op === 'in' ? value.includes(d?.[field]) : d?.[field] === value)
          .map(([p, d]) => ({ id: p.split('/').pop(), exists: true, data: () => d, ref: docRef(p) }));
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    }),
    get: async () => {
      const docs = Array.from(store.entries())
        .filter(([p]) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/'))
        .map(([p, d]) => ({ id: p.split('/').pop(), exists: true, data: () => d, ref: docRef(p) }));
      return { docs, empty: docs.length === 0, size: docs.length };
    },
  });
  return {
    store,
    collection: (n: string) => colRef(n),
    runTransaction: async (fn: any) => fn({
      get: async (ref: any) => ref.get(),
      update: async (ref: any, data: any) => ref.update(data),
    }),
  } as any;
}

const expDoc = (id: string, data: any) => ({ id, exists: true, data: () => data } as any);

describe('voided expenses and draws', () => {
  test('buildTradeLineItems excludes void expenses', async () => {
    const db = makeDb({});
    const items = await buildTradeLineItems(db, 'p1', 'period1', [
      expDoc('e1', { tradeCategory: 'Framing', amount: 1000, status: 'pending' }),
      expDoc('e2', { tradeCategory: 'Framing', amount: 500, status: 'void' }),
      expDoc('e3', { tradeCategory: 'Plumbing', amount: 700, status: 'void' }),
    ]);
    expect(items).toEqual([
      expect.objectContaining({ trade: 'Framing', thisDrawAmount: 1000 }),
    ]);
  });

  test('void removal unbills open draw, leaves closed draw untouched', async () => {
    const db = makeDb({
      'projects/p1/drawPeriods/open1': {
        status: 'open', expenseIds: ['e1', 'e2'], totalExpenses: 1500, totalInvoices: 0, totalDraw: 1500,
      },
      'projects/p1/drawPeriods/closed1': {
        status: 'submitted', expenseIds: ['e1'], totalExpenses: 1000, totalInvoices: 0, totalDraw: 1000,
      },
    });
    const out = await removeExpenseFromAnyOpenDrawPeriod(db, 'p1', 'e1', 1000);
    expect(out).toContainEqual({ periodId: 'open1', result: 'removed' });
    expect(out).toContainEqual({ periodId: 'closed1', result: 'not-open' });
    expect(db.store.get('projects/p1/drawPeriods/open1')).toMatchObject({
      expenseIds: ['e2'], totalExpenses: 500, totalDraw: 500,
    });
    expect(db.store.get('projects/p1/drawPeriods/closed1').totalDraw).toBe(1000);
  });
});
