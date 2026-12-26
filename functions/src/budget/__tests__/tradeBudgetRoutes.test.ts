/**
 * Internal Budget Baseline — first-slice tests (Dec 14, 2026).
 *
 * Drives functions/src/budget/tradeBudgetRoutes.ts with a fake Express
 * app (middleware chain included, so requireRole / requireGcOnly /
 * requireProjectAccess are the real ones) and an in-memory fake
 * Firestore. No emulator, no network, no live Firebase.
 * firebase-admin is mocked; admin.firestore() returns whichever fake
 * db the current test installed on globalThis (requireProjectAccess
 * resolves its db that way).
 *
 * What is pinned here:
 *  1. Integer cents only — floats, negatives, numeric strings, and a
 *     missing trade/project all fail closed with nothing written.
 *  2. Never billable / never an allowance — billable, isAllowance,
 *     visibility, projectId, source, createdBy in the body are
 *     rejected; created slots are server-stamped internal/false.
 *  3. Roles — GC/admin write; PM see-not-edit (assigned read OK,
 *     unassigned read 403, any write 403); designer/client/sub: none.
 *  4. Award is append-only — awarding stamps awardedCents +
 *     awardHistory once; afterwards money/trade/status edits 409,
 *     notes still editable; awardedCents without the award
 *     transition is rejected.
 *  5. Marsden pilot total — slots summing to $2,515,570.21 report
 *     totalBaselineCents === 251557021.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import {
  registerTradeBudgetRoutes,
  validateCreateTradeBudget,
  validateUpdateTradeBudget,
  summarizeTradeBudgets,
  isValidCents,
  MARSDEN_PILOT_TOTAL_CENTS,
} from '../tradeBudgetRoutes';

jest.mock('firebase-admin', () => ({
  firestore: Object.assign(
    () => (globalThis as any).__fakeDb,
    { FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' } },
  ),
}));

// ── Fake Firestore ────────────────────────────────────────────────────

function makeDb(seed: Record<string, any> = {}) {
  const store = new Map<string, any>(Object.entries(seed));
  let autoId = 0;
  const docRef = (path: string): any => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return { id: path.split('/').pop(), exists: data !== undefined, data: () => data };
    },
    set: async (data: any) => { store.set(path, { ...data }); },
    update: async (data: any) => {
      store.set(path, { ...(store.get(path) || {}), ...data });
    },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const collectionRef = (path: string): any => ({
    where: () => ({ get: async () => ({ docs: [] }) }),
    doc: (id?: string) => docRef(id ? `${path}/${id}` : `${path}/slot-${++autoId}`),
    get: async () => ({
      docs: Array.from(store.entries())
        .filter(([p]) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/'))
        .map(([p, data]) => ({ id: p.split('/').pop(), data: () => data })),
    }),
  });
  return {
    store,
    collection: (name: string) => collectionRef(name),
    runTransaction: async (fn: (tx: any) => Promise<any>) => fn({
      get: async (ref: any) => ref.get(),
      update: async (ref: any, data: any) => ref.update(data),
      set: async (ref: any, data: any) => ref.set(data),
    }),
  };
}

// ── Fake Express app with real middleware chain ───────────────────────

type Handler = (req: any, res: any, next: () => void) => any;

function makeApp() {
  const routes = new Map<string, Handler[]>();
  const register = (method: string) => (path: string, ...handlers: Handler[]) => {
    routes.set(`${method} ${path}`, handlers);
  };
  return { routes, get: register('GET'), post: register('POST'), patch: register('PATCH') };
}

async function invoke(
  app: ReturnType<typeof makeApp>,
  method: string,
  path: string,
  req: any,
) {
  const handlers = app.routes.get(`${method} ${path}`);
  if (!handlers) throw new Error(`No route ${method} ${path}`);
  let statusCode = 200;
  let payload: any;
  const res: any = {
    status: (code: number) => { statusCode = code; return res; },
    json: (data: any) => { payload = data; return res; },
  };
  for (const handler of handlers) {
    let advanced = false;
    await handler(req, res, () => { advanced = true; });
    if (!advanced) break;
  }
  return { statusCode, payload };
}

const LIST = '/api/projects/:projectId/trade-budgets';
const SLOT = '/api/projects/:projectId/trade-budgets/:slotId';

function reqFor(role: string, uid: string, params: any = { projectId: 'proj-1' }, body: any = {}) {
  return {
    user: { uid },
    userProfile: { role },
    params,
    body,
    query: {},
    headers: {},
  };
}

const PROJECT = { name: 'Marsden Residence', assignedUserIds: ['pm-1'] };

function setup(seedSlots: Record<string, any> = {}) {
  const db = makeDb({ 'projects/proj-1': PROJECT, ...seedSlots });
  (globalThis as any).__fakeDb = db;
  const app = makeApp();
  registerTradeBudgetRoutes(app, db as any);
  return { db, app };
}

beforeEach(() => {
  (globalThis as any).__fakeDb = undefined;
});

// ── Pure validation ───────────────────────────────────────────────────

describe('validateCreateTradeBudget', () => {
  test('accepts integer cents and trims trade', () => {
    const v = validateCreateTradeBudget({ trade: '  Framing ', baselineCents: 123456 });
    expect(v.ok).toBe(true);
    expect(v.fields).toMatchObject({ trade: 'Framing', baselineCents: 123456, costCode: null });
  });

  test('zero cents is a valid placeholder', () => {
    expect(validateCreateTradeBudget({ trade: 'HVAC', baselineCents: 0 }).ok).toBe(true);
  });

  test.each([
    ['float cents', { trade: 'HVAC', baselineCents: 100.5 }],
    ['negative cents', { trade: 'HVAC', baselineCents: -1 }],
    ['string cents', { trade: 'HVAC', baselineCents: '10000' }],
    ['missing cents', { trade: 'HVAC' }],
    ['NaN cents', { trade: 'HVAC', baselineCents: NaN }],
    ['missing trade', { baselineCents: 100 }],
    ['blank trade', { trade: '   ', baselineCents: 100 }],
    ['billable spoof', { trade: 'HVAC', baselineCents: 100, billable: true }],
    ['allowance spoof', { trade: 'HVAC', baselineCents: 100, isAllowance: true }],
    ['visibility spoof', { trade: 'HVAC', baselineCents: 100, visibility: 'client' }],
    ['projectId spoof', { trade: 'HVAC', baselineCents: 100, projectId: 'other' }],
    ['source spoof', { trade: 'HVAC', baselineCents: 100, source: 'import' }],
    ['createdBy spoof', { trade: 'HVAC', baselineCents: 100, createdBy: 'someone' }],
  ])('rejects %s', (_label, body) => {
    expect(validateCreateTradeBudget(body).ok).toBe(false);
  });
});

describe('validateUpdateTradeBudget / append-only award', () => {
  const placeholder = { status: 'placeholder', baselineCents: 500000, trade: 'Framing' };
  const awarded = { status: 'awarded', baselineCents: 500000, awardedCents: 480000, trade: 'Framing' };

  test('awarding requires integer awardedCents', () => {
    expect(validateUpdateTradeBudget({ status: 'awarded' }, placeholder).ok).toBe(false);
    expect(validateUpdateTradeBudget({ status: 'awarded', awardedCents: 1.5 }, placeholder).ok).toBe(false);
    expect(validateUpdateTradeBudget({ status: 'awarded', awardedCents: 480000 }, placeholder).ok).toBe(true);
  });

  test('awardedCents without the award transition is rejected', () => {
    expect(validateUpdateTradeBudget({ awardedCents: 480000 }, placeholder).ok).toBe(false);
    expect(validateUpdateTradeBudget({ status: 'bidding', awardedCents: 480000 }, placeholder).ok).toBe(false);
  });

  test.each(['baselineCents', 'trade', 'costCode', 'status', 'awardedCents', 'awardedBidId'])(
    'awarded slot: %s is immutable',
    (field) => {
      const body: any = { [field]: field === 'status' ? 'bidding' : field.endsWith('Cents') ? 1 : 'x' };
      const v = validateUpdateTradeBudget(body, awarded);
      expect(v.ok).toBe(false);
      expect(v.error).toContain('immutable');
    },
  );

  test('awarded slot: notes may still change', () => {
    expect(validateUpdateTradeBudget({ notes: 'PO signed' }, awarded).ok).toBe(true);
  });

  test('unknown status and empty update are rejected', () => {
    expect(validateUpdateTradeBudget({ status: 'billed' }, placeholder).ok).toBe(false);
    expect(validateUpdateTradeBudget({}, placeholder).ok).toBe(false);
  });

  test('non-string status is rejected (no String() coercion bypass)', () => {
    expect(validateUpdateTradeBudget({ status: ['awarded'] }, placeholder).ok).toBe(false);
    expect(validateUpdateTradeBudget({ status: { toString: () => 'awarded' } }, placeholder).ok).toBe(false);
    expect(validateUpdateTradeBudget({ status: 1 }, placeholder).ok).toBe(false);
    expect(validateUpdateTradeBudget({ status: null }, placeholder).ok).toBe(false);
  });
});

describe('summarizeTradeBudgets', () => {
  test('Marsden pilot total is 251557021 cents', () => {
    expect(MARSDEN_PILOT_TOTAL_CENTS).toBe(251557021);
    const slots = [
      { baselineCents: 200000000, status: 'placeholder' },
      { baselineCents: 51557021, status: 'bidding' },
    ];
    expect(summarizeTradeBudgets(slots).totalBaselineCents).toBe(251557021);
  });

  test('awarded totals count awarded slots only; junk cents ignored', () => {
    const totals = summarizeTradeBudgets([
      { baselineCents: 100, status: 'awarded', awardedCents: 90 },
      { baselineCents: 100, status: 'placeholder', awardedCents: 90 },
      { baselineCents: 1.5, status: 'placeholder' },
    ]);
    expect(totals).toMatchObject({ slotCount: 3, awardedCount: 1, totalBaselineCents: 200, totalAwardedCents: 90 });
  });

  test('isValidCents boundary checks', () => {
    expect(isValidCents(0)).toBe(true);
    expect(isValidCents(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(isValidCents(Number.MAX_SAFE_INTEGER + 1)).toBe(false);
    expect(isValidCents(true)).toBe(false);
    expect(isValidCents(null)).toBe(false);
  });
});

// ── Routes: roles + stamps ────────────────────────────────────────────

describe('trade-budget routes', () => {
  test('GC creates a slot stamped internal / never billable / never allowance', async () => {
    const { db, app } = setup();
    const { statusCode, payload } = await invoke(app, 'POST', LIST,
      reqFor('gc', 'gc-1', { projectId: 'proj-1' },
        { trade: 'Framing', costCode: '06-100', baselineCents: 25000000 }));
    expect(statusCode).toBe(201);
    expect(payload).toMatchObject({
      projectId: 'proj-1',
      trade: 'Framing',
      costCode: '06-100',
      slotKey: 'framing|06-100',
      baselineCents: 25000000,
      status: 'placeholder',
      awardedCents: null,
      source: 'manual',
      billable: false,
      isAllowance: false,
      visibility: 'internal',
      createdBy: 'gc-1',
      revision: 1,
    });
    expect(db.store.size).toBe(2); // project + slot
  });

  test('invalid cents create writes nothing', async () => {
    const { db, app } = setup();
    const { statusCode } = await invoke(app, 'POST', LIST,
      reqFor('admin', 'admin-1', { projectId: 'proj-1' },
        { trade: 'Framing', baselineCents: 100.25 }));
    expect(statusCode).toBe(400);
    expect(db.store.size).toBe(1); // project only
  });

  test('create on a missing project is 404 (project required)', async () => {
    const { app } = setup();
    const { statusCode } = await invoke(app, 'POST', LIST,
      reqFor('gc', 'gc-1', { projectId: 'nope' }, { trade: 'Framing', baselineCents: 1 }));
    expect(statusCode).toBe(404);
  });

  test('PM see-not-edit: assigned read OK, write 403, unassigned read 403', async () => {
    const { app } = setup({
      'projects/proj-1/tradeBudgets/s1': {
        projectId: 'proj-1', trade: 'Framing', baselineCents: 100, status: 'placeholder',
      },
    });
    const read = await invoke(app, 'GET', LIST, reqFor('projectManager', 'pm-1'));
    expect(read.statusCode).toBe(200);
    expect(read.payload.totals.totalBaselineCents).toBe(100);

    const write = await invoke(app, 'POST', LIST,
      reqFor('projectManager', 'pm-1', { projectId: 'proj-1' }, { trade: 'HVAC', baselineCents: 1 }));
    expect(write.statusCode).toBe(403);

    const patch = await invoke(app, 'PATCH', SLOT,
      reqFor('projectManager', 'pm-1', { projectId: 'proj-1', slotId: 's1' }, { baselineCents: 2 }));
    expect(patch.statusCode).toBe(403);

    const unassigned = await invoke(app, 'GET', LIST, reqFor('projectManager', 'pm-other'));
    expect(unassigned.statusCode).toBe(403);
  });

  test.each(['designer', 'client', 'sub', 'pending_gc'])(
    '%s gets no read and no write',
    async (role) => {
      const { app } = setup();
      const read = await invoke(app, 'GET', LIST, reqFor(role, 'u-1'));
      expect(read.statusCode).toBe(403);
      const write = await invoke(app, 'POST', LIST,
        reqFor(role, 'u-1', { projectId: 'proj-1' }, { trade: 'HVAC', baselineCents: 1 }));
      expect(write.statusCode).toBe(403);
    },
  );

  test('list totals match the Marsden pilot total', async () => {
    const { app } = setup({
      'projects/proj-1/tradeBudgets/a': { projectId: 'proj-1', trade: 'Framing', baselineCents: 200000000, status: 'placeholder' },
      'projects/proj-1/tradeBudgets/b': { projectId: 'proj-1', trade: 'HVAC', baselineCents: 51557021, status: 'placeholder' },
    });
    const { statusCode, payload } = await invoke(app, 'GET', LIST, reqFor('gc', 'gc-1'));
    expect(statusCode).toBe(200);
    expect(payload.totals).toMatchObject({ slotCount: 2, totalBaselineCents: MARSDEN_PILOT_TOTAL_CENTS });
  });

  test('award appends history once; later money edits 409; notes still work', async () => {
    const { db, app } = setup({
      'projects/proj-1/tradeBudgets/s1': {
        projectId: 'proj-1', trade: 'Framing', costCode: null, baselineCents: 500000,
        status: 'bidding', awardedCents: null, awardedBidId: null, awardHistory: [], revision: 2,
      },
    });
    const award = await invoke(app, 'PATCH', SLOT,
      reqFor('gc', 'gc-1', { projectId: 'proj-1', slotId: 's1' },
        { status: 'awarded', awardedCents: 480000, awardedBidId: 'bid-9' }));
    expect(award.statusCode).toBe(200);
    expect(award.payload).toMatchObject({ status: 'awarded', awardedCents: 480000, revision: 3 });
    expect(award.payload.awardHistory).toHaveLength(1);
    expect(award.payload.awardHistory[0]).toMatchObject({
      awardedCents: 480000, awardedBidId: 'bid-9', baselineCentsAtAward: 500000, awardedBy: 'gc-1',
    });

    const reAward = await invoke(app, 'PATCH', SLOT,
      reqFor('gc', 'gc-1', { projectId: 'proj-1', slotId: 's1' },
        { status: 'awarded', awardedCents: 1 }));
    expect(reAward.statusCode).toBe(409);

    const editBaseline = await invoke(app, 'PATCH', SLOT,
      reqFor('admin', 'admin-1', { projectId: 'proj-1', slotId: 's1' }, { baselineCents: 1 }));
    expect(editBaseline.statusCode).toBe(409);
    expect(db.store.get('projects/proj-1/tradeBudgets/s1').baselineCents).toBe(500000);
    expect(db.store.get('projects/proj-1/tradeBudgets/s1').awardHistory).toHaveLength(1);

    const notes = await invoke(app, 'PATCH', SLOT,
      reqFor('gc', 'gc-1', { projectId: 'proj-1', slotId: 's1' }, { notes: 'PO signed' }));
    expect(notes.statusCode).toBe(200);
    expect(notes.payload.notes).toBe('PO signed');
  });

  test('patching a missing slot is 404; baseline edit bumps revision + slotKey', async () => {
    const { app } = setup({
      'projects/proj-1/tradeBudgets/s1': {
        projectId: 'proj-1', trade: 'Framing', costCode: null, baselineCents: 500000,
        status: 'placeholder', revision: 1,
      },
    });
    const missing = await invoke(app, 'PATCH', SLOT,
      reqFor('gc', 'gc-1', { projectId: 'proj-1', slotId: 'nope' }, { baselineCents: 1 }));
    expect(missing.statusCode).toBe(404);

    const edit = await invoke(app, 'PATCH', SLOT,
      reqFor('gc', 'gc-1', { projectId: 'proj-1', slotId: 's1' },
        { trade: 'Framing & Trusses', baselineCents: 510000 }));
    expect(edit.statusCode).toBe(200);
    expect(edit.payload).toMatchObject({
      trade: 'Framing & Trusses', baselineCents: 510000, revision: 2, slotKey: 'framing & trusses|',
    });
  });
});
