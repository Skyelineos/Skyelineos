/**
 * P0 isolation round 2 — route-level / helper regression tests
 * (commits c18d4e5, 3a21a5a). Seven identities on two projects:
 *
 *   admin, gc          — company-wide
 *   pmA / pmB          — projectManager assigned to projA / projB only
 *   clientA            — homeowner of projA (users.linkedContactId)
 *   designerA          — designer assigned to projA
 *   subA               — sub assigned to projA
 *
 * What is covered, and how:
 *  - The middleware (requireProjectAccess, requirePoProjectAccess, the
 *    rbac role gates, requireAuthorizedStoragePath) and the projectScope
 *    helpers run for REAL against an in-memory fake Firestore (where /
 *    array-contains / in filters, getAll) — no emulator, no network.
 *  - POST /api/expenses/capture is driven through the REAL registered
 *    route (registerExpenseRoutes on a fake app) — its whole middleware
 *    chain runs, only the final handler (Claude OCR) is skipped.
 *  - The other fixed routes are inline in functions/src/index.ts, which
 *    cannot be imported in a unit test (it boots firebase-functions,
 *    secrets, SendGrid/Twilio/Anthropic …). For those, the test (a) runs
 *    the exact middleware + helper composition the route uses, and (b)
 *    pins the WIRING in index.ts by source inspection (the route still
 *    mounts the gate / still calls the scoping helper). A regression in
 *    either the helper semantics or the wiring fails a test.
 *  - PM_PROJECT_UPDATE_FIELDS ⇄ firestore.rules projects PM update
 *    hasOnly([...]) parity (projectScope.ts names this file as the pin).
 *
 * RUN: npm run test:bids-security (functions jest config).
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  accessibleProjectIds,
  projectsByIds,
  docsForProjects,
  checkStaffProjectWrite,
  filterTasksForRole,
  filterPurchaseOrdersForRole,
  isPoSigner,
  isGcOrAdmin,
  splitProjectUpdate,
  changedRejectedProjectFields,
  checkStoragePath,
  requireAuthorizedStoragePath,
  PM_PROJECT_UPDATE_FIELDS,
} from '../middleware/projectScope';
import {
  requireProjectAccess,
  requirePoProjectAccess,
} from '../middleware/requireProjectAccess';
import { requireStaff, requireGcOnly, requireProjectFinance } from '../middleware/rbac';
import { registerExpenseRoutes } from '../expenses/expenseRoutes';

// --- firebase-admin mock: firestore() returns the current fake db ---------
jest.mock('firebase-admin', () => {
  const firestoreFn: any = () => (globalThis as any).__fakeDb;
  firestoreFn.FieldValue = { serverTimestamp: () => 'SERVER_TIMESTAMP' };
  firestoreFn.FieldPath = { documentId: () => '__name__' };
  firestoreFn.Timestamp = { now: () => 'NOW', fromDate: (d: Date) => d };
  return { firestore: firestoreFn, auth: () => ({}) };
});
// expenseRoutes' heavy deps — never reached (only the middleware chain runs).
jest.mock('@anthropic-ai/sdk', () => jest.fn());
jest.mock('../expenses/drawRoutes', () => ({ assignExpenseToDrawPeriod: jest.fn() }));
jest.mock('../qbo/expenseSync', () => ({ pushExpenseToQbo: jest.fn() }));

// --- Identities -----------------------------------------------------------
const UID = {
  admin: 'u-admin',
  gc: 'u-gc',
  pmA: 'u-pm-a',
  pmB: 'u-pm-b',
  clientA: 'u-client-a',
  designerA: 'u-designer-a',
  subA: 'u-sub-a',
} as const;
type Who = keyof typeof UID;
const SEVEN: Who[] = ['admin', 'gc', 'pmA', 'pmB', 'clientA', 'designerA', 'subA'];
const ROLE: Record<Who, string> = {
  admin: 'admin',
  gc: 'gc',
  pmA: 'projectManager',
  pmB: 'project_manager', // alias — normalizeRole must resolve it
  clientA: 'client',
  designerA: 'designer',
  subA: 'sub',
};
const SUB_B = 'u-sub-b'; // vendor on projB / a second vendor on projA (not a caller)

// --- In-memory fake Firestore (with real filter semantics) ---------------
function makeFakeDb(seed: Record<string, any>) {
  const store = new Map<string, any>(Object.entries(seed));
  const unfilteredGets: string[] = [];
  const docRef = (path: string): any => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return { id: path.split('/').pop() as string, exists: data !== undefined, data: () => data };
    },
    update: async (d: any) => { store.set(path, { ...(store.get(path) || {}), ...d }); },
    set: async (d: any) => { store.set(path, { ...(store.get(path) || {}), ...d }); },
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
        if (filters.length === 0) unfilteredGets.push(path);
        const docs: any[] = [];
        for (const [key, data] of store.entries()) {
          if (!key.startsWith(`${path}/`) || key.slice(path.length + 1).includes('/')) continue;
          if (!filters.every((f) => matches(data, f))) continue;
          docs.push({ id: key.split('/').pop() as string, data: () => data });
        }
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
    return q;
  };
  const collectionRef = (path: string): any => ({
    ...queryRef(path, []),
    doc: (id: string) => docRef(`${path}/${id}`),
  });
  return {
    store,
    unfilteredGets,
    collection: (name: string) => collectionRef(name),
    doc: (path: string) => docRef(path),
    getAll: async (...refs: any[]) => Promise.all(refs.map((r) => r.get())),
  };
}

function seed() {
  const s: Record<string, any> = {};
  for (const who of SEVEN) {
    s[`users/${UID[who]}`] = { role: ROLE[who] };
  }
  s[`users/${UID.clientA}`].linkedContactId = 'contact-client-a';
  s['contacts/contact-client-a'] = { name: 'Homeowner A', linkedUserId: UID.clientA };
  s['projects/projA'] = {
    name: 'Alpha Residence', clientName: 'Homeowner A', status: 'completed', estimatedBudget: 100000,
    assignedUserIds: [UID.pmA, UID.designerA, UID.subA],
    assignedDesignerId: UID.designerA,
    clientIds: ['contact-client-a'],
    salesClientId: 'clientDocA',
    createdBy: UID.gc,
  };
  s['projects/projB'] = {
    name: 'Beta Residence', clientName: 'Homeowner B', status: 'completed', estimatedBudget: 50000, actualCost: 60000,
    assignedUserIds: [UID.pmB, SUB_B],
    clientIds: ['contact-client-b'],
  };
  s['tasks/tA-client'] = { projectId: 'projA', title: 'Alpha client task', status: 'todo', visibleToClient: true };
  s['tasks/tA-sub'] = { projectId: 'projA', title: 'Alpha sub task', status: 'todo', assignedSubId: UID.subA, isActive: true };
  s['tasks/tA-internal'] = { projectId: 'projA', title: 'Alpha internal', status: 'completed', isActive: true };
  s['tasks/tB'] = { projectId: 'projB', title: 'Beta task', status: 'todo', isActive: true, visibleToClient: true };
  s['documents/docA'] = { projectId: 'projA', name: 'Alpha plans' };
  s['documents/docB'] = { projectId: 'projB', name: 'Beta plans' };
  s['documents/docOrphan'] = { name: 'Company handbook' };
  s['purchaseOrders/poA-subA'] = { projectId: 'projA', subId: UID.subA, status: 'sent' };
  s['purchaseOrders/poA-subB'] = { projectId: 'projA', vendorId: SUB_B, status: 'sent' };
  s['purchaseOrders/poB'] = { projectId: 'projB', subUserId: SUB_B, status: 'sent' };
  s['purchaseOrders/poNoProject'] = { subId: UID.subA, status: 'sent' };
  return s;
}

let db: ReturnType<typeof makeFakeDb>;
beforeEach(() => {
  db = makeFakeDb(seed());
  (globalThis as any).__fakeDb = db;
});

// --- Express-style middleware chain runner --------------------------------
type Outcome = { passed: boolean; status: number; body: any; req: any };

function makeReq(who: Who, opts: { params?: any; body?: any; query?: any } = {}): any {
  return {
    user: { uid: UID[who] },
    userProfile: { role: ROLE[who] },
    params: { ...(opts.params || {}) },
    body: { ...(opts.body || {}) },
    query: { ...(opts.query || {}) },
    headers: {},
  };
}

async function runChain(chain: Array<(req: any, res: any, next: any) => any>, req: any): Promise<Outcome> {
  let status = 200;
  let body: any;
  for (const mw of chain) {
    let nextCalled = false;
    const res: any = {
      status(code: number) { status = code; return res; },
      json(b: any) { body = b; return res; },
    };
    await mw(req, res, () => { nextCalled = true; });
    if (!nextCalled) return { passed: false, status, body, req };
  }
  return { passed: true, status: 200, body, req };
}

const INDEX_SRC = readFileSync(resolve(__dirname, '../index.ts'), 'utf8');
/** Source of one inline route registration in index.ts (up to the next top-level app.* call). */
function routeBlock(signature: string): string {
  const start = INDEX_SRC.indexOf(signature);
  if (start < 0) throw new Error(`route not found in index.ts: ${signature}`);
  const rest = INDEX_SRC.slice(start + signature.length);
  const end = rest.search(/\napp\.(get|post|put|patch|delete|use)\(/);
  return signature + (end < 0 ? rest : rest.slice(0, end));
}

// ═══════════════════════════════════════════════════════════════════════════
// accessibleProjectIds — the scope every global route and the dashboard use
// ═══════════════════════════════════════════════════════════════════════════
describe('accessibleProjectIds — seven identities', () => {
  const expected: Record<Who, 'all' | string[]> = {
    admin: 'all',
    gc: 'all',
    pmA: ['projA'],
    pmB: ['projB'],
    clientA: ['projA'],
    designerA: ['projA'],
    subA: ['projA'],
  };
  test.each(SEVEN)('%s', async (who) => {
    expect(await accessibleProjectIds(db as any, UID[who], ROLE[who])).toEqual(expected[who]);
  });
  test('non-GC callers never scan the whole projects collection', async () => {
    for (const who of SEVEN.filter((w) => w !== 'admin' && w !== 'gc')) {
      await accessibleProjectIds(db as any, UID[who], ROLE[who]);
    }
    expect(db.unfilteredGets).toEqual([]);
  });
  test('pending_gc / unknown roles / missing uid get nothing', async () => {
    expect(await accessibleProjectIds(db as any, 'u-pending', 'pending_gc')).toEqual([]);
    expect(await accessibleProjectIds(db as any, 'u-x', 'superuser')).toEqual([]);
    expect(await accessibleProjectIds(db as any, '', 'projectManager')).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// P0-4: global routes — /api/projects, /api/tasks(/all-active), /api/documents, /api/search
// ═══════════════════════════════════════════════════════════════════════════
describe('P0-4 global routes are scoped (projects / tasks / documents / search)', () => {
  // Same composition index.ts uses in each handler, after requireStaff.
  async function globalRows(who: Who, kind: 'projects' | 'tasks' | 'tasksActive' | 'documents') {
    const gate = await runChain([requireStaff], makeReq(who));
    if (!gate.passed) return gate.status;
    const scope = await accessibleProjectIds(db as any, UID[who], ROLE[who]);
    let rows: any[];
    if (kind === 'projects') {
      rows = scope === 'all'
        ? (await db.collection('projects').get()).docs.map((d: any) => ({ id: d.id }))
        : await projectsByIds(db as any, scope);
    } else if (kind === 'tasksActive') {
      rows = scope === 'all'
        ? (await db.collection('tasks').where('isActive', '==', true).get()).docs.map((d: any) => ({ id: d.id }))
        : await docsForProjects(db as any, 'tasks', scope, (q) => q.where('isActive', '==', true));
    } else {
      const coll = kind;
      rows = scope === 'all'
        ? (await db.collection(coll).get()).docs.map((d: any) => ({ id: d.id }))
        : await docsForProjects(db as any, coll, scope);
    }
    return rows.map((r) => r.id).sort();
  }

  test('client / designer / sub are refused by requireStaff (403) on every global route', async () => {
    for (const who of ['clientA', 'designerA', 'subA'] as Who[]) {
      for (const kind of ['projects', 'tasks', 'tasksActive', 'documents'] as const) {
        expect(await globalRows(who, kind)).toBe(403);
      }
    }
  });
  test('admin / gc see every project, task, and document (incl. project-less docs)', async () => {
    for (const who of ['admin', 'gc'] as Who[]) {
      expect(await globalRows(who, 'projects')).toEqual(['projA', 'projB']);
      expect(await globalRows(who, 'tasks')).toEqual(['tA-client', 'tA-internal', 'tA-sub', 'tB']);
      expect(await globalRows(who, 'tasksActive')).toEqual(['tA-internal', 'tA-sub', 'tB']);
      expect(await globalRows(who, 'documents')).toEqual(['docA', 'docB', 'docOrphan']);
    }
  });
  test('PM-A sees only Project A rows (regression: was company-wide)', async () => {
    expect(await globalRows('pmA', 'projects')).toEqual(['projA']);
    expect(await globalRows('pmA', 'tasks')).toEqual(['tA-client', 'tA-internal', 'tA-sub']);
    expect(await globalRows('pmA', 'tasksActive')).toEqual(['tA-internal', 'tA-sub']);
    expect(await globalRows('pmA', 'documents')).toEqual(['docA']);
  });
  test('PM-B sees only Project B rows — never Project A, never project-less docs', async () => {
    expect(await globalRows('pmB', 'projects')).toEqual(['projB']);
    expect(await globalRows('pmB', 'tasks')).toEqual(['tB']);
    expect(await globalRows('pmB', 'tasksActive')).toEqual(['tB']);
    expect(await globalRows('pmB', 'documents')).toEqual(['docB']);
  });
  test('search: a PM-B query for "alpha" finds no Project A project or task', async () => {
    const scope = await accessibleProjectIds(db as any, UID.pmB, ROLE.pmB);
    const projects = await projectsByIds(db as any, scope as string[]);
    const tasks = await docsForProjects(db as any, 'tasks', scope as string[]);
    const hits = [
      ...projects.filter((p: any) => p.name?.toLowerCase().includes('alpha') || p.clientName?.toLowerCase().includes('alpha')),
      ...tasks.filter((t: any) => t.title?.toLowerCase().includes('alpha')),
    ];
    expect(hits).toEqual([]);
  });
  test('wiring: each global handler is gated by requireStaff and scoped via accessibleProjectIds', () => {
    for (const sig of [
      "app.get('/api/projects', requireStaff,",
      "app.get('/api/tasks', requireStaff,",
      "app.get('/api/tasks/all-active', requireStaff,",
      "app.get('/api/documents', authMiddleware,", // wave5 designer scope, role allowlist inside
      "app.get('/api/search', requireStaff,",
    ]) {
      const block = routeBlock(sig);
      expect(block).toContain('accessibleProjectIds(db, req.user.uid, req.userProfile?.role)');
      expect(block).toMatch(/scope === 'all'/);
    }
    // search must scope BOTH projects and tasks
    const search = routeBlock("app.get('/api/search', requireStaff,");
    expect(search).toContain('projectsByIds(db, scope)');
    expect(search).toContain("docsForProjects(db, 'tasks', scope)");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// P0-4: dashboard — scoped stats, revenue null for non-GC
// ═══════════════════════════════════════════════════════════════════════════
describe('P0-4 GET /api/dashboard — revenue gate + scoping', () => {
  // Mirrors the index.ts handler body step for step (helpers are real).
  async function dashboardFor(who: Who) {
    const uid = UID[who];
    const role = ROLE[who];
    const scope = await accessibleProjectIds(db as any, uid, role);
    const isGc = scope === 'all';
    const projects: any[] = isGc
      ? (await db.collection('projects').get()).docs.map((d: any) => ({ id: d.id, ...d.data() }))
      : await projectsByIds(db as any, scope as string[]);
    const completed = projects.filter((p) => p.status === 'completed');
    const totalRevenue = isGc
      ? completed.reduce((s, p) => s + (p.actualCost || p.estimatedBudget || 0), 0)
      : null;
    const rawTasks: any[] = isGc
      ? (await db.collection('tasks').get()).docs.map((d: any) => ({ id: d.id, ...d.data() }))
      : await docsForProjects(db as any, 'tasks', scope as string[]);
    const tasks = filterTasksForRole(role, uid, rawTasks);
    return {
      totalRevenue,
      projectIds: projects.map((p) => p.id).sort(),
      taskIds: tasks.map((t) => t.id).sort(),
    };
  }

  test('admin / gc get company revenue across all projects', async () => {
    for (const who of ['admin', 'gc'] as Who[]) {
      const d = await dashboardFor(who);
      expect(d.totalRevenue).toBe(100000 + 60000);
      expect(d.projectIds).toEqual(['projA', 'projB']);
    }
  });
  test.each(['pmA', 'pmB', 'clientA', 'designerA', 'subA'] as Who[])(
    '%s gets totalRevenue === null (D-001)',
    async (who) => {
      expect((await dashboardFor(who)).totalRevenue).toBeNull();
    },
  );
  test('non-GC project + task stats are scoped and row-filtered', async () => {
    expect(await dashboardFor('pmA')).toEqual({
      totalRevenue: null, projectIds: ['projA'], taskIds: ['tA-client', 'tA-internal', 'tA-sub'],
    });
    expect(await dashboardFor('pmB')).toEqual({ totalRevenue: null, projectIds: ['projB'], taskIds: ['tB'] });
    expect(await dashboardFor('clientA')).toEqual({ totalRevenue: null, projectIds: ['projA'], taskIds: ['tA-client'] });
    expect(await dashboardFor('designerA')).toEqual({
      totalRevenue: null, projectIds: ['projA'], taskIds: ['tA-client', 'tA-internal', 'tA-sub'],
    });
    expect(await dashboardFor('subA')).toEqual({ totalRevenue: null, projectIds: ['projA'], taskIds: ['tA-sub'] });
  });
  test('wiring: the handler derives isGc from scope and nulls revenue otherwise', () => {
    const block = routeBlock("app.get('/api/dashboard',");
    expect(block).toContain('accessibleProjectIds(db, uid, role)');
    expect(block).toContain("const isGc = scope === 'all'");
    expect(block).toMatch(/const totalRevenue = isGc\s*\?[\s\S]*?:\s*null;/);
    expect(block).toContain('filterTasksForRole(role, uid, rawTasks)');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// P0-1: PATCH /api/projects/:id — PM field allowlist (regression)
// ═══════════════════════════════════════════════════════════════════════════
describe('P0-1 PATCH /api/projects/:id — PM allowlist', () => {
  // requireStaff → requireProjectAccess → split + changedRejected (as in index.ts).
  async function patch(who: Who, projectId: string, body: Record<string, unknown>) {
    const out = await runChain([requireStaff, requireProjectAccess], makeReq(who, { params: { id: projectId }, body }));
    if (!out.passed) return { status: out.status, allowed: null as any };
    const { allowed, rejected } = splitProjectUpdate(out.req.projectRole, body);
    const denied = changedRejectedProjectFields(rejected, body, out.req.project?.data || {});
    if (denied.length) return { status: 403, denied, allowed: null as any };
    return { status: 200, allowed };
  }

  const ESCALATIONS: Record<string, unknown> = {
    // membership
    assignedUserIds: [UID.pmA, UID.designerA, UID.subA, UID.pmB],
    team: [UID.pmB],
    assignedProjectManager: UID.pmB,
    projectManagerId: UID.pmB,
    assignedDesignerId: 'u-other-designer',
    // client linkage
    clientIds: ['contact-attacker'],
    clientId: 'contact-attacker',
    clientUid: 'u-attacker',
    salesClientId: 'clientDocB',
    // designer of record
    designerChoice: 'other',
    designerContactId: 'c-designer-x',
    // financials
    estimatedBudget: 1,
    actualCost: 1,
    budget: 1,
    contractAmount: 1,
    contractValue: 1,
    allowances: [],
    milestones: [],
  };

  test.each(Object.keys(ESCALATIONS))('PM-A changing %s on an assigned project → 403', async (field) => {
    const r: any = await patch('pmA', 'projA', { name: 'ok', [field]: ESCALATIONS[field] });
    expect(r.status).toBe(403);
    expect(r.denied).toEqual([field]);
  });
  test('PM-A may change operational fields', async () => {
    const r = await patch('pmA', 'projA', { name: 'Alpha v2', status: 'active', progress: 40, currentPhase: 'framing' });
    expect(r.status).toBe(200);
    expect(r.allowed).toEqual({ name: 'Alpha v2', status: 'active', progress: 40, currentPhase: 'framing' });
  });
  test('PM-A echoing an UNCHANGED GC-only field is tolerated but never written', async () => {
    const proj = db.store.get('projects/projA');
    const r = await patch('pmA', 'projA', {
      name: 'Alpha v3', assignedUserIds: proj.assignedUserIds, clientIds: proj.clientIds, estimatedBudget: 100000,
    });
    expect(r.status).toBe(200);
    expect(r.allowed).toEqual({ name: 'Alpha v3' });
  });
  test('ownership keys (id/createdAt/createdBy) are dropped for everyone, never written', async () => {
    for (const who of ['pmA', 'gc'] as Who[]) {
      const r = await patch(who, 'projA', { name: 'n', createdBy: 'u-attacker', createdAt: 0, id: 'projB' });
      expect(r.status).toBe(200);
      expect(r.allowed).toEqual({ name: 'n' });
    }
  });
  test('PM-B cannot patch Project A at all (requireProjectAccess 403)', async () => {
    expect((await patch('pmB', 'projA', { name: 'hijack' })).status).toBe(403);
  });
  test('admin / gc may change membership, client, designer, financials', async () => {
    for (const who of ['admin', 'gc'] as Who[]) {
      const r = await patch(who, 'projA', { ...ESCALATIONS });
      expect(r.status).toBe(200);
      expect(Object.keys(r.allowed).sort()).toEqual(Object.keys(ESCALATIONS).sort());
    }
  });
  test('client / designer / sub are refused by requireStaff (403)', async () => {
    for (const who of ['clientA', 'designerA', 'subA'] as Who[]) {
      expect((await patch(who, 'projA', { name: 'x' })).status).toBe(403);
    }
  });
  test('splitProjectUpdate allows nothing for non-staff roles (defense in depth)', () => {
    for (const role of ['client', 'designer', 'sub', 'pending_gc', '']) {
      expect(splitProjectUpdate(role, { name: 'x', status: 'y' }).allowed).toEqual({});
    }
  });
  test('wiring: the route never spreads the raw body', () => {
    const block = routeBlock("app.patch('/api/projects/:id', requireStaff, requireProjectAccess,");
    expect(block).toContain('splitProjectUpdate(req.projectRole, body)');
    expect(block).toContain('changedRejectedProjectFields(rejected, body, req.project?.data || {})');
    expect(block).toContain('...allowed');
    expect(block).not.toMatch(/\.\.\.(updateData|req\.body|body)\b/);
  });
  test('parity: PM_PROJECT_UPDATE_FIELDS === firestore.rules projects PM hasOnly([...])', () => {
    const rules = readFileSync(resolve(__dirname, '../../../firestore.rules'), 'utf8');
    const m = rules.match(
      /allow update: if pmInList\(resource\.data\)\s*&& request\.resource\.data\.diff\(resource\.data\)\.affectedKeys\(\)\.hasOnly\(\[([\s\S]*?)\]\)/,
    );
    expect(m).not.toBeNull();
    // (no String.prototype.matchAll — functions tsconfig targets ES2018 libs)
    const ruleFields = ((m as RegExpMatchArray)[1].match(/'[^']+'/g) || []).map((x) => x.slice(1, -1)).sort();
    expect(ruleFields).toEqual([...PM_PROJECT_UPDATE_FIELDS].sort());
    for (const f of Object.keys(ESCALATIONS)) expect(ruleFields).not.toContain(f);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// P0-3: POST /api/purchase-orders/:poId/sign — IDOR + intended signer
// ═══════════════════════════════════════════════════════════════════════════
describe('P0-3 PO sign — requirePoProjectAccess + intended signer', () => {
  // requirePoProjectAccess → isPoSigner || admin/gc on behalf (as in index.ts).
  async function sign(who: Who, poId: string, hint?: { body?: any; query?: any }) {
    const out = await runChain(
      [requirePoProjectAccess],
      makeReq(who, { params: { poId }, body: hint?.body, query: hint?.query }),
    );
    if (!out.passed) return { status: out.status, stage: 'middleware' };
    const po = out.req.po?.data || {};
    const isSigner = isPoSigner(po, UID[who]);
    const onBehalf = !isSigner && isGcOrAdmin(out.req.projectRole);
    if (!isSigner && !onBehalf) return { status: 403, stage: 'signer' };
    return { status: 200, onBehalf, projectId: out.req.projectId };
  }

  test('intended signer (sub named on the PO) may sign', async () => {
    expect(await sign('subA', 'poA-subA')).toEqual({ status: 200, onBehalf: false, projectId: 'projA' });
  });
  test('admin / gc may sign on the vendor\'s behalf (stamped onBehalf)', async () => {
    for (const who of ['admin', 'gc'] as Who[]) {
      expect(await sign(who, 'poA-subA')).toEqual({ status: 200, onBehalf: true, projectId: 'projA' });
    }
  });
  test('PM-A / client-A / designer-A are project members but not PO parties → 403', async () => {
    for (const who of ['pmA', 'clientA', 'designerA'] as Who[]) {
      expect(await sign(who, 'poA-subA')).toEqual({ status: 403, stage: 'signer' });
    }
  });
  test('Sub-A cannot sign another vendor\'s PO on their own project', async () => {
    expect(await sign('subA', 'poA-subB')).toEqual({ status: 403, stage: 'signer' });
  });
  test('PM-B cannot reach a Project A PO', async () => {
    expect(await sign('pmB', 'poA-subA')).toEqual({ status: 403, stage: 'middleware' });
  });
  test('REGRESSION: a cross-project PO is denied even with a body/query projectId the caller CAN access', async () => {
    for (const who of ['subA', 'pmA', 'clientA', 'designerA'] as Who[]) {
      expect((await sign(who, 'poB', { body: { projectId: 'projA' } })).status).toBe(403);
      expect((await sign(who, 'poB', { query: { projectId: 'projA' } })).status).toBe(403);
      expect((await sign(who, 'poB')).status).toBe(403);
    }
  });
  test('the project is derived from the PO, never from the hint', async () => {
    // GC hint pointing elsewhere is a 403, not a silent re-target.
    expect((await sign('gc', 'poB', { body: { projectId: 'projA' } })).status).toBe(403);
    const ok = await sign('gc', 'poB');
    expect(ok).toEqual({ status: 200, onBehalf: true, projectId: 'projB' });
  });
  test('PO without a projectId fails closed; unknown PO is 404', async () => {
    expect(await sign('subA', 'poNoProject')).toEqual({ status: 403, stage: 'middleware' });
    expect(await sign('admin', 'poNoProject')).toEqual({ status: 403, stage: 'middleware' });
    expect(await sign('subA', 'po-missing')).toEqual({ status: 404, stage: 'middleware' });
  });
  test('wiring: the sign route uses requirePoProjectAccess and the signer check', () => {
    const block = routeBlock("app.post('/api/purchase-orders/:poId/sign', requirePoProjectAccess,");
    expect(block).toContain('isPoSigner(po, uid)');
    expect(block).toContain('isGcOrAdmin(req.projectRole)');
    expect(block).toContain("doc(req.po.id)");
    expect(block).not.toContain('req.params.poId).update');
  });
  test('PO list rows: staff all, sub only own, client/designer null (403)', () => {
    const rows = [{ id: '1', subId: UID.subA }, { id: '2', vendorId: SUB_B }];
    const expected: Record<Who, string[] | null> = {
      admin: ['1', '2'], gc: ['1', '2'], pmA: ['1', '2'], pmB: ['1', '2'],
      clientA: null, designerA: null, subA: ['1'],
    };
    for (const who of SEVEN) {
      const out = filterPurchaseOrdersForRole(ROLE[who], UID[who], rows);
      expect(out === null ? null : out.map((r) => r.id)).toEqual(expected[who]);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// P0-4: estimates are GC-only
// ═══════════════════════════════════════════════════════════════════════════
describe('P0-4 estimates — admin/gc only', () => {
  test.each(SEVEN)('requireGcOnly: %s', async (who) => {
    const out = await runChain([requireGcOnly], makeReq(who));
    expect(out.passed ? 200 : out.status).toBe(who === 'admin' || who === 'gc' ? 200 : 403);
  });
  test('wiring: list / create / update / delete estimates mount requireGcOnly', () => {
    for (const sig of [
      "app.get('/api/estimates', requireGcOnly,",
      "app.post('/api/estimates', requireGcOnly,",
      "app.put('/api/estimates/:id', requireGcOnly,",
      "app.delete('/api/estimates/:id', requireGcOnly,",
    ]) {
      expect(INDEX_SRC).toContain(sig);
    }
    expect(INDEX_SRC).not.toMatch(/app\.(get|post|put|delete)\('\/api\/estimates(\/:id)?', requireStaff/);
  });
  test('approved estimates: admin/gc + owning client; PM/designer/sub 403', async () => {
    // Same predicate as canReadApprovedEstimates() in index.ts, after requireProjectAccess.
    expect(INDEX_SRC).toContain("return isGcOrAdmin(req.projectRole) || req.projectRole === 'client';");
    const expected: Record<Who, number> = {
      admin: 200, gc: 200, pmA: 403, pmB: 403, clientA: 200, designerA: 403, subA: 403,
    };
    for (const who of SEVEN) {
      const out = await runChain([requireProjectAccess], makeReq(who, { params: { id: 'projA' } }));
      const status = !out.passed
        ? out.status
        : (isGcOrAdmin(out.req.projectRole) || out.req.projectRole === 'client') ? 200 : 403;
      expect([who, status]).toEqual([who, expected[who]]);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// P0-4: POST /api/tasks — PM writes only on an assigned project
// ═══════════════════════════════════════════════════════════════════════════
describe('P0-4 checkStaffProjectWrite (POST /api/tasks)', () => {
  test('seven identities writing a Project A task', async () => {
    const expected: Record<Who, number> = {
      admin: 200, gc: 200, pmA: 200, pmB: 403, clientA: 403, designerA: 403, subA: 403,
    };
    for (const who of SEVEN) {
      const d: any = await checkStaffProjectWrite(db as any, UID[who], ROLE[who], 'projA');
      expect([who, d.ok ? 200 : d.status]).toEqual([who, expected[who]]);
    }
  });
  test('PM must name a project; GC need not', async () => {
    expect(await checkStaffProjectWrite(db as any, UID.pmA, ROLE.pmA, '')).toMatchObject({ ok: false, status: 400 });
    expect(await checkStaffProjectWrite(db as any, UID.gc, ROLE.gc, '')).toMatchObject({ ok: true });
    expect(await checkStaffProjectWrite(db as any, UID.pmA, ROLE.pmA, 'nope')).toMatchObject({ ok: false, status: 404 });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// P0-5: storagePath guard
// ═══════════════════════════════════════════════════════════════════════════
describe('P0-5 storagePath guard', () => {
  const check = async (who: Who, path: unknown, policy: 'bill' | 'contentMedia') => {
    const d: any = await checkStoragePath(db as any, UID[who], ROLE[who], path, policy);
    return d.ok ? 200 : d.status;
  };

  test('malformed / arbitrary paths are rejected (400) for everyone', async () => {
    for (const bad of [
      'bills/../projects/projB/plans/x.pdf', '/bills/2026-12/x.pdf', 'gs://bucket/bills/x.pdf',
      'https://evil.test/x', 'bills\\2026-12\\x.pdf', 'bills//x.pdf', './bills/x.pdf', '', 42, null,
    ]) {
      expect(await check('admin', bad, 'bill')).toBe(400);
      expect(await check('pmA', bad, 'contentMedia')).toBe(400);
    }
  });
  test('analyze-bill: admin/gc under bills/ only; everyone else 403', async () => {
    for (const who of SEVEN) {
      expect([who, await check(who, 'bills/2026-12/b.pdf', 'bill')])
        .toEqual([who, who === 'admin' || who === 'gc' ? 200 : 403]);
    }
    expect(await check('gc', 'projects/projA/plans/plan-a.pdf', 'bill')).toBe(403);
    expect(await check('gc', 'projects/projA/compliance/c/coi.pdf', 'bill')).toBe(403);
    expect(await check('gc', 'bills', 'bill')).toBe(403);
  });
  test('analyze-media: content/** is admin/gc only', async () => {
    for (const who of SEVEN) {
      expect([who, await check(who, 'content/reel-1.mp4', 'contentMedia')])
        .toEqual([who, who === 'admin' || who === 'gc' ? 200 : 403]);
    }
  });
  test('analyze-media: project media — staff on their own project only', async () => {
    const expected: Record<Who, number> = {
      admin: 200, gc: 200, pmA: 200, pmB: 403, clientA: 403, designerA: 403, subA: 403,
    };
    for (const who of SEVEN) {
      expect([who, await check(who, 'projects/projA/photos/p1.jpg', 'contentMedia')]).toEqual([who, expected[who]]);
      expect([who, await check(who, 'site-logs/projA/logA/e1.jpg', 'contentMedia')]).toEqual([who, expected[who]]);
    }
    expect(await check('pmA', 'projects/projB/photos/p1.jpg', 'contentMedia')).toBe(403);
    expect(await check('pmA', 'site-logs/projB/logB/e1.jpg', 'contentMedia')).toBe(403);
    expect(await check('gc', 'projects/projZ/photos/p1.jpg', 'contentMedia')).toBe(404);
  });
  test('analyze-media: sensitive folders and foreign prefixes are refused even for GC', async () => {
    for (const folder of ['bid-packages', 'bid-submissions', 'bid-compare', 'estimate-imports',
      'estimates', 'lumberTakeoffs', 'compliance', 'sub-invoices']) {
      expect(await check('gc', `projects/projA/${folder}/x.pdf`, 'contentMedia')).toBe(403);
      expect(await check('pmA', `projects/projA/${folder}/x.pdf`, 'contentMedia')).toBe(403);
    }
    for (const p of ['bills/2026-12/b.pdf', `bids/projA/${UID.subA}/q.pdf`, `users/${UID.pmA}/x.pdf`, 'communications/t1/f.pdf']) {
      expect(await check('gc', p, 'contentMedia')).toBe(403);
      expect(await check('pmA', p, 'contentMedia')).toBe(403);
    }
  });
  test('requireAuthorizedStoragePath stashes only the normalized path; 400 when missing', async () => {
    const mw = requireAuthorizedStoragePath('bill');
    const ok = await runChain([mw], makeReq('gc', { body: { storagePath: '  bills/2026-12/b.pdf  ' } }));
    expect(ok.passed).toBe(true);
    expect(ok.req.authorizedStoragePath).toBe('bills/2026-12/b.pdf');
    const missing = await runChain([mw], makeReq('gc', { body: {} }));
    expect(missing).toMatchObject({ passed: false, status: 400 });
    const unauth = await runChain([mw], { body: { storagePath: 'bills/x/y.pdf' } });
    expect(unauth).toMatchObject({ passed: false, status: 401 });
  });
  test('wiring: analyze-bill / analyze-media read only req.authorizedStoragePath', () => {
    const bill = routeBlock("app.post('/api/analyze-bill', authMiddleware, requireAuthorizedStoragePath('bill'),");
    const media = routeBlock("app.post('/api/content/analyze-media', authMiddleware, requireAuthorizedStoragePath('contentMedia'),");
    for (const block of [bill, media]) {
      expect(block).toContain('const storagePath: string = req.authorizedStoragePath;');
      expect(block).not.toMatch(/\{[^}]*\bstoragePath\b[^}]*\}\s*=\s*req\.body/);
    }
  });

  // ── POST /api/expenses/capture — the REAL registered route chain ────────
  describe('POST /api/expenses/capture (registered route, middleware chain)', () => {
    function captureChain(): Array<(req: any, res: any, next: any) => any> {
      const routes: Array<{ method: string; path: string; handlers: any[] }> = [];
      const app: any = {};
      for (const m of ['get', 'post', 'put', 'patch', 'delete']) {
        app[m] = (path: string, ...handlers: any[]) => { routes.push({ method: m, path, handlers }); };
      }
      registerExpenseRoutes(app, db as any);
      const r = routes.find((x) => x.method === 'post' && x.path === '/api/expenses/capture');
      if (!r) throw new Error('capture route not registered');
      expect(r.handlers.length).toBe(4); // finance gate, project access, storage guard, handler
      return r.handlers.slice(0, -1);
    }
    const capture = (who: Who, body: any) => runChain(captureChain(), makeReq(who, { body }));

    test('seven identities, own-project receipt path', async () => {
      const expected: Record<Who, number> = {
        admin: 200, gc: 200, pmA: 200, pmB: 403, clientA: 403, designerA: 403, subA: 403,
      };
      for (const who of SEVEN) {
        const out = await capture(who, { projectId: 'projA', storagePath: 'expenses/projA/r1.jpg' });
        expect([who, out.passed ? 200 : out.status]).toEqual([who, expected[who]]);
        if (out.passed) expect(out.req.authorizedStoragePath).toBe('expenses/projA/r1.jpg');
      }
    });
    test('REGRESSION: PM-A on Project A cannot read another project\'s / arbitrary objects', async () => {
      for (const p of [
        'expenses/projB/r1.jpg',
        'projects/projB/plans/plan-b.pdf',
        'projects/projA/compliance/c1/coi.pdf',
        'projects/projA/bid-submissions/bid-1.pdf',
        'projects/projA/sub-invoices/i1.pdf',
        `bids/projA/${UID.subA}/quote.pdf`,
        'bills/2026-12/b.pdf',
        'content/x.jpg',
        'expenses/projA',
      ]) {
        const out = await capture('pmA', { projectId: 'projA', storagePath: p });
        expect([p, out.status]).toEqual([p, 403]);
      }
      for (const p of ['expenses/projA/../projB/r.jpg', '/expenses/projA/r.jpg', 'gs://b/expenses/projA/r.jpg']) {
        const out = await capture('pmA', { projectId: 'projA', storagePath: p });
        expect([p, out.status]).toEqual([p, 400]);
      }
    });
    test('GC is held to the request\'s project too', async () => {
      expect((await capture('gc', { projectId: 'projA', storagePath: 'expenses/projB/r1.jpg' })).status).toBe(403);
      expect((await capture('gc', { projectId: 'projA', storagePath: 'projects/projA/photos/r.jpg' })).passed).toBe(true);
    });
    test('storagePath is optional (inline base64 capture)', async () => {
      const out = await capture('pmA', { projectId: 'projA' });
      expect(out.passed).toBe(true);
      expect(out.req.authorizedStoragePath).toBeUndefined();
    });
    test('requireProjectFinance is the first gate (client/designer/sub never reach project lookup)', () => {
      const chain = captureChain();
      expect(chain[0]).toBe(requireProjectFinance);
      expect(chain[1]).toBe(requireProjectAccess);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Row filters used after requireProjectAccess (P0-2) — seven identities
// ═══════════════════════════════════════════════════════════════════════════
describe('P0-2 filterTasksForRole — seven identities', () => {
  test('rows each identity sees from Project A tasks', () => {
    const rows = [
      { id: 'client', visibleToClient: true },
      { id: 'sub', assignedSubId: UID.subA },
      { id: 'internal' },
    ];
    const all = ['client', 'internal', 'sub'];
    const expected: Record<Who, string[]> = {
      admin: all, gc: all, pmA: all, pmB: all, // PM-B never gets here: requireProjectAccess 403s first
      clientA: ['client'], designerA: all, subA: ['sub'],
    };
    for (const who of SEVEN) {
      expect([who, filterTasksForRole(ROLE[who], UID[who], rows).map((r) => r.id).sort()]).toEqual([who, expected[who]]);
    }
    expect(filterTasksForRole('pending_gc', 'u-x', rows)).toEqual([]);
  });
  test('requireProjectAccess on Project A — seven identities', async () => {
    const expected: Record<Who, number> = {
      admin: 200, gc: 200, pmA: 200, pmB: 403, clientA: 200, designerA: 200, subA: 200,
    };
    for (const who of SEVEN) {
      const out = await runChain([requireProjectAccess], makeReq(who, { params: { id: 'projA' } }));
      expect([who, out.passed ? 200 : out.status]).toEqual([who, expected[who]]);
    }
    for (const who of ['pmA', 'clientA', 'designerA', 'subA'] as Who[]) {
      const out = await runChain([requireProjectAccess], makeReq(who, { params: { id: 'projB' } }));
      expect([who, out.status]).toEqual([who, 403]);
    }
  });
});
