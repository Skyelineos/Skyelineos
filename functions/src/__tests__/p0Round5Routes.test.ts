/**
 * P0 round 5 — ChatGPT round-4 HOLD blocker C: SelectionsBoard bypassed the
 * server approve route; direct client CO create + decision endpoint let a
 * homeowner fabricate/self-approve a CO and inflate contractAmount.
 * Route-level tests over selectionApproveRoute (items shape) +
 * changeOrderRoutes (origin gate, decidedBy, transitions), plus source
 * sweeps proving the portal no longer writes COs/selection approvals
 * directly. Rules side: isolationRules.test.tsx round-5 block.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { registerSelectionApproveRoute, selectionOverageCoId } from '../projects/selectionApproveRoute';
import { registerChangeOrderRoutes } from '../projects/changeOrderRoutes';

jest.mock('firebase-admin', () => {
  const firestoreFn: any = () => (globalThis as any).__fakeDb;
  firestoreFn.FieldValue = { serverTimestamp: () => 'SERVER_TIMESTAMP' };
  firestoreFn.FieldPath = { documentId: () => '__name__' };
  return { firestore: firestoreFn, auth: () => ({}),
    storage: () => { throw new Error('no storage'); },
    messaging: () => ({ send: async () => 'noop' }) };
});

const UID = {
  admin: 'u-admin',
  gc: 'u-gc',
  pmA: 'u-pm-a',
  pmB: 'u-pm-b',
  clientA: 'u-client-a',
  clientB: 'u-client-b',
  designerA: 'u-designer-a',
  subA: 'u-sub-a',
} as const;
type Who = keyof typeof UID;
type Caller = Who | 'anon';
const EVERYONE: Who[] = ['admin', 'gc', 'pmA', 'pmB', 'clientA', 'clientB', 'designerA', 'subA'];
const ROLE: Record<Who, string> = {
  admin: 'admin',
  gc: 'gc',
  pmA: 'projectManager',
  pmB: 'project_manager',
  clientA: 'client',
  clientB: 'client',
  designerA: 'designer',
  subA: 'sub',
};
const EMAIL: Record<Who, string> = {
  admin: 'admin@test.local',
  gc: 'gc@test.local',
  pmA: 'pm-a@test.local',
  pmB: 'pm-b@test.local',
  clientA: 'client-a@test.local',
  clientB: 'client-b@test.local',
  designerA: 'designer-a@test.local',
  subA: 'sub-a@test.local',
};

// --- In-memory fake Firestore (with serialized transactions) --------------
function makeFakeDb(seed: Record<string, any>) {
  const store = new Map<string, any>(Object.entries(seed));
  let autoId = 0;
  const docRef = (path: string): any => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return { id: path.split('/').pop() as string, exists: data !== undefined, data: () => data, ref: docRef(path) };
    },
    set: async (data: any, opts?: any) => {
      store.set(path, opts?.merge ? { ...(store.get(path) || {}), ...data } : { ...data });
    },
    // Round 8: draw-period get-or-create uses create() (never clobber).
    create: async (data: any) => {
      if (store.has(path)) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 });
      store.set(path, { ...data });
    },
    update: async (data: any) => {
      if (!store.has(path)) throw new Error(`fake db: update on missing doc ${path}`);
      store.set(path, { ...store.get(path), ...data });
    },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const matches = (data: any, f: { field: string; op: string; value: any }) => {
    const v = data?.[f.field];
    if (f.op === '==') return v === f.value;
    if (f.op === 'array-contains') return Array.isArray(v) && v.includes(f.value);
    if (f.op === 'in') return Array.isArray(f.value) && f.value.includes(v);
    throw new Error(`fake db: unsupported op ${f.op}`);
  };
  const queryRef = (path: string, filters: Array<{ field: string; op: string; value: any }>): any => {
    const q: any = {
      where: (field: string, op: string, value: any) => queryRef(path, [...filters, { field, op, value }]),
      orderBy: () => q,
      limit: () => q,
      get: async () => {
        const docs: any[] = [];
        for (const [key, data] of store.entries()) {
          if (!key.startsWith(`${path}/`) || key.slice(path.length + 1).includes('/')) continue;
          if (!filters.every((f) => matches(data, f))) continue;
          docs.push({ id: key.split('/').pop() as string, data: () => data, ref: docRef(key) });
        }
        return { docs, empty: docs.length === 0, size: docs.length, forEach: (cb: any) => docs.forEach(cb) };
      },
    };
    return q;
  };
  const collectionRef = (path: string): any => ({
    ...queryRef(path, []),
    doc: (id: string) => docRef(`${path}/${id}`),
    add: async (data: any) => {
      const id = `auto-${++autoId}`;
      store.set(`${path}/${id}`, { ...data });
      return docRef(`${path}/${id}`);
    },
  });
  // Serialized transactions: reads see committed state, writes are
  // buffered and applied when the callback resolves (nothing on throw).
  let lock: Promise<unknown> = Promise.resolve();
  const runTransaction = (fn: (tx: any) => Promise<any>) => {
    const run = lock.then(async () => {
      const writes: Array<() => void> = [];
      const tx = {
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => {
          writes.push(() => store.set(ref.path, opts?.merge ? { ...(store.get(ref.path) || {}), ...data } : { ...data }));
        },
        update: (ref: any, data: any) => {
          if (!store.has(ref.path)) throw new Error(`fake db: tx.update on missing doc ${ref.path}`);
          writes.push(() => store.set(ref.path, { ...store.get(ref.path), ...data }));
        },
        create: (ref: any, data: any) => {
          if (store.has(ref.path)) throw new Error('ALREADY_EXISTS');
          writes.push(() => store.set(ref.path, { ...data }));
        },
      };
      const out = await fn(tx);
      writes.forEach((w) => w());
      return out;
    });
    lock = run.catch(() => undefined);
    return run;
  };
  return {
    store,
    collection: (name: string) => collectionRef(name),
    doc: (path: string) => docRef(path),
    runTransaction,
  };
}

// --- Fake Express app + chain runner ---------------------------------------
type Handler = (req: any, res: any, next: any) => any;
function makeApp() {
  const routes = new Map<string, Handler[]>();
  const reg = (m: string) => (path: string, ...handlers: Handler[]) => { routes.set(`${m} ${path}`, handlers); };
  return { routes, get: reg('GET'), post: reg('POST'), put: reg('PUT'), patch: reg('PATCH'), delete: reg('DELETE') };
}
const fakeAuth: Handler = (req, res, next) => {
  if (!req.user?.uid) return res.status(401).json({ error: 'No token' });
  return next();
};
function makeReq(who: Caller, opts: { body?: any; params?: any; query?: any; email?: string; verified?: boolean; headers?: any } = {}): any {
  const base: any = { params: { ...(opts.params || {}) }, body: opts.body ?? {}, query: { ...(opts.query || {}) }, headers: { ...(opts.headers || {}) } };
  if (who === 'anon') return base;
  base.user = { uid: UID[who], email: opts.email ?? EMAIL[who], email_verified: opts.verified ?? true };
  base.userProfile = { role: ROLE[who], name: `Name ${who}`, email: EMAIL[who] };
  return base;
}
async function runHandlers(handlers: Handler[], req: any): Promise<{ status: number; body: any }> {
  let status = 200;
  let body: any;
  const res: any = {
    status(code: number) { status = code; return res; },
    json(b: any) { body = b; return res; },
    send(b: any) { body = b; return res; },
  };
  const pending: Promise<unknown>[] = [];
  let i = 0;
  const next = (): Promise<void> => {
    const h = handlers[i++];
    if (!h) return Promise.resolve();
    const p = Promise.resolve(h(req, res, next));
    pending.push(p);
    return p.then(() => undefined);
  };
  next();
  for (let settled = 0; settled < pending.length; settled++) await pending[settled];
  return { status, body };
}
async function call(app: ReturnType<typeof makeApp>, key: string, req: any) {
  const handlers = app.routes.get(key);
  if (!handlers) throw new Error(`route not registered: ${key}`);
  return runHandlers(handlers, req);
}
/** Run only the gate middleware (every handler but the last). */
async function gatesPass(app: ReturnType<typeof makeApp>, key: string, req: any): Promise<{ passed: boolean; status: number }> {
  const handlers = app.routes.get(key);
  if (!handlers) throw new Error(`route not registered: ${key}`);
  let status = 200;
  for (const mw of handlers.slice(0, -1)) {
    let nextCalled = false;
    const res: any = { status(c: number) { status = c; return res; }, json() { return res; } };
    await mw(req, res, () => { nextCalled = true; });
    if (!nextCalled) return { passed: false, status };
  }
  return { passed: true, status: 200 };
}
const snapshot = () => JSON.stringify([...db.store.entries()].sort(([a], [b]) => a.localeCompare(b)));


function seed() {
  const s: Record<string, any> = {};
  for (const who of EVERYONE) s[`users/${UID[who]}`] = { role: ROLE[who], name: `Name ${who}` };
  s[`users/${UID.clientA}`].linkedContactId = 'contact-client-a';
  s[`users/${UID.clientB}`].linkedContactId = 'contact-client-b';
  s['projects/projA'] = { name: 'Alpha', contractAmount: 100000, assignedUserIds: [UID.pmA, UID.designerA, UID.subA], clientIds: ['contact-client-a'] };
  s['projects/projB'] = { name: 'Beta', contractAmount: 200000, assignedUserIds: [UID.pmB], clientIds: ['contact-client-b'] };
  s['contacts/contact-client-a'] = { name: 'Homeowner A', role: 'client', linkedUserId: UID.clientA };
  s['contacts/contact-client-b'] = { name: 'Homeowner B', role: 'client', linkedUserId: UID.clientB };
  // Items-shape selection (SelectionsBoard): proposed 2500+500, removed 9999, allowance 1000 → overage 2000
  s['projects/projA/selections/selItems'] = {
    room: 'Kitchen', area: 'Backsplash', category: 'Tile', allowanceAmount: 1000,
    locked: false, clientApprovalStatus: 'Checking w/ Client',
    items: [
      { id: 'i1', status: 'proposed', totalCost: 2500 },
      { id: 'i2', status: 'proposed', totalCost: 500 },
      { id: 'i3', status: 'removed', totalCost: 9999 },
    ],
  };
  s['projects/projA/selections/selLocked'] = {
    room: 'Bath', area: 'Floor', category: 'Tile', allowanceAmount: 100,
    locked: true, clientApprovalStatus: 'Checking w/ Client',
    items: [{ id: 'i1', status: 'proposed', totalCost: 5000 }],
  };
  s['projects/projA/selections/selNotAwaiting'] = {
    room: 'Bath', area: 'Walls', category: 'Paint', allowanceAmount: 100,
    locked: false, clientApprovalStatus: 'Checking w/ Builder',
    items: [{ id: 'i1', status: 'proposed', totalCost: 5000 }],
  };
  // COs: fabricated (no origin, pre-fix shape), gc-issued, server-issued, cross-project
  s['changeOrders/coFabricated'] = { projectId: 'projA', title: 'Fake', amount: 10000000, status: 'pending', sourceSelectionId: 'selItems', initiatedBy: 'contact-client-a', clientId: 'contact-client-a' };
  s['changeOrders/coGc'] = { projectId: 'projA', title: 'GC CO', amount: 7000, status: 'pending', origin: 'gc', createdBy: UID.gc };
  s['changeOrders/coServer'] = { projectId: 'projA', title: 'Server CO', amount: 2000, status: 'pending', origin: 'server', sourceSelectionId: 'selItems' };
  s['changeOrders/coProjB'] = { projectId: 'projB', title: 'B CO', amount: 3000, status: 'pending', origin: 'gc' };
  s['changeOrders/coDeclined'] = { projectId: 'projA', title: 'Declined', amount: 100, status: 'declined', origin: 'gc' };
  // Round 7 marker states on approved COs
  s['changeOrders/coLegacyApproved'] = { projectId: 'projA', title: 'Legacy approved', amount: 4000, status: 'approved', origin: 'gc' };
  s['changeOrders/coApprovedNotApplied'] = { projectId: 'projA', title: 'Approved not applied', amount: 3000, status: 'approved', origin: 'gc', contractAmountApplied: false };
  s['changeOrders/coApprovedApplied'] = { projectId: 'projA', title: 'Approved applied', amount: 5000, status: 'approved', origin: 'gc', contractAmountApplied: true };
  // Round 6: fail-closed clientApprovalStatus states
  const itemsSel = (over: any) => ({
    room: 'Kitchen', area: 'Floor', category: 'Tile', allowanceAmount: 100,
    locked: false, items: [{ id: 'i1', status: 'proposed', totalCost: 5000 }], ...over,
  });
  s['projects/projA/selections/selMissing'] = itemsSel({});
  s['projects/projA/selections/selNull'] = itemsSel({ clientApprovalStatus: null });
  s['projects/projA/selections/selUnexpected'] = itemsSel({ clientApprovalStatus: 'Pending Options' });
  s['projects/projA/selections/selLegacyOpt'] = {
    category: 'Tile', allowanceAmount: 1000, status: 'pending_approval', locked: false,
    options: [{ id: 'opt1', name: 'Marble', totalCost: 3000 }],
  };
  return s;
}
let db: ReturnType<typeof makeFakeDb>;
beforeEach(() => { db = makeFakeDb(seed()); (globalThis as any).__fakeDb = db; });


const REPO = resolve(__dirname, '../../..');
const read = (p: string) => readFileSync(resolve(REPO, p), 'utf8');

describe('round 5: items-shape selection approve (SelectionsBoard path)', () => {
  const KEY = 'POST /api/projects/:projectId/selections/:selectionId/approve';
  const app = makeApp();
  beforeEach(() => { app.routes.clear(); registerSelectionApproveRoute(app, db as any); });
  const approve = (who: Caller, selectionId = 'selItems', body: any = {}, projectId = 'projA') =>
    call(app, KEY, makeReq(who, { params: { projectId, selectionId }, body }));
  const cos = () => [...db.store.entries()].filter(([k]) => k.startsWith('changeOrders/'));

  test('portal flow: owning client approves items; server prices overage 2000, CO origin server, items approved', async () => {
    const out = await approve('clientA', 'selItems', { amount: 1, approvedBy: 'u-spoofed', overage: 1 });
    expect(out.status).toBe(200);
    expect(out.body.overage).toBe(2000);
    const coId = selectionOverageCoId('projA', 'selItems', 'items');
    expect(out.body.changeOrderId).toBe(coId);
    expect(db.store.get(`changeOrders/${coId}`)).toMatchObject({
      projectId: 'projA', amount: 2000, status: 'pending', origin: 'server',
      sourceSelectionId: 'selItems', initiatedBy: UID.clientA,
    });
    const sel = db.store.get('projects/projA/selections/selItems');
    expect(sel.clientApprovalStatus).toBe('Approved');
    expect(sel.approvedBy).toBe(UID.clientA);
    expect(sel.items.map((i: any) => i.status)).toEqual(['approved', 'approved', 'removed']);
    expect(JSON.stringify(sel)).not.toContain('u-spoofed');
  });

  test('double-click / concurrent approve → exactly one new CO', async () => {
    const before = cos().length;
    const results = await Promise.all([approve('clientA'), approve('clientA'), approve('gc')]);
    for (const r of results) expect(r.status).toBe(200);
    expect(cos().length).toBe(before + 1);
    expect(new Set(results.map((r) => r.body.changeOrderId)).size).toBe(1);
  });

  test('locked selection → 403, no CO, no write', async () => {
    const before = snapshot();
    expect((await approve('clientA', 'selLocked')).status).toBe(403);
    expect((await approve('gc', 'selLocked')).status).toBe(403);
    expect(snapshot()).toBe(before);
  });

  test('client cannot approve a selection not awaiting them; GC can record offline approval', async () => {
    expect((await approve('clientA', 'selNotAwaiting')).status).toBe(409);
    expect((await approve('gc', 'selNotAwaiting')).status).toBe(200);
  });

  test('PM/sub/designer/other client → 403 on items path too', async () => {
    for (const who of ['pmA', 'subA', 'designerA', 'clientB'] as Who[]) {
      expect([who, (await approve(who)).status]).toEqual([who, 403]);
    }
  });
});

describe('round 5: CO decision origin gate + transitions', () => {
  const KEY = 'PATCH /api/projects/:projectId/change-orders/:coId/decision';
  const app = makeApp();
  beforeEach(() => { app.routes.clear(); registerChangeOrderRoutes(app, db as any); });
  const decide = (who: Caller, coId: string, body: any = { decision: 'approved' }, projectId = 'projA') =>
    call(app, KEY, makeReq(who, { params: { projectId, coId }, body }));
  const contract = () => db.store.get('projects/projA').contractAmount;

  test('fabricated $10M CO (no origin): client approval 403, contract unchanged', async () => {
    const out = await decide('clientA', 'coFabricated', { decision: 'approved', decidedBy: UID.clientA });
    expect(out.status).toBe(403);
    expect(contract()).toBe(100000);
    expect(db.store.get('changeOrders/coFabricated').status).toBe('pending');
  });

  test('legit GC CO: client approves exactly once; forged decidedBy ignored; replay no double bump', async () => {
    const out = await decide('clientA', 'coGc', { decision: 'approved', decidedBy: 'u-spoofed' });
    expect(out.status).toBe(200);
    expect(contract()).toBe(107000);
    expect(db.store.get('changeOrders/coGc')).toMatchObject({ status: 'approved', decidedBy: UID.clientA, contractAmountApplied: true });
    const again = await decide('clientA', 'coGc');
    expect(again.status).toBe(200);
    expect(again.body.alreadyDecided).toBe(true);
    expect(contract()).toBe(107000);
    // approved → declined is not a valid transition
    expect((await decide('clientA', 'coGc', { decision: 'declined' })).status).toBe(409);
    expect(contract()).toBe(107000);
  });

  test('server-origin CO is client-decidable; declined CO cannot flip to approved', async () => {
    expect((await decide('clientA', 'coServer')).status).toBe(200);
    expect(contract()).toBe(102000);
    expect((await decide('clientA', 'coDeclined')).status).toBe(409);
    expect(contract()).toBe(102000);
  });

  test('cross-project CO → denied, contract unchanged', async () => {
    expect((await decide('clientA', 'coProjB')).status).toBe(400);
    expect((await decide('clientB', 'coGc', { decision: 'approved' }, 'projB')).status).toBe(400);
    expect(contract()).toBe(100000);
    expect(db.store.get('projects/projB').contractAmount).toBe(200000);
  });

  test('GC can still decide a legacy no-origin CO (builder confirms it)', async () => {
    expect((await decide('gc', 'coFabricated', { decision: 'declined' })).status).toBe(200);
    expect(contract()).toBe(100000);
  });

  test('CO create API stamps origin gc + createdBy, strips spoofed origin/decidedBy; client cannot create', async () => {
    const create = (who: Caller) => call(app, 'POST /api/projects/:projectId/change-orders',
      makeReq(who, { params: { projectId: 'projA' }, body: { title: 'X', amount: 5, origin: 'server', decidedBy: 'u-spoofed', status: 'approved', contractAmountApplied: true, sourceSelectionId: 'selItems' } }));
    expect((await create('clientA')).status).toBe(403);
    const out = await create('gc');
    expect(out.status).toBe(201);
    expect(out.body).toMatchObject({ origin: 'gc', createdBy: UID.gc, status: 'pending', contractAmountApplied: false });
    expect(out.body.sourceSelectionId).toBeUndefined();
    expect(out.body.decidedBy).toBeUndefined();
  });
});

describe('round 5: portal source sweeps (no direct writes remain)', () => {
  test('SelectionsBoard + ClientDecisions approve via server route, no direct CO/selection-approval writes', () => {
    const board = read('client/src/components/client-portal/SelectionsBoard.tsx');
    expect(board).toMatch(/authFetch\(`\/api\/projects\/\$\{projectId\}\/selections\/\$\{sel\.id\}\/approve`/);
    expect(board).not.toMatch(/addDoc\(collection\(db, 'changeOrders'\)/);
    expect(board).not.toMatch(/clientApprovalStatus: 'Approved'/);
    const decisions = read('client/src/components/client-portal/ClientDecisions.tsx');
    expect(decisions).toMatch(/selections\/\$\{sel\.id\}\/approve/);
    expect(decisions).not.toMatch(/clientApprovalStatus: 'Approved'/);
  });
  test('ChangeOrdersTab is authenticated and sends no decidedBy', () => {
    const tab = read('client/src/components/client-portal/ChangeOrdersTab.tsx');
    expect(tab).toMatch(/authFetch\(`\/api\/projects/);
    expect(tab).not.toMatch(/decidedBy: clientId/);
  });
  test('rules: no client changeOrders create branch; selection client update is diff-restricted', () => {
    const rules = read('firestore.rules');
    const coBlock = rules.slice(rules.indexOf('match /changeOrders/{orderId}'), rules.indexOf('// Safety forms'));
    expect(coBlock).toMatch(/allow create: if isGCOnly\(\)/);
    expect(coBlock).toMatch(/contractAmountApplied', false\) == false/);
    expect(coBlock).toMatch(/'contractAmountApplied', 'contractDeltaApplied',/);
    // Round 8: budget/draw link fields are server-only too.
    expect(coBlock).toMatch(/budgetApplied', false\) == false/);
    expect(coBlock).toMatch(/'budgetApplied', 'budgetDeltaApplied', 'budgetTrade',/);
    expect(coBlock).toMatch(/'drawPeriodId', 'drawPeriodLabel', 'drawBilledAmount',/);
    expect(coBlock).not.toMatch(/clientOwnsProjectId/);
    expect(rules).toMatch(/affectedKeys\(\)\.hasOnly\(\[/);
  });
  test('index.ts registers changeOrderRoutes; inline decision handler gone', () => {
    const index = read('functions/src/index.ts');
    expect(index).toMatch(/registerChangeOrderRoutes\(app, db\)/);
    expect(index).not.toMatch(/app\.patch\('\/api\/projects\/:projectId\/change-orders\/:coId\/decision'/);
  });
});

describe('round 6 P1: selection approve fails closed on missing/null/unexpected state', () => {
  const KEY = 'POST /api/projects/:projectId/selections/:selectionId/approve';
  const app = makeApp();
  beforeEach(() => { app.routes.clear(); registerSelectionApproveRoute(app, db as any); });
  const approve = (who: Caller, selectionId: string, body: any = {}) =>
    call(app, KEY, makeReq(who, { params: { projectId: 'projA', selectionId }, body }));

  test.each(['selMissing', 'selNull', 'selUnexpected'])(
    'client approve %s → 409, no write, no CO', async (selId) => {
      const before = snapshot();
      expect((await approve('clientA', selId)).status).toBe(409);
      expect(snapshot()).toBe(before);
    });

  test('legacy pending_approval (no clientApprovalStatus) still client-approvable', async () => {
    const out = await approve('clientA', 'selLegacyOpt', { optionId: 'opt1' });
    expect(out.status).toBe(200);
    expect(out.body.overage).toBe(2000);
  });

  test('GC can still record offline approval from missing-state selection', async () => {
    expect((await approve('gc', 'selMissing')).status).toBe(200);
  });
});

describe('round 6 P1: GC decisions via endpoint (canonical, exactly-once contract)', () => {
  const KEY = 'PATCH /api/projects/:projectId/change-orders/:coId/decision';
  const app = makeApp();
  beforeEach(() => { app.routes.clear(); registerChangeOrderRoutes(app, db as any); });
  const decide = (who: Caller, coId: string, decision: string) =>
    call(app, KEY, makeReq(who, { params: { projectId: 'projA', coId }, body: { decision, decidedBy: 'u-spoofed' } }));
  const contract = () => db.store.get('projects/projA').contractAmount;

  test('GC approval updates contractAmount exactly once, audit from auth', async () => {
    expect((await decide('gc', 'coGc', 'approved')).status).toBe(200);
    expect(contract()).toBe(107000);
    expect(db.store.get('changeOrders/coGc')).toMatchObject({
      status: 'approved', previousStatus: 'pending', decidedBy: UID.gc, decidedByRole: 'gc',
    });
    const replay = await decide('gc', 'coGc', 'approved');
    expect(replay.body.alreadyDecided).toBe(true);
    expect(contract()).toBe(107000);
    // concurrent double-approve on a fresh CO also bumps once
    const both = await Promise.all([decide('admin', 'coServer', 'approved'), decide('gc', 'coServer', 'approved')]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(contract()).toBe(109000);
  });

  test('GC reject is canonical declined; client cannot void; GC void pending has no contract effect', async () => {
    expect((await decide('gc', 'coGc', 'declined')).status).toBe(200);
    expect(db.store.get('changeOrders/coGc').status).toBe('declined');
    expect(contract()).toBe(100000);
    expect((await decide('clientA', 'coServer', 'voided')).status).toBe(403);
    expect((await decide('gc', 'coServer', 'voided')).status).toBe(200);
    expect(db.store.get('changeOrders/coServer').status).toBe('voided');
    expect(contract()).toBe(100000);
    expect((await decide('gc', 'coServer', 'approved')).status).toBe(409);
  });

  test('GC void of approved CO reverses contractAmount exactly once', async () => {
    await decide('gc', 'coGc', 'approved');
    expect(contract()).toBe(107000);
    expect((await decide('gc', 'coGc', 'voided')).status).toBe(200);
    expect(contract()).toBe(100000);
    expect(db.store.get('changeOrders/coGc')).toMatchObject({ status: 'voided', previousStatus: 'approved', contractAmountApplied: false });
    const replay = await decide('gc', 'coGc', 'voided');
    expect(replay.body.alreadyDecided).toBe(true);
    expect(contract()).toBe(100000);
  });

  test('source sweep: ChangeOrders.tsx has no direct decision writes', () => {
    const page = read('client/src/pages/ChangeOrders.tsx');
    expect(page).not.toMatch(/updateDoc\(/);
    expect(page).toMatch(/authFetch\(`\/api\/projects\/\$\{co\.projectId\}\/change-orders\/\$\{co\.id\}\/decision`/);
    expect(page).toMatch(/decideCO\(co, 'declined'\)/);
    expect(page).toMatch(/decideCO\(co, 'voided'\)/);
    const rules = read('firestore.rules');
    const coBlock = rules.slice(rules.indexOf('match /changeOrders/{orderId}'), rules.indexOf('// Safety forms'));
    expect(coBlock).toMatch(/affectedKeys\(\)/);
    expect(coBlock).toMatch(/'status', 'amount', 'totalAmount'/);
  });
});

describe('round 7: legacy options require optionId; contractAmountApplied marker; void returns selection to GC review', () => {
  const APPROVE_KEY = 'POST /api/projects/:projectId/selections/:selectionId/approve';
  const DECIDE_KEY = 'PATCH /api/projects/:projectId/change-orders/:coId/decision';
  const app = makeApp();
  beforeEach(() => {
    app.routes.clear();
    registerSelectionApproveRoute(app, db as any);
    registerChangeOrderRoutes(app, db as any);
  });
  const approve = (who: Caller, selectionId: string, body: any = {}) =>
    call(app, APPROVE_KEY, makeReq(who, { params: { projectId: 'projA', selectionId }, body }));
  const decide = (who: Caller, coId: string, decision: string) =>
    call(app, DECIDE_KEY, makeReq(who, { params: { projectId: 'projA', coId }, body: { decision } }));
  const contract = () => db.store.get('projects/projA').contractAmount;

  test('legacy options approval without optionId → 400, no write, no CO (client and GC)', async () => {
    const before = snapshot();
    expect((await approve('clientA', 'selLegacyOpt')).status).toBe(400);
    expect((await approve('clientA', 'selLegacyOpt', { optionId: '' })).status).toBe(400);
    expect((await approve('gc', 'selLegacyOpt')).status).toBe(400);
    expect(snapshot()).toBe(before);
    // with optionId it still works and the minted CO starts unapplied
    const out = await approve('clientA', 'selLegacyOpt', { optionId: 'opt1' });
    expect(out.status).toBe(200);
    expect(db.store.get(`changeOrders/${out.body.changeOrderId}`))
      .toMatchObject({ status: 'pending', origin: 'server', contractAmountApplied: false });
  });

  test('new approval sets marker true transactionally with the contract bump', async () => {
    const out = await decide('clientA', 'coGc', 'approved');
    expect(out.status).toBe(200);
    expect(out.body.contractAmountApplied).toBe(true);
    expect(contract()).toBe(107000);
    expect(db.store.get('changeOrders/coGc').contractAmountApplied).toBe(true);
  });

  test('void approved marker=true subtracts once and flips marker false', async () => {
    expect((await decide('gc', 'coApprovedApplied', 'voided')).status).toBe(200);
    expect(contract()).toBe(95000);
    expect(db.store.get('changeOrders/coApprovedApplied'))
      .toMatchObject({ status: 'voided', contractAmountApplied: false });
    const replay = await decide('gc', 'coApprovedApplied', 'voided');
    expect(replay.body.alreadyDecided).toBe(true);
    expect(contract()).toBe(95000);
  });

  test('void approved marker=false proceeds with NO subtraction', async () => {
    expect((await decide('gc', 'coApprovedNotApplied', 'voided')).status).toBe(200);
    expect(contract()).toBe(100000);
    expect(db.store.get('changeOrders/coApprovedNotApplied'))
      .toMatchObject({ status: 'voided', contractAmountApplied: false });
  });

  test('void legacy approved CO (no marker) → 409 manual reconciliation, zero writes', async () => {
    const before = snapshot();
    const out = await decide('gc', 'coLegacyApproved', 'voided');
    expect(out.status).toBe(409);
    expect(out.body.error).toMatch(/manual reconciliation/);
    expect(snapshot()).toBe(before);
    expect(contract()).toBe(100000);
  });

  test('voiding approved overage CO returns selection to GC review; re-approval mints a fresh CO', async () => {
    // client approves items selection → server CO (overage 2000)
    const approved = await approve('clientA', 'selItems');
    expect(approved.status).toBe(200);
    const coId = approved.body.changeOrderId;
    // CO approved → contract bump + marker + selection approved
    expect((await decide('clientA', coId, 'approved')).status).toBe(200);
    expect(contract()).toBe(102000);
    expect(db.store.get(`changeOrders/${coId}`).contractAmountApplied).toBe(true);
    expect(db.store.get('projects/projA/selections/selItems'))
      .toMatchObject({ status: 'approved', clientApprovalStatus: 'Approved', changeOrderId: coId });
    // GC voids → contract reversed, marker false, selection back to GC review
    expect((await decide('gc', coId, 'voided')).status).toBe(200);
    expect(contract()).toBe(100000);
    expect(db.store.get(`changeOrders/${coId}`))
      .toMatchObject({ status: 'voided', contractAmountApplied: false });
    const sel = db.store.get('projects/projA/selections/selItems');
    expect(sel.clientApprovalStatus).toBe('Checking w/ Builder');
    expect(sel.status).toBe('pending_approval');
    expect(sel.changeOrderId).toBeNull();
    expect(sel.approvedOverage).toBe(0);
    expect(sel.items.map((i: any) => i.status)).toEqual(['proposed', 'proposed', 'removed']);
    // client cannot re-approve while it sits with the builder
    expect((await approve('clientA', 'selItems')).status).toBe(409);
    // GC sends it back to the client; re-approval mints a NEW pending CO
    db.store.set('projects/projA/selections/selItems', { ...sel, clientApprovalStatus: 'Checking w/ Client' });
    const again = await approve('clientA', 'selItems');
    expect(again.status).toBe(200);
    expect(again.body.changeOrderId).toBe(`${coId}-r2`);
    expect(db.store.get(`changeOrders/${coId}-r2`))
      .toMatchObject({ status: 'pending', amount: 2000, contractAmountApplied: false });
    expect(db.store.get(`changeOrders/${coId}`).status).toBe('voided');
  });

  test('voiding a PENDING overage CO does not reset the selection', async () => {
    const approved = await approve('clientA', 'selItems');
    const coId = approved.body.changeOrderId;
    expect((await decide('gc', coId, 'voided')).status).toBe(200);
    expect(contract()).toBe(100000);
    expect(db.store.get('projects/projA/selections/selItems'))
      .toMatchObject({ clientApprovalStatus: 'Approved', status: 'pending_change_order', changeOrderId: coId });
  });
});

describe('contractAmount guard: missing contract amount fails closed (Dec 16, 2026)', () => {
  const KEY = 'PATCH /api/projects/:projectId/change-orders/:coId/decision';
  const app = makeApp();
  beforeEach(() => {
    app.routes.clear(); registerChangeOrderRoutes(app, db as any);
    db.store.set('projects/projC', { name: 'No Contract', assignedUserIds: [], clientIds: [] });
    db.store.set('changeOrders/coNoContract', { projectId: 'projC', title: 'CO', amount: 5000, status: 'pending', origin: 'gc', contractAmountApplied: false });
    db.store.set('changeOrders/coNoContractApplied', { projectId: 'projC', title: 'Applied', amount: 5000, status: 'approved', origin: 'gc', contractAmountApplied: true });
    db.store.set('changeOrders/coZero', { projectId: 'projC', title: 'Zero', amount: 0, status: 'pending', origin: 'gc', contractAmountApplied: false });
  });
  const decide = (coId: string, decision: string) =>
    call(app, KEY, makeReq('gc', { params: { projectId: 'projC', coId }, body: { decision } }));

  test('approving a CO that changes the contract → 409, no writes', async () => {
    const before = snapshot();
    const out = await decide('coNoContract', 'approved');
    expect(out.status).toBe(409);
    expect(out.body.error).toMatch(/no contract amount recorded/);
    expect(snapshot()).toBe(before);
    expect(db.store.get('projects/projC').contractAmount).toBeUndefined();
  });

  test('voiding an applied CO with no contract amount → 409, no writes', async () => {
    const before = snapshot();
    expect((await decide('coNoContractApplied', 'voided')).status).toBe(409);
    expect(snapshot()).toBe(before);
  });

  test('declining, and approving a $0 CO, still work without a contract amount', async () => {
    expect((await decide('coNoContract', 'declined')).status).toBe(200);
    expect((await decide('coZero', 'approved')).status).toBe(200);
    expect(db.store.get('projects/projC').contractAmount).toBeUndefined();
  });

  // Claude NO-GO (Dec 16, 2026): budget is an estimate, not the
  // contract — no budget fallback, and a present-but-invalid
  // contractAmount must 409 rather than fall through to anything.
  test('numeric budget alone is NOT a base → 409, no writes', async () => {
    db.store.set('projects/projC', { name: 'Budget Only', budget: 80000, assignedUserIds: [], clientIds: [] });
    const before = snapshot();
    const out = await decide('coNoContract', 'approved');
    expect(out.status).toBe(409);
    expect(out.body.error).toMatch(/no contract amount recorded/);
    expect(snapshot()).toBe(before);
    expect(db.store.get('projects/projC').contractAmount).toBeUndefined();
  });

  test.each([
    ['string', '850000'],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['boolean', true],
    ['object', { amount: 850000 }],
  ])('present-but-invalid contractAmount (%s) + numeric budget → 409, never falls through', async (_label, contractAmount) => {
    db.store.set('projects/projC', { name: 'Corrupt', contractAmount, budget: 80000, assignedUserIds: [], clientIds: [] });
    const before = snapshot();
    const out = await decide('coNoContract', 'approved');
    expect(out.status).toBe(409);
    expect(out.body.error).toMatch(/not a valid number/);
    expect(snapshot()).toBe(before);
  });

  test('present-but-invalid contractAmount also blocks voiding an applied CO', async () => {
    db.store.set('projects/projC', { name: 'Corrupt', contractAmount: '850000', budget: 80000, assignedUserIds: [], clientIds: [] });
    const before = snapshot();
    expect((await decide('coNoContractApplied', 'voided')).status).toBe(409);
    expect(snapshot()).toBe(before);
  });

  test('finite numeric contractAmount is the base (budget ignored)', async () => {
    db.store.set('projects/projC', { name: 'Real Contract', contractAmount: 100000, budget: 80000, assignedUserIds: [], clientIds: [] });
    expect((await decide('coNoContract', 'approved')).status).toBe(200);
    expect(db.store.get('projects/projC').contractAmount).toBe(105000);
  });

  // Dec 21, 2026: `0` is ImportCenter's blank-cell value and a negative
  // total is corrupt — neither is a base. Approving against 0 would
  // overwrite the contract with just the CO amount (the original bug).
  test.each([
    ['zero (blank import)', 0, /no contract amount recorded/],
    ['negative', -5000, /not a valid number/],
  ])('contractAmount %s blocks approval → 409, no writes', async (_label, contractAmount, pattern) => {
    db.store.set('projects/projC', { name: 'Bad Base', contractAmount, assignedUserIds: [], clientIds: [] });
    const before = snapshot();
    const out = await decide('coNoContract', 'approved');
    expect(out.status).toBe(409);
    expect(out.body.error).toMatch(pattern);
    expect(snapshot()).toBe(before);
  });

  // Dec 21, 2026: the create endpoint had no guard at all — the client
  // guard (qaPostLaunch) only covers the GC UI's direct addDoc path.
  describe('create endpoint enforces the same guard', () => {
    const create = (body: any) => call(app, 'POST /api/projects/:projectId/change-orders',
      makeReq('gc', { params: { projectId: 'projC' }, body }));

    test.each([
      ['missing', undefined, /no contract amount recorded/],
      ['zero (blank import)', 0, /no contract amount recorded/],
      ['string', '850000', /not a valid number/],
      ['negative', -5, /not a valid number/],
    ])('non-zero CO with %s contractAmount → 409, nothing created', async (_label, contractAmount, pattern) => {
      db.store.set('projects/projC', { name: 'No Base', contractAmount, budget: 80000, assignedUserIds: [], clientIds: [] });
      const before = snapshot();
      const out = await create({ title: 'New CO', amount: 5000 });
      expect(out.status).toBe(409);
      expect(out.body.error).toMatch(pattern);
      expect(snapshot()).toBe(before);
    });

    test('credit CO is non-zero too → 409 without a contract total', async () => {
      const out = await create({ title: 'Credit', amount: 5000, type: 'credit' });
      expect(out.status).toBe(409);
      expect(out.body.error).toMatch(/no contract amount recorded/);
    });

    test('$0 CO and recorded-total CO still create; invalid amount → 400', async () => {
      expect((await create({ title: 'Zero', amount: 0 })).status).toBe(201);
      expect((await create({ title: 'Bad', amount: 'lots' })).status).toBe(400);
      db.store.set('projects/projC', { name: 'Real', contractAmount: 100000, assignedUserIds: [], clientIds: [] });
      const ok = await create({ title: 'New CO', amount: 5000 });
      expect(ok.status).toBe(201);
      expect(ok.body).toMatchObject({ status: 'pending', origin: 'gc', amount: 5000 });
    });
  });
});

// Dec 22, 2026 (round 9): the base guard required a positive contract
// total but never checked the result — a credit CO >= the current total
// drove contractAmount to $0 (the "not recorded" sentinel) or below at
// approval. Result must stay > $0, checked in-transaction; exactly $0
// is rejected too.
describe('credit CO guard: approval cannot drive contract total to $0 or below', () => {
  const KEY = 'PATCH /api/projects/:projectId/change-orders/:coId/decision';
  const app = makeApp();
  beforeEach(() => { app.routes.clear(); registerChangeOrderRoutes(app, db as any); });
  const decide = (who: Caller, coId: string, decision: string) =>
    call(app, KEY, makeReq(who, { params: { projectId: 'projA', coId }, body: { decision } }));
  const contract = () => db.store.get('projects/projA').contractAmount;
  const seedCo = (id: string, over: any) => db.store.set(`changeOrders/${id}`, {
    projectId: 'projA', title: id, status: 'pending', origin: 'gc',
    contractAmountApplied: false, budgetApplied: false, ...over,
  });

  test('credit larger than the contract total → 409 at approval, no writes, CO stays pending (GC and client)', async () => {
    seedCo('coBigCredit', { amount: 150000, type: 'credit' });
    const before = snapshot();
    const out = await decide('gc', 'coBigCredit', 'approved');
    expect(out.status).toBe(409);
    expect(out.body.error).toMatch(/reduce the contract total to \$0 or less/);
    expect(snapshot()).toBe(before);
    expect(db.store.get('changeOrders/coBigCredit').status).toBe('pending');
    expect(contract()).toBe(100000);
    // The owning client hits the same wall — no role bypass.
    expect((await decide('clientA', 'coBigCredit', 'approved')).status).toBe(409);
    expect(snapshot()).toBe(before);
  });

  test('credit exactly equal to the contract total → 409 (exactly $0 is not a contract total)', async () => {
    seedCo('coEqualCredit', { amount: 100000, type: 'credit' });
    const before = snapshot();
    const out = await decide('gc', 'coEqualCredit', 'approved');
    expect(out.status).toBe(409);
    expect(out.body.error).toMatch(/reduce the contract total to \$0 or less/);
    expect(snapshot()).toBe(before);
    expect(db.store.get('changeOrders/coEqualCredit').status).toBe('pending');
    expect(contract()).toBe(100000);
  });

  test('float residue cannot sneak a zeroed contract past (cent-precision guard); $0.01 remainder passes', async () => {
    // Accumulated float: 0.1 + 0.2 = 0.30000000000000004; a $0.30 credit
    // leaves 5.5e-17 — a zeroed contract, not a positive total.
    db.store.set('projects/projA', { ...db.store.get('projects/projA'), contractAmount: 0.1 + 0.2 });
    seedCo('coResidueCredit', { amount: 0.3, type: 'credit' });
    const before = snapshot();
    expect((await decide('gc', 'coResidueCredit', 'approved')).status).toBe(409);
    expect(snapshot()).toBe(before);
    // A real one-cent remainder is a positive total and approves.
    db.store.set('projects/projA', { ...db.store.get('projects/projA'), contractAmount: 100 });
    seedCo('coPennyCredit', { amount: 99.99, type: 'credit' });
    expect((await decide('gc', 'coPennyCredit', 'approved')).status).toBe(200);
    expect(contract()).toBeCloseTo(0.01, 10);
  });

  test('negative addition amount is a signed credit → same 409', async () => {
    seedCo('coNegativeAddition', { amount: -100001, type: 'addition' });
    const before = snapshot();
    expect((await decide('gc', 'coNegativeAddition', 'approved')).status).toBe(409);
    expect(snapshot()).toBe(before);
    expect(contract()).toBe(100000);
  });

  test('credit smaller than the contract total approves normally and subtracts', async () => {
    seedCo('coSmallCredit', { amount: 30000, type: 'credit' });
    const out = await decide('gc', 'coSmallCredit', 'approved');
    expect(out.status).toBe(200);
    expect(contract()).toBe(70000);
    expect(db.store.get('changeOrders/coSmallCredit'))
      .toMatchObject({ status: 'approved', contractAmountApplied: true, contractDeltaApplied: -30000 });
  });

  test('additive CO is unaffected, however large', async () => {
    seedCo('coBigAddition', { amount: 500000, type: 'addition' });
    expect((await decide('gc', 'coBigAddition', 'approved')).status).toBe(200);
    expect(contract()).toBe(600000);
  });

  test('void after approving a credit still reverses exactly once', async () => {
    seedCo('coVoidCredit', { amount: 30000, type: 'credit' });
    expect((await decide('gc', 'coVoidCredit', 'approved')).status).toBe(200);
    expect(contract()).toBe(70000);
    expect((await decide('gc', 'coVoidCredit', 'voided')).status).toBe(200);
    expect(contract()).toBe(100000);
    expect(db.store.get('changeOrders/coVoidCredit'))
      .toMatchObject({ status: 'voided', contractAmountApplied: false });
    const replay = await decide('gc', 'coVoidCredit', 'voided');
    expect(replay.body.alreadyDecided).toBe(true);
    expect(contract()).toBe(100000);
  });

  test('voiding an additive CO after an intervening credit cannot overshoot to $0; void in safe order works', async () => {
    seedCo('coAdd7k', { amount: 7000, type: 'addition' });
    seedCo('coCredit100k', { amount: 100000, type: 'credit' });
    expect((await decide('gc', 'coAdd7k', 'approved')).status).toBe(200);
    expect(contract()).toBe(107000);
    expect((await decide('gc', 'coCredit100k', 'approved')).status).toBe(200);
    expect(contract()).toBe(7000);
    // Voiding the +7000 now would land the contract on exactly $0.
    const before = snapshot();
    const blocked = await decide('gc', 'coAdd7k', 'voided');
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatch(/Voiding this change order would reduce the contract total to \$0 or less/);
    expect(snapshot()).toBe(before);
    expect(db.store.get('changeOrders/coAdd7k').status).toBe('approved');
    // Safe order: void the credit first, then the addition reverses cleanly.
    expect((await decide('gc', 'coCredit100k', 'voided')).status).toBe(200);
    expect(contract()).toBe(107000);
    expect((await decide('gc', 'coAdd7k', 'voided')).status).toBe(200);
    expect(contract()).toBe(100000);
  });

  test('idempotent replay of an already-approved credit never newly fails', async () => {
    seedCo('coReplayCredit', { amount: 90000, type: 'credit' });
    expect((await decide('gc', 'coReplayCredit', 'approved')).status).toBe(200);
    expect(contract()).toBe(10000);
    // Even if later activity shrank the total below the credit size,
    // replaying the same approval is a no-op, not a new failure.
    db.store.set('projects/projA', { ...db.store.get('projects/projA'), contractAmount: 5000 });
    const replay = await decide('gc', 'coReplayCredit', 'approved');
    expect(replay.status).toBe(200);
    expect(replay.body.alreadyDecided).toBe(true);
    expect(contract()).toBe(5000);
  });

  test('declining or voiding a pending oversized credit still works (no contract effect)', async () => {
    seedCo('coDeclineCredit', { amount: 150000, type: 'credit' });
    seedCo('coVoidPendingCredit', { amount: 150000, type: 'credit' });
    expect((await decide('gc', 'coDeclineCredit', 'declined')).status).toBe(200);
    expect((await decide('gc', 'coVoidPendingCredit', 'voided')).status).toBe(200);
    expect(contract()).toBe(100000);
  });

  describe('create endpoint rejects an oversized credit early', () => {
    const create = (body: any) => call(app, 'POST /api/projects/:projectId/change-orders',
      makeReq('gc', { params: { projectId: 'projA' }, body }));

    test('credit >= contract total → 409, nothing created; smaller credit creates', async () => {
      const before = snapshot();
      const big = await create({ title: 'Big credit', amount: 150000, type: 'credit' });
      expect(big.status).toBe(409);
      expect(big.body.error).toMatch(/reduce the contract total to \$0 or less/);
      const equal = await create({ title: 'Equal credit', amount: 100000, type: 'credit' });
      expect(equal.status).toBe(409);
      expect(snapshot()).toBe(before);
      const ok = await create({ title: 'Small credit', amount: 30000, type: 'credit' });
      expect(ok.status).toBe(201);
      expect(ok.body).toMatchObject({ status: 'pending', origin: 'gc', amount: 30000, type: 'credit' });
    });
  });
});
