/**
 * P0 isolation round 3 — route-level regression tests for the five
 * blockers. Two projects (A/B) and eight identities:
 *
 *   admin, gc      — company-wide
 *   pmA / pmB      — projectManager assigned to projA / projB only
 *   clientA        — homeowner of projA (users.linkedContactId)
 *   designerA      — designer assigned to projA
 *   subA           — sub assigned to projA
 *   anon           — no req.user (unauthenticated)
 *
 * The extracted route modules are registered on a fake Express app and
 * driven through their REAL handler chains (auth stub → role gate →
 * handler) against an in-memory fake Firestore / fake Storage bucket /
 * fake fetch — no emulator, no network:
 *   - bids/analyzeBidsRoute.ts      (Blocker 3: bid-compare paths)
 *   - social/instagramRoutes.ts     (Blocker 4: Instagram publish)
 *   - contacts/contactRoutes.ts     (Blocker 5: /api/contacts, list-unclaimed-subs)
 * Inline index.ts routes (GET /api/projects[/:id], /api/dashboard,
 * /api/search, client-summary) cannot be imported (index.ts boots the
 * whole app), so — like p0Routes.test.ts — their helper composition runs
 * for real and their WIRING is pinned by source inspection.
 *
 * Firestore-rules side of Blocker 1/2 (PM direct project read, comms
 * collections, lots) lives in client/src/__tests__/isolationRules.test.tsx
 * ("P0 round 3").
 *
 * RUN: npm run test:bids-security (functions jest config).
 */
import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { accessibleProjectIds, projectsByIds } from '../middleware/projectScope';
import { requireProjectAccess } from '../middleware/requireProjectAccess';
import {
  PM_PROJECT_READ_FIELDS,
  pmProjectSummary,
  sanitizeProjectForRole,
} from '../projects/projectDto';
import { registerBidCompareRoutes, bidComparePathAllowed } from '../bids/analyzeBidsRoute';
import { registerInstagramRoutes, checkSocialMediaPath, SOCIAL_MEDIA_PREFIX } from '../social/instagramRoutes';
import { registerContactDirectoryRoutes } from '../contacts/contactRoutes';
import { searchContactsForCaller } from '../contacts/contactScope';

// --- firebase-admin mock: firestore() returns the current fake db; storage
// must never be reached by a denied request (and is injected otherwise).
jest.mock('firebase-admin', () => {
  const firestoreFn: any = () => (globalThis as any).__fakeDb;
  firestoreFn.FieldValue = { serverTimestamp: () => 'SERVER_TIMESTAMP' };
  firestoreFn.FieldPath = { documentId: () => '__name__' };
  return {
    firestore: firestoreFn,
    auth: () => ({}),
    storage: () => { throw new Error('admin.storage() must not be called in these tests'); },
  };
});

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
type Caller = Who | 'anon';
const SEVEN: Who[] = ['admin', 'gc', 'pmA', 'pmB', 'clientA', 'designerA', 'subA'];
const ALL: Caller[] = [...SEVEN, 'anon'];
const ROLE: Record<Who, string> = {
  admin: 'admin',
  gc: 'gc',
  pmA: 'projectManager',
  pmB: 'project_manager', // alias — normalizeRole must resolve it
  clientA: 'client',
  designerA: 'designer',
  subA: 'sub',
};
const EMAIL: Record<Who, string> = {
  admin: 'admin@test.local',
  gc: 'gc@test.local',
  pmA: 'pm-a@test.local',
  pmB: 'pm-b@test.local',
  clientA: 'client-a@test.local',
  designerA: 'designer-a@test.local',
  subA: 'new-sub@test.local',
};
const SUB_B = 'u-sub-b';

// --- In-memory fake Firestore --------------------------------------------
function makeFakeDb(seed: Record<string, any>) {
  const store = new Map<string, any>(Object.entries(seed));
  const docRef = (path: string): any => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return { id: path.split('/').pop() as string, exists: data !== undefined, data: () => data };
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
    collection: (name: string) => collectionRef(name),
    doc: (path: string) => docRef(path),
    getAll: async (...refs: any[]) => Promise.all(refs.map((r) => r.get())),
  };
}

const PROJ_A = {
  name: 'Alpha Residence',
  status: 'active',
  address: '1 Alpha Way',
  currentPhase: 'framing',
  progress: 40,
  clientName: 'Homeowner A',
  // restricted
  estimatedBudget: 100000,
  actualCost: 90000,
  contractAmount: 120000,
  budget: 110000,
  allowances: [{ name: 'tile', amount: 5000 }],
  clientEmail: 'homeowner-a@private.test',
  clientPhone: '555-0100',
  clientIds: ['contact-client-a'],
  salesClientId: 'clientDocA',
  assignedUserIds: [UID.pmA, UID.designerA, UID.subA],
  assignedDesignerId: UID.designerA,
  designerContactId: 'c-designer-a',
  designerChoice: 'skyeline',
  createdBy: UID.gc,
};
const RESTRICTED_PROJECT_FIELDS = [
  'estimatedBudget', 'actualCost', 'contractAmount', 'budget', 'allowances',
  'clientEmail', 'clientPhone', 'clientIds', 'salesClientId',
  'assignedUserIds', 'assignedDesignerId', 'designerContactId', 'designerChoice', 'createdBy',
];

function seed() {
  const s: Record<string, any> = {};
  for (const who of SEVEN) s[`users/${UID[who]}`] = { role: ROLE[who] };
  s[`users/${UID.clientA}`].linkedContactId = 'contact-client-a';
  s['projects/projA'] = { ...PROJ_A };
  s['projects/projB'] = {
    name: 'Beta Residence', status: 'active', estimatedBudget: 50000, clientEmail: 'b@private.test',
    assignedUserIds: [UID.pmB, SUB_B], clientIds: ['contact-client-b'],
  };
  // contacts
  s['contacts/contact-client-a'] = { name: 'Homeowner A', role: 'client', email: 'homeowner-a@private.test', phone: '555-0100', notes: 'gate code 1234', linkedUserId: UID.clientA };
  s['contacts/contact-sub-a'] = { name: 'Sub A Framing', role: 'sub', email: 'sub-a@test.local', phone: '555-0200', taxId: '12-3456789', notes: 'pays late', linkedUserId: UID.subA };
  s['contacts/contact-client-b'] = { name: 'Homeowner B', role: 'client', email: 'b@private.test' };
  s['contacts/contact-sub-b'] = { name: 'Sub B Electric', role: 'sub', email: 'sub-b@test.local', linkedUserId: SUB_B, taxId: '98-7654321' };
  s['contacts/contact-unrelated'] = { name: 'Unrelated Vendor', role: 'vendor', email: 'vendor@test.local', notes: 'secret pricing' };
  s['contacts/c-unclaimed-mine'] = { name: 'New Sub LLC', role: 'subcontractor', email: EMAIL.subA, phone: '555-0300', taxId: '11-1111111', notes: 'internal' };
  s['contacts/c-unclaimed-other'] = { name: 'Other Sub', type: 'sub', email: 'other-sub@test.local', phone: '555-0400' };
  return s;
}

let db: ReturnType<typeof makeFakeDb>;
beforeEach(() => {
  db = makeFakeDb(seed());
  (globalThis as any).__fakeDb = db;
});

// --- Fake Express app + chain runner ---------------------------------------
type Handler = (req: any, res: any, next: any) => any;
function makeApp() {
  const routes = new Map<string, Handler[]>();
  const reg = (m: string) => (path: string, ...handlers: Handler[]) => { routes.set(`${m} ${path}`, handlers); };
  return { routes, get: reg('GET'), post: reg('POST'), put: reg('PUT'), patch: reg('PATCH'), delete: reg('DELETE') };
}
/** Stand-in for authMiddleware: 401 without a user (as the real one does without a token). */
const fakeAuth: Handler = (req, res, next) => {
  if (!req.user?.uid) return res.status(401).json({ error: 'No token' });
  return next();
};
function makeReq(who: Caller, opts: { body?: any; params?: any; query?: any; email?: string; verified?: boolean } = {}): any {
  const base: any = { params: { ...(opts.params || {}) }, body: opts.body ?? {}, query: { ...(opts.query || {}) }, headers: {} };
  if (who === 'anon') return base;
  base.user = { uid: UID[who], email: opts.email ?? EMAIL[who], email_verified: opts.verified ?? true };
  base.userProfile = { role: ROLE[who] };
  return base;
}
async function call(app: ReturnType<typeof makeApp>, key: string, req: any): Promise<{ status: number; body: any }> {
  const handlers = app.routes.get(key);
  if (!handlers) throw new Error(`route not registered: ${key}`);
  let status = 200;
  let body: any;
  const res: any = {
    status(code: number) { status = code; return res; },
    json(b: any) { body = b; return res; },
  };
  // Real middleware (rbac requireRole) calls next() WITHOUT returning it, so
  // awaiting the first handler does not await the rest of the chain. Track
  // every handler's promise and drain them all before reading the response
  // — otherwise an async handler is still running when we report the
  // default 200/undefined.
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
async function chainPasses(chain: Handler[], req: any): Promise<{ passed: boolean; status: number; req: any }> {
  let status = 200;
  for (const mw of chain) {
    let nextCalled = false;
    const res: any = { status(c: number) { status = c; return res; }, json() { return res; } };
    await mw(req, res, () => { nextCalled = true; });
    if (!nextCalled) return { passed: false, status, req };
  }
  return { passed: true, status: 200, req };
}

const INDEX_SRC = readFileSync(resolve(__dirname, '../index.ts'), 'utf8');
function routeBlock(signature: string): string {
  const start = INDEX_SRC.indexOf(signature);
  if (start < 0) throw new Error(`route not found in index.ts: ${signature}`);
  const rest = INDEX_SRC.slice(start + signature.length);
  const end = rest.search(/\napp\.(get|post|put|patch|delete|use)\(/);
  return signature + (end < 0 ? rest : rest.slice(0, end));
}

// ═══════════════════════════════════════════════════════════════════════════
// Blocker 1 — PM project reads are field-restricted (allowlist DTO)
// ═══════════════════════════════════════════════════════════════════════════
describe('Blocker 1: PM project DTO', () => {
  test('the PM read allowlist contains no restricted field', () => {
    for (const f of RESTRICTED_PROJECT_FIELDS) expect(PM_PROJECT_READ_FIELDS).not.toContain(f);
    for (const f of ['contractValue', 'milestones', 'budgetMode', 'finishTier', 'clientId', 'clientUid',
      'clientContactId', 'team', 'assignedProjectManager', 'projectManagerId', 'designerContactEmail']) {
      expect(PM_PROJECT_READ_FIELDS).not.toContain(f);
    }
  });
  test('pmProjectSummary is an allowlist: unknown future fields are dropped', () => {
    const out = pmProjectSummary({ id: 'p', ...PROJ_A, someNewSecretField: 1 } as any);
    expect(out).toMatchObject({ id: 'p', name: 'Alpha Residence', status: 'active', currentPhase: 'framing', progress: 40 });
    for (const f of [...RESTRICTED_PROJECT_FIELDS, 'someNewSecretField']) expect(out).not.toHaveProperty(f);
  });
  test('sanitizeProjectForRole: PM (any alias) sanitized; admin/gc/client/designer/sub unchanged', () => {
    const p = { id: 'projA', ...PROJ_A };
    for (const r of ['projectManager', 'project_manager', 'pm', 'PM']) {
      expect(sanitizeProjectForRole(r, p)).not.toHaveProperty('estimatedBudget');
    }
    for (const r of ['admin', 'gc', 'client', 'designer', 'sub']) {
      expect(sanitizeProjectForRole(r, p)).toBe(p);
    }
  });

  // GET /api/projects composition (requireStaff → accessibleProjectIds → projectsByIds → sanitize)
  async function listProjects(who: Who) {
    const scope = await accessibleProjectIds(db as any, UID[who], ROLE[who]);
    const rows = scope === 'all'
      ? (await db.collection('projects').get()).docs.map((d: any) => ({ id: d.id, ...d.data() }))
      : await projectsByIds(db as any, scope);
    return rows.map((p: any) => sanitizeProjectForRole(ROLE[who], p));
  }
  test('GET /api/projects: PM-A gets only Project A, operational fields only', async () => {
    const rows = await listProjects('pmA');
    expect(rows.map((r) => r.id)).toEqual(['projA']);
    for (const f of RESTRICTED_PROJECT_FIELDS) expect(rows[0]).not.toHaveProperty(f);
    expect(rows[0]).toMatchObject({ name: 'Alpha Residence', address: '1 Alpha Way', clientName: 'Homeowner A' });
  });
  test('GET /api/projects: PM-B never sees Project A; GC/admin keep full docs', async () => {
    expect((await listProjects('pmB')).map((r) => r.id)).toEqual(['projB']);
    expect((await listProjects('pmB'))[0]).not.toHaveProperty('estimatedBudget');
    for (const who of ['admin', 'gc'] as Who[]) {
      const rows = await listProjects(who);
      expect(rows.map((r) => r.id).sort()).toEqual(['projA', 'projB']);
      expect(rows.find((r) => r.id === 'projA')).toMatchObject({ estimatedBudget: 100000, clientEmail: 'homeowner-a@private.test' });
    }
  });
  test('GET /api/projects/:id: PM-A sanitized, PM-B 403, client/designer/sub unchanged (not widened)', async () => {
    const expected: Record<Who, number> = { admin: 200, gc: 200, pmA: 200, pmB: 403, clientA: 200, designerA: 200, subA: 200 };
    for (const who of SEVEN) {
      const out = await chainPasses([requireProjectAccess], makeReq(who, { params: { id: 'projA' } }));
      expect([who, out.passed ? 200 : out.status]).toEqual([who, expected[who]]);
      if (!out.passed) continue;
      const body = sanitizeProjectForRole(ROLE[who], { id: 'projA', ...PROJ_A });
      if (who === 'pmA') for (const f of RESTRICTED_PROJECT_FIELDS) expect(body).not.toHaveProperty(f);
      else expect(body).toHaveProperty('estimatedBudget');
    }
  });
  test('wiring: every index.ts path that returns project objects sanitizes for PM', () => {
    expect(routeBlock("app.get('/api/projects', requireStaff,")).toContain('sanitizeProjectForRole(req.userProfile?.role, p)');
    expect(routeBlock("app.get('/api/projects/:id', requireProjectAccess,")).toContain('sanitizeProjectForRole(req.userProfile?.role,');
    expect(routeBlock("app.get('/api/dashboard',")).toContain('recentProjects: projects.slice(0, 5).map((p: any) => sanitizeProjectForRole(role, p))');
    expect(routeBlock("app.get('/api/search', requireStaff,")).toContain('...sanitizeProjectForRole(req.userProfile?.role, p)');
  });
  test('wiring: client-summary returns client email/phone to GC/admin only', () => {
    const block = routeBlock("app.get('/api/projects/:projectId/client-summary', requireStaff, requireProjectAccess,");
    expect(block).toContain('const gcView = isGcOrAdmin(req.userProfile?.role);');
    expect(block).toContain("email: gcView && typeof d.email === 'string' ? d.email : ''");
    expect(block).toContain("phone: gcView && typeof d.phone === 'string' ? d.phone : ''");
  });
  test('parity: firestore.rules projects read no longer admits pmInList', () => {
    const rules = readFileSync(resolve(__dirname, '../../../firestore.rules'), 'utf8');
    const m = rules.match(/match \/projects\/\{projectId\} \{[\s\S]*?allow read: if ([\s\S]*?);/);
    expect(m).not.toBeNull();
    expect((m as RegExpMatchArray)[1]).not.toContain('pmInList');
    expect(rules).toContain('request.auth.token.auth_time > 1796582400');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Blocker 3 — bid comparison Storage paths
// ═══════════════════════════════════════════════════════════════════════════
describe('Blocker 3: /api/bid-compare/*', () => {
  const savedKey = process.env.ANTHROPIC_API_KEY;
  beforeEach(() => { delete process.env.ANTHROPIC_API_KEY; });
  afterEach(() => { if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = savedKey; });

  // With no ANTHROPIC_API_KEY the handler answers 500 'not configured'
  // right AFTER authorization and BEFORE any Storage read — so 500 here
  // means "authorized", and 4xx means refused before touching Storage.
  const AUTHORIZED = 500;
  function app() {
    const a = makeApp();
    registerBidCompareRoutes(a as any, fakeAuth, { db: () => db as any });
    return a;
  }
  const extract = (who: Caller, body: any) => call(app(), 'POST /api/bid-compare/extract-bid', makeReq(who, { body }));
  const analyze = (who: Caller, body: any) => call(app(), 'POST /api/bid-compare/analyze', makeReq(who, { body }));
  const BIDS = [{ vendor_name: 'X' }, { vendor_name: 'Y' }];

  test('extract: eight identities on an own-project bid-compare file', async () => {
    const expected: Record<Caller, number> = {
      admin: AUTHORIZED, gc: AUTHORIZED, pmA: AUTHORIZED, pmB: 403,
      clientA: 403, designerA: 403, subA: 403, anon: 401,
    };
    for (const who of ALL) {
      const r = await extract(who, { projectId: 'projA', storagePath: 'projects/projA/bid-compare/bid-1.pdf' });
      expect([who, r.status]).toEqual([who, expected[who]]);
    }
  });
  test('extract: projectId is required', async () => {
    expect((await extract('gc', { storagePath: 'projects/projA/bid-compare/bid-1.pdf' })).status).toBe(400);
    expect((await extract('pmA', { storagePath: 'projects/projA/bid-compare/bid-1.pdf', projectId: '../projA' })).status).toBe(400);
  });
  test('extract: cross-project path refused even when the caller may access the named project (PM and GC)', async () => {
    for (const who of ['pmA', 'gc', 'admin'] as Who[]) {
      expect((await extract(who, { projectId: 'projA', storagePath: 'projects/projB/bid-compare/bid-b.pdf' })).status).toBe(403);
      expect((await extract(who, { projectId: 'projA', storagePath: 'bids/projB/u-sub-b/quote.pdf' })).status).toBe(403);
    }
    // PM-A naming Project B outright: path matches projB but not assigned
    expect((await extract('pmA', { projectId: 'projB', storagePath: 'projects/projB/bid-compare/bid-b.pdf' })).status).toBe(403);
  });
  test('extract: traversal / absolute / URL / encoded / foreign-folder paths refused', async () => {
    for (const p of [
      'projects/projA/bid-compare/../../projB/bid-compare/x.pdf',
      'projects/projA/bid-compare/%2e%2e/%2e%2e/projB/x.pdf',
      'projects%2FprojA%2Fbid-compare%2Fx.pdf',
      '/projects/projA/bid-compare/x.pdf',
      'gs://bucket/projects/projA/bid-compare/x.pdf',
      'projects\\projA\\bid-compare\\x.pdf',
      'projects/projA/bid-compare//x.pdf',
      'projects/projA/bid-compare/sub/x.pdf',
      'projects/projA/compliance/c1/coi.pdf',
      'projects/projA/sub-invoices/i1.pdf',
      'projects/projA/plans/plan-a.pdf', // plans are not a BID source
      'bills/2026-12/b.pdf',
      'content/x.jpg',
      `users/${UID.pmA}/x.pdf`,
    ]) {
      const r = await extract('gc', { projectId: 'projA', storagePath: p });
      expect([p, r.status]).toEqual([p, 403]);
    }
  });
  test('extract: legit bid sources of the project are accepted', async () => {
    for (const p of ['projects/projA/bid-submissions/bid-9.pdf', `bids/projA/${UID.subA}/quote-1.pdf`]) {
      expect([p, (await extract('pmA', { projectId: 'projA', storagePath: p })).status]).toEqual([p, AUTHORIZED]);
    }
  });
  test('extract: unknown project is 404 for GC', async () => {
    expect((await extract('gc', { projectId: 'projZ', storagePath: 'projects/projZ/bid-compare/x.pdf' })).status).toBe(404);
  });
  test('analyze: own-project plan paths authorized; projectId required', async () => {
    const plans = ['projects/projA/bid-compare/plan-1.pdf', 'projects/projA/plans/plan-a.pdf'];
    expect((await analyze('pmA', { projectId: 'projA', bids: BIDS, planStoragePaths: plans })).status).toBe(AUTHORIZED);
    expect((await analyze('gc', { projectId: 'projA', bids: BIDS })).status).toBe(AUTHORIZED);
    expect((await analyze('gc', { bids: BIDS, planStoragePaths: plans })).status).toBe(400);
    expect((await analyze('pmB', { projectId: 'projA', bids: BIDS, planStoragePaths: plans })).status).toBe(403);
  });
  test('analyze: a MIXED array is rejected as a whole (PM and GC)', async () => {
    for (const who of ['pmA', 'gc'] as Who[]) {
      const r = await analyze(who, {
        projectId: 'projA',
        bids: BIDS,
        planStoragePaths: ['projects/projA/plans/plan-a.pdf', 'projects/projB/plans/plan-b.pdf'],
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
  });
  test('analyze: an out-of-project path beyond MAX_PLAN_FILES still rejects the request', async () => {
    const plans = Array.from({ length: 6 }, (_, i) => `projects/projA/plans/p${i}.pdf`);
    plans.push('projects/projB/plans/plan-b.pdf');
    expect((await analyze('gc', { projectId: 'projA', bids: BIDS, planStoragePaths: plans })).status).toBe(403);
  });
  test('analyze: bid-submission folder is not a PLAN source; non-array plans 400', async () => {
    expect((await analyze('gc', { projectId: 'projA', bids: BIDS, planStoragePaths: ['projects/projA/bid-submissions/b.pdf'] })).status).toBe(403);
    expect((await analyze('gc', { projectId: 'projA', bids: BIDS, planStoragePaths: 'projects/projA/plans/plan-a.pdf' })).status).toBe(400);
  });
  test('bidComparePathAllowed is pure and strict', () => {
    expect(bidComparePathAllowed('projA', 'projects/projA/bid-compare/bid-1.pdf', 'bid')).toBe('projects/projA/bid-compare/bid-1.pdf');
    expect(bidComparePathAllowed('projA', 'projects/projAB/bid-compare/bid-1.pdf', 'bid')).toBeNull();
    expect(bidComparePathAllowed('projA', 42, 'bid')).toBeNull();
    expect(bidComparePathAllowed('projA', null, 'plan')).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Blocker 4 — Instagram publish
// ═══════════════════════════════════════════════════════════════════════════
describe('Blocker 4: /api/instagram/*', () => {
  const OBJECTS: Record<string, string> = {
    'content/post-1.jpg': 'image/jpeg',
    'content/post-2.png': 'image/png',
    'content/reel-1.mp4': 'video/mp4',
    'content/brochure.pdf': 'application/pdf',
    'projects/projA/plans/plan-a.pdf': 'application/pdf',
    'projects/projA/photos/p1.jpg': 'image/jpeg',
    [`bids/projA/${UID.subA}/quote.jpg`]: 'image/jpeg',
  };
  let signed: string[];
  let fetched: string[];
  const saved = { id: process.env.META_IG_BUSINESS_ID, tok: process.env.META_PAGE_ACCESS_TOKEN };
  beforeEach(() => {
    signed = [];
    fetched = [];
    process.env.META_IG_BUSINESS_ID = 'ig-1';
    process.env.META_PAGE_ACCESS_TOKEN = 'tok-1';
  });
  afterEach(() => {
    if (saved.id === undefined) delete process.env.META_IG_BUSINESS_ID; else process.env.META_IG_BUSINESS_ID = saved.id;
    if (saved.tok === undefined) delete process.env.META_PAGE_ACCESS_TOKEN; else process.env.META_PAGE_ACCESS_TOKEN = saved.tok;
  });
  const bucket = {
    file: (path: string) => ({
      exists: async (): Promise<[boolean]> => [Object.prototype.hasOwnProperty.call(OBJECTS, path)],
      getMetadata: async (): Promise<[{ contentType?: string }]> => [{ contentType: OBJECTS[path] }],
      getSignedUrl: async (): Promise<[string]> => { signed.push(path); return [`https://signed.test/${path}`]; },
    }),
  };
  const fetchFn = async (url: string) => {
    fetched.push(url);
    return { ok: true, json: async () => ({ id: `m-${fetched.length}`, status_code: 'FINISHED' }) };
  };
  function app() {
    const a = makeApp();
    registerInstagramRoutes(a as any, fakeAuth, { bucket: () => bucket, fetchFn });
    return a;
  }
  const photo = (who: Caller, storagePath: unknown) =>
    call(app(), 'POST /api/instagram/publish-photo', makeReq(who, { body: { storagePath, caption: 'hi' } }));

  test('publish-photo: only admin/gc may publish (PM, client, designer, sub 403; anon 401)', async () => {
    const expected: Record<Caller, number> = {
      admin: 200, gc: 200, pmA: 403, pmB: 403, clientA: 403, designerA: 403, subA: 403, anon: 401,
    };
    for (const who of ALL) {
      signed = []; fetched = [];
      const r = await photo(who, 'content/post-1.jpg');
      expect([who, r.status]).toEqual([who, expected[who]]);
      if (r.status !== 200) {
        expect([who, signed, fetched]).toEqual([who, [], []]); // nothing signed, nothing sent to Meta
      } else {
        expect(r.body).toHaveProperty('mediaId');
        expect(r.body).toHaveProperty('permalink');
        expect(signed).toEqual(['content/post-1.jpg']);
      }
    }
  });
  test('every IG route is GC-only (account / recent-media / insights / reel / carousel)', async () => {
    for (const key of [
      'GET /api/instagram/account', 'GET /api/instagram/recent-media', 'GET /api/instagram/insights/:mediaId',
      'POST /api/instagram/publish-reel', 'POST /api/instagram/publish-carousel',
    ]) {
      for (const who of ['pmA', 'clientA', 'designerA', 'subA'] as Who[]) {
        const r = await call(app(), key, makeReq(who, { params: { mediaId: '123' }, body: {} }));
        expect([key, who, r.status]).toEqual([key, who, 403]);
      }
    }
    expect((await call(app(), 'GET /api/instagram/account', makeReq('gc'))).status).toBe(200);
  });
  test('GC: paths outside the social directory are refused before signing', async () => {
    for (const p of ['projects/projA/photos/p1.jpg', `bids/projA/${UID.subA}/quote.jpg`, 'projects/projA/plans/plan-a.pdf']) {
      const r = await photo('gc', p);
      expect([p, r.status]).toEqual([p, 403]);
    }
    expect(signed).toEqual([]);
    expect(fetched).toEqual([]);
  });
  test('GC: traversal / absolute / URL / encoded tricks are 400', async () => {
    for (const p of [
      'content/../bids/projA/u-sub-a/quote.jpg', '/content/post-1.jpg', 'gs://b/content/post-1.jpg',
      'content%2F..%2Fbids%2Fx.jpg', 'content/%2e%2e/bids/x.jpg', 'content\\post-1.jpg', 'content//post-1.jpg', 42, '',
    ]) {
      const r = await photo('gc', p);
      expect([p, r.status]).toEqual([p, 400]);
    }
    expect(signed).toEqual([]);
  });
  test('GC: object must exist and be an image for photo / a video for reel', async () => {
    expect((await photo('gc', 'content/missing.jpg')).status).toBe(404);
    expect((await photo('gc', 'content/brochure.pdf')).status).toBe(400);
    expect((await photo('gc', 'content/reel-1.mp4')).status).toBe(400);
    const reel = (p: string) => call(app(), 'POST /api/instagram/publish-reel', makeReq('gc', { body: { storagePath: p } }));
    expect((await reel('content/post-1.jpg')).status).toBe(400);
    expect(signed).toEqual([]);
    const ok = await reel('content/reel-1.mp4');
    expect(ok.status).toBe(200);
    expect(signed).toEqual(['content/reel-1.mp4']);
  });
  test('carousel: one bad path rejects the whole request; nothing signed or published', async () => {
    const carousel = (paths: unknown[]) =>
      call(app(), 'POST /api/instagram/publish-carousel', makeReq('gc', { body: { storagePaths: paths } }));
    expect((await carousel(['content/post-1.jpg', 'projects/projA/photos/p1.jpg'])).status).toBe(403);
    expect((await carousel(['content/post-1.jpg', 'content/../bills/x.jpg'])).status).toBe(400);
    expect((await carousel(['content/post-1.jpg', 'content/reel-1.mp4'])).status).toBe(400);
    expect(signed).toEqual([]);
    expect(fetched).toEqual([]);
    const ok = await carousel(['content/post-1.jpg', 'content/post-2.png']);
    expect(ok.status).toBe(200);
    expect(signed).toEqual(['content/post-1.jpg', 'content/post-2.png']);
  });
  test('checkSocialMediaPath pins the social prefix', () => {
    expect(SOCIAL_MEDIA_PREFIX).toBe('content/');
    expect(checkSocialMediaPath('content/a/b.jpg')).toEqual({ ok: true, path: 'content/a/b.jpg' });
    expect(checkSocialMediaPath('contentx/a.jpg')).toMatchObject({ ok: false, status: 403 });
    expect(checkSocialMediaPath('content')).toMatchObject({ ok: false, status: 403 });
  });
  test('wiring: index.ts no longer defines IG routes inline', () => {
    expect(INDEX_SRC).toContain('registerInstagramRoutes(app, authMiddleware);');
    expect(INDEX_SRC).not.toMatch(/app\.(get|post)\('\/api\/instagram\//);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Blocker 5 — contacts
// ═══════════════════════════════════════════════════════════════════════════
describe('Blocker 5: contacts', () => {
  function app() {
    const a = makeApp();
    registerContactDirectoryRoutes(a as any, db as any, fakeAuth);
    return a;
  }
  const list = (who: Caller) => call(app(), 'GET /api/contacts', makeReq(who));
  const unclaimed = (who: Caller, body: any, opts: { email?: string; verified?: boolean } = {}) =>
    call(app(), 'POST /api/contacts/list-unclaimed-subs', makeReq(who, { body, ...opts }));
  const ALLOWED_DTO_KEYS = new Set(['id', 'name', 'firstName', 'lastName', 'company', 'role', 'type', 'trade', 'trades', 'email', 'phone', 'linkedUserId', 'rating', 'blacklisted']);

  test('GET /api/contacts: admin/gc get the full directory (unchanged)', async () => {
    for (const who of ['admin', 'gc'] as Who[]) {
      const r = await list(who);
      expect(r.status).toBe(200);
      const ids = r.body.map((c: any) => c.id).sort();
      expect(ids).toContain('contact-unrelated');
      expect(ids).toContain('contact-sub-b');
      expect(r.body.find((c: any) => c.id === 'contact-sub-a')).toMatchObject({ taxId: '12-3456789', notes: 'pays late' });
    }
  });
  test('GET /api/contacts: PM-A gets only Project A contacts, directory fields only', async () => {
    const r = await list('pmA');
    expect(r.status).toBe(200);
    expect(r.body.map((c: any) => c.id).sort()).toEqual(['contact-client-a', 'contact-sub-a']);
    for (const c of r.body) for (const k of Object.keys(c)) expect([c.id, k, ALLOWED_DTO_KEYS.has(k)]).toEqual([c.id, k, true]);
  });
  test('GET /api/contacts: PM-B never sees Project A contacts', async () => {
    const r = await list('pmB');
    expect(r.status).toBe(200);
    const ids = r.body.map((c: any) => c.id).sort();
    expect(ids).toEqual(['contact-client-b', 'contact-sub-b']);
    expect(r.body.find((c: any) => c.id === 'contact-sub-b')).not.toHaveProperty('taxId');
  });
  test('GET /api/contacts: client/designer/sub 403, anon 401', async () => {
    for (const who of ['clientA', 'designerA', 'subA'] as Who[]) expect([who, (await list(who)).status]).toEqual([who, 403]);
    expect((await list('anon')).status).toBe(401);
  });
  test('/api/search contacts: PM sees only assigned-project contacts (DTO); GC whole directory', async () => {
    expect(await searchContactsForCaller(db as any, UID.pmB, ROLE.pmB, 'sub a')).toEqual([]);
    expect(await searchContactsForCaller(db as any, UID.pmA, ROLE.pmA, 'unrelated')).toEqual([]);
    const pmHits = await searchContactsForCaller(db as any, UID.pmA, ROLE.pmA, 'sub a');
    expect(pmHits.map((c) => c.id)).toEqual(['contact-sub-a']);
    expect(pmHits[0]).not.toHaveProperty('taxId');
    expect(pmHits[0]).not.toHaveProperty('notes');
    expect(pmHits[0].type).toBe('contact');
    const gcHits = await searchContactsForCaller(db as any, UID.gc, ROLE.gc, 'unrelated');
    expect(gcHits.map((c) => c.id)).toEqual(['contact-unrelated']);
    for (const who of ['clientA', 'designerA', 'subA'] as Who[]) {
      expect(await searchContactsForCaller(db as any, UID[who], ROLE[who], 'sub')).toEqual([]);
    }
  });
  test('wiring: /api/search no longer scans contacts directly and stays requireStaff', () => {
    const block = routeBlock("app.get('/api/search', requireStaff,");
    expect(block).toContain('searchContactsForCaller(db, req.user.uid, req.userProfile?.role, query, requestedOrgIdFromReq(req))');
    expect(block).not.toContain("db.collection('contacts')");
    expect(INDEX_SRC).toContain('registerContactDirectoryRoutes(app, db, authMiddleware);');
    // the old inline handlers are gone (POST /api/contacts — create — stays inline)
    expect(INDEX_SRC).not.toMatch(/app\.get\('\/api\/contacts',/);
    expect(INDEX_SRC).not.toMatch(/app\.post\('\/api\/contacts\/list-unclaimed-subs',/);
  });

  test('list-unclaimed-subs: sub gets ONLY the unlinked sub contact matching their verified email, minimal fields', async () => {
    const r = await unclaimed('subA', { email: EMAIL.subA.toUpperCase() });
    expect(r.status).toBe(200);
    expect(r.body.contacts).toEqual([{ id: 'c-unclaimed-mine', name: 'New Sub LLC', email: EMAIL.subA, role: 'subcontractor' }]);
  });
  test('list-unclaimed-subs: no bulk listing for any non-GC role', async () => {
    for (const who of ['pmA', 'pmB', 'clientA', 'designerA', 'subA'] as Who[]) {
      const r = await unclaimed(who, {});
      expect([who, r.status]).toEqual([who, 400]);
      expect(r.body).not.toHaveProperty('contacts');
    }
    expect((await unclaimed('anon', { email: EMAIL.subA })).status).toBe(401);
  });
  test('list-unclaimed-subs: email must equal the VERIFIED token email', async () => {
    expect((await unclaimed('subA', { email: 'other-sub@test.local' })).status).toBe(403);
    expect((await unclaimed('subA', { email: EMAIL.subA }, { verified: false })).status).toBe(403);
    // a client probing someone else's address is refused; their own matches nothing
    expect((await unclaimed('clientA', { email: EMAIL.subA })).status).toBe(403);
    const own = await unclaimed('clientA', { email: EMAIL.clientA });
    expect(own).toEqual({ status: 200, body: { contacts: [] } });
    // a PM is held to the same rule (PMs are not GC)
    expect((await unclaimed('pmA', { email: EMAIL.subA })).status).toBe(403);
  });
  test('list-unclaimed-subs: admin/gc keep the bulk list (unchanged)', async () => {
    for (const who of ['admin', 'gc'] as Who[]) {
      const r = await unclaimed(who, {});
      expect(r.status).toBe(200);
      expect(r.body.contacts.map((c: any) => c.id).sort()).toEqual(['c-unclaimed-mine', 'c-unclaimed-other', 'contact-unrelated']);
    }
  });
});
