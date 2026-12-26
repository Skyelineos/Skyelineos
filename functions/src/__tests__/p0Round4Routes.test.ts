/**
 * P0 isolation round 4 — route-level regression tests for ChatGPT round-3
 * HOLD blockers A–E. Same harness as p0Round3Routes.test.ts: the extracted
 * route modules are registered on a fake Express app and driven through
 * their REAL handler chains against an in-memory fake Firestore (with a
 * serialized runTransaction). No emulator, no network.
 *
 *   A  auth/portalInviteResolveRoute.ts   POST /api/portal-invites/resolve
 *   B  contacts/contactRoutes.ts          POST /api/contacts/list-mine
 *   C  projects/selectionApproveRoute.ts  POST /api/projects/:p/selections/:s/approve
 *   D  tasks/dailyWorkflowRoute.ts        daily-workflow / digest / project-tasks /
 *                                         recommend-sub / material-orders / materials
 *   E  contacts/contactRoutes.ts          POST /api/contacts (no header/body logging)
 *      + a source sweep over functions/src for console.* lines that log
 *        request headers / bodies / secrets.
 *
 * Firestore-rules side (portalInvites read, client changeOrders create,
 * commProjectId mismatch) lives in client/src/__tests__/isolationRules.test.tsx
 * ("P0 round 4").
 *
 * RUN: npm run test:bids-security (functions jest config).
 */
import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';
import {
  registerPortalInviteResolveRoute,
  invitePrefill,
  allowResolveAttempt,
  resetResolveThrottle,
  GENERIC_NOT_FOUND,
  INVITE_PREFILL_FIELDS,
  RESOLVE_MAX_PER_WINDOW,
} from '../auth/portalInviteResolveRoute';
import { registerContactDirectoryRoutes, registerContactCreateRoute } from '../contacts/contactRoutes';
import { MINE_CONTACT_FIELDS } from '../contacts/contactScope';
import { registerSelectionApproveRoute, selectionOverageCoId } from '../projects/selectionApproveRoute';
import { registerDailyWorkflowRoutes } from '../tasks/dailyWorkflowRoute';

jest.mock('firebase-admin', () => {
  const firestoreFn: any = () => (globalThis as any).__fakeDb;
  firestoreFn.FieldValue = { serverTimestamp: () => 'SERVER_TIMESTAMP' };
  firestoreFn.FieldPath = { documentId: () => '__name__' };
  return {
    firestore: firestoreFn,
    auth: () => ({}),
    storage: () => { throw new Error('admin.storage() must not be called in these tests'); },
    messaging: () => ({ send: async () => 'noop' }),
  };
});

// dailyWorkflowRoute → taskNotifier pulls in SMS / calendar / FCM services at
// import time. Denied requests never reach it; stub it so the module graph
// stays hermetic.
jest.mock('../tasks/taskNotifier', () => ({
  notifyTaskAssigned: async () => undefined,
}));

// --- Identities -----------------------------------------------------------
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

const FUTURE = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
const PAST = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
const TOK = {
  pending: 'tokpending0000000000001',
  used: 'tokused00000000000000001',
  revoked: 'tokrevoked0000000000001',
  expired: 'tokexpired0000000000001',
  noExpiry: 'toknoexpiry000000000001',
};

function seed() {
  const s: Record<string, any> = {};
  for (const who of EVERYONE) s[`users/${UID[who]}`] = { role: ROLE[who], name: `Name ${who}` };
  s[`users/${UID.clientA}`].linkedContactId = 'contact-client-a';
  s[`users/${UID.clientB}`].linkedContactId = 'contact-client-b';
  s['projects/projA'] = { name: 'Alpha', assignedUserIds: [UID.pmA, UID.designerA, UID.subA], clientIds: ['contact-client-a'] };
  s['projects/projB'] = { name: 'Beta', assignedUserIds: [UID.pmB], clientIds: ['contact-client-b'] };
  s['contacts/contact-client-a'] = { name: 'Homeowner A', role: 'client', email: 'homeowner-a@private.test', linkedUserId: UID.clientA };
  s['contacts/contact-client-b'] = { name: 'Homeowner B', role: 'client', email: 'homeowner-b@private.test', linkedUserId: UID.clientB };

  // Blocker A — invites
  const inv = (token: string, extra: Record<string, any>) => ({
    token, contactId: 'c-invitee', email: 'invitee@test.local', firstName: 'Ivy', phone: '555-0101',
    role: 'sub', invitedBy: UID.gc, status: 'pending', expiresAt: FUTURE, createdAt: 'TS', ...extra,
  });
  s['portalInvites/inv-pending'] = inv(TOK.pending, {});
  s['portalInvites/inv-used'] = inv(TOK.used, { status: 'used', claimedByUid: 'someone' });
  s['portalInvites/inv-revoked'] = inv(TOK.revoked, { status: 'revoked' });
  s['portalInvites/inv-expired'] = inv(TOK.expired, { expiresAt: PAST });
  s['portalInvites/inv-noexpiry'] = inv(TOK.noExpiry, { expiresAt: undefined });

  // Blocker B — list-mine
  s['contacts/c-linked-to-me'] = { name: 'Sub A LLC', role: 'sub', email: 'old-address@test.local', phone: '555-0200', taxId: '12-3456789', notes: 'pays late', linkedUserId: UID.subA };
  s['contacts/c-email-unlinked'] = { name: 'Sub A (dup)', role: 'sub', email: EMAIL.subA, phone: '555-0201', notes: 'internal', company: 'A Co' };
  s['contacts/c-email-linked-other'] = { name: 'Impostor target', role: 'sub', email: EMAIL.subA, linkedUserId: 'u-someone-else', taxId: '99-9999999' };
  s['contacts/c-extra-email'] = { name: 'Sub A alt', role: 'vendor', email: 'alt@test.local', additionalEmails: [EMAIL.subA], pricing: 'secret' };
  s['contacts/c-unrelated'] = { name: 'Unrelated', role: 'vendor', email: 'nobody@test.local' };

  // Blocker C — selections
  s['projects/projA/selections/selOver'] = {
    category: 'Tile', allowanceAmount: 1000, status: 'pending_approval', selectedOptionId: null, changeOrderId: null,
    options: [{ id: 'opt1', name: 'Marble', totalCost: 3000 }, { id: 'opt2', name: 'Ceramic', totalCost: 800 }],
  };
  s['projects/projA/selections/selUnder'] = {
    category: 'Paint', allowanceAmount: 5000, status: 'pending_approval', selectedOptionId: null, changeOrderId: null,
    options: [{ id: 'optP', name: 'Eggshell', totalCost: 1200 }],
  };

  // Blocker D — task / material docs (never mutated by a denied caller)
  s['project_tasks/t1'] = { projectId: 'projA', name: 'Frame walls', status: 'not_started', catalogId: 'x' };
  s['material_orders/m1'] = { projectId: 'projA', description: 'Lumber', status: 'NEEDED', vendorName: 'Yard' };
  return s;
}

let db: ReturnType<typeof makeFakeDb>;
beforeEach(() => {
  db = makeFakeDb(seed());
  (globalThis as any).__fakeDb = db;
  resetResolveThrottle();
});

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

const REPO = resolve(__dirname, '../../..');
const INDEX_SRC = readFileSync(resolve(__dirname, '../index.ts'), 'utf8');
const RULES_SRC = readFileSync(resolve(REPO, 'firestore.rules'), 'utf8');

// ═══════════════════════════════════════════════════════════════════════════
// Blocker A — portal invites: no public read; server-side resolve
// ═══════════════════════════════════════════════════════════════════════════
describe('Blocker A: POST /api/portal-invites/resolve', () => {
  const app = makeApp();
  beforeEach(() => {
    app.routes.clear();
    registerPortalInviteResolveRoute(app as any, db as any);
  });
  const resolveTok = (token: any) => call(app, 'POST /api/portal-invites/resolve', makeReq('anon', { body: { token } }));

  test('a valid pending, unexpired token returns ONLY the prefill fields', async () => {
    const out = await resolveTok(TOK.pending);
    expect(out.status).toBe(200);
    expect(Object.keys(out.body).sort()).toEqual([...INVITE_PREFILL_FIELDS].sort());
    expect(out.body).toEqual({ email: 'invitee@test.local', firstName: 'Ivy', phone: '555-0101', role: 'sub' });
    for (const f of ['token', 'contactId', 'invitedBy', 'status', 'expiresAt', 'createdAt', 'id']) {
      expect(out.body).not.toHaveProperty(f);
    }
  });

  test('used / revoked / expired / no-expiry / unknown / malformed → the SAME generic 404', async () => {
    const bad: any[] = [TOK.used, TOK.revoked, TOK.expired, TOK.noExpiry, 'tokunknown000000000001',
      '', 'short', 'x'.repeat(500), 'has spaces in it 12345', '../../etc/passwd/aaaa', null, 42, { $ne: '' }];
    for (const t of bad) {
      const out = await resolveTok(t);
      expect([String(t), out.status]).toEqual([String(t), 404]);
      expect(out.body).toEqual(GENERIC_NOT_FOUND);
    }
  });

  test('resolve never mutates the invite (consumption stays in post-signup-link)', async () => {
    const before = snapshot();
    await resolveTok(TOK.pending);
    await resolveTok(TOK.used);
    expect(snapshot()).toBe(before);
  });

  test('invitePrefill fails closed on a missing or unparseable expiry', () => {
    expect(invitePrefill({ status: 'pending', email: 'a@b.c' })).toBeNull();
    expect(invitePrefill({ status: 'pending', email: 'a@b.c', expiresAt: 'not a date' })).toBeNull();
    expect(invitePrefill({ status: 'pending', email: 'a@b.c', expiresAt: FUTURE })).not.toBeNull();
    expect(invitePrefill(null)).toBeNull();
  });

  test('best-effort throttle: over the window limit → 429', async () => {
    const now = 1_000_000;
    for (let i = 0; i < RESOLVE_MAX_PER_WINDOW; i++) expect(allowResolveAttempt('1.2.3.4', now)).toBe(true);
    expect(allowResolveAttempt('1.2.3.4', now)).toBe(false);
    expect(allowResolveAttempt('5.6.7.8', now)).toBe(true);
    resetResolveThrottle();
    for (let i = 0; i < RESOLVE_MAX_PER_WINDOW; i++) await resolveTok('tokunknown000000000001');
    const out = await resolveTok(TOK.pending);
    expect(out.status).toBe(429);
  });

  test('wiring: resolve is registered BEFORE the /api auth gate (public)', () => {
    const reg = INDEX_SRC.indexOf('registerPortalInviteResolveRoute(app');
    const gate = INDEX_SRC.indexOf("\napp.use('/api', (req");
    expect(reg).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(0);
    expect(reg).toBeLessThan(gate);
  });

  test('rules parity: portalInvites is no longer world-readable and has no invitee self-update', () => {
    const start = RULES_SRC.indexOf('match /portalInvites/{inviteId}');
    expect(start).toBeGreaterThan(0);
    const block = RULES_SRC.slice(start, RULES_SRC.indexOf('match /emailTemplates/', start));
    expect(block).not.toMatch(/if\s+true/);
    expect(block).toMatch(/allow read: if isGCOnly\(\);/);
    expect(block).not.toMatch(/request\.auth\.token\.email/);
    // the session cutoff is still intact
    expect(RULES_SRC).toMatch(/request\.auth\.token\.auth_time > 1796582400/);
  });

  test('SignIn no longer queries or writes portalInvites directly', () => {
    const signIn = readFileSync(resolve(REPO, 'client/src/pages/SignIn.tsx'), 'utf8');
    expect(signIn).not.toMatch(/collection\(db,\s*'portalInvites'\)/);
    expect(signIn).not.toMatch(/doc\(db,\s*'portalInvites'/);
    expect(signIn).toMatch(/\/api\/portal-invites\/resolve/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Blocker B — POST /api/contacts/list-mine
// ═══════════════════════════════════════════════════════════════════════════
describe('Blocker B: POST /api/contacts/list-mine', () => {
  const app = makeApp();
  beforeEach(() => {
    app.routes.clear();
    registerContactDirectoryRoutes(app, db as any, fakeAuth);
  });
  const listMine = (who: Caller, opts: { verified?: boolean; email?: string } = {}) =>
    call(app, 'POST /api/contacts/list-mine', makeReq(who, opts));
  const ids = (out: any) => (out.body.contacts as any[]).map((c) => c.id).sort();

  test('UNVERIFIED email: only the linkedUserId match, no email-matched contacts', async () => {
    const out = await listMine('subA', { verified: false });
    expect(out.status).toBe(200);
    expect(ids(out)).toEqual(['c-linked-to-me']);
  });

  test('VERIFIED email: own linked + unlinked email/additionalEmails matches', async () => {
    const out = await listMine('subA');
    expect(ids(out)).toEqual(['c-email-unlinked', 'c-extra-email', 'c-linked-to-me']);
  });

  test('a contact linked to a DIFFERENT uid is never returned, even on a verified exact email match', async () => {
    const out = await listMine('subA');
    expect(ids(out)).not.toContain('c-email-linked-other');
  });

  test('response rows are the minimal DTO (no notes/taxId/phone/pricing/linkedUserId)', async () => {
    const out = await listMine('subA');
    const allowed = new Set(['id', 'linkedToYou', ...MINE_CONTACT_FIELDS]);
    for (const row of out.body.contacts as any[]) {
      for (const k of Object.keys(row)) expect([row.id, k, allowed.has(k)]).toEqual([row.id, k, true]);
      for (const f of ['notes', 'taxId', 'phone', 'pricing', 'linkedUserId', 'additionalEmails']) expect(row).not.toHaveProperty(f);
    }
    const mine = (out.body.contacts as any[]).find((c) => c.id === 'c-linked-to-me');
    expect(mine.linkedToYou).toBe(true);
    expect((out.body.contacts as any[]).find((c) => c.id === 'c-email-unlinked').linkedToYou).toBe(false);
  });

  test('a caller with no linked contact and an unverified email gets nothing; anon 401', async () => {
    expect(ids(await listMine('designerA', { verified: false, email: EMAIL.subA }))).toEqual([]);
    expect((await listMine('anon')).status).toBe(401);
  });

  test('wiring: the inline index.ts handler is gone', () => {
    expect(INDEX_SRC).not.toMatch(/app\.post\('\/api\/contacts\/list-mine',/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Blocker C — selection approve: who, identity, atomic/idempotent CO
// ═══════════════════════════════════════════════════════════════════════════
describe('Blocker C: POST /api/projects/:projectId/selections/:selectionId/approve', () => {
  const KEY = 'POST /api/projects/:projectId/selections/:selectionId/approve';
  const app = makeApp();
  beforeEach(() => {
    app.routes.clear();
    registerSelectionApproveRoute(app, db as any);
  });
  const approve = (who: Caller, selectionId = 'selOver', body: any = { optionId: 'opt1' }, projectId = 'projA') =>
    call(app, KEY, makeReq(who, { params: { projectId, selectionId }, body }));
  const cos = () => [...db.store.entries()].filter(([k]) => k.startsWith('changeOrders/'));

  test('PM (assigned or not), sub, designer, other-project client → 403; anon → 401; no CO, no write', async () => {
    const before = snapshot();
    for (const who of ['pmA', 'pmB', 'subA', 'designerA', 'clientB'] as Who[]) {
      const out = await approve(who);
      expect([who, out.status]).toEqual([who, 403]);
    }
    expect((await approve('anon')).status).toBe(401);
    expect(cos()).toHaveLength(0);
    expect(snapshot()).toBe(before);
  });

  test('owning client approves: approver = auth uid; body approvedBy/initiatedBy spoof ignored', async () => {
    const out = await approve('clientA', 'selOver', { optionId: 'opt1', approvedBy: 'u-spoofed', initiatedBy: 'u-spoofed' });
    expect(out.status).toBe(200);
    const coId = selectionOverageCoId('projA', 'selOver', 'opt1');
    expect(out.body.changeOrderId).toBe(coId);
    const sel = db.store.get('projects/projA/selections/selOver');
    expect(sel).toMatchObject({ approvedBy: UID.clientA, selectedOptionId: 'opt1', status: 'pending_change_order', changeOrderId: coId });
    // approvedByEmail is internal — never on the client-readable main doc.
    expect(sel).not.toHaveProperty('approvedByEmail');
    expect(db.store.get('projects/projA/selections/selOver/internal/data'))
      .toMatchObject({ approvedByEmail: EMAIL.clientA });
    const co = db.store.get(`changeOrders/${coId}`);
    expect(co).toMatchObject({ projectId: 'projA', amount: 2000, status: 'pending', sourceSelectionId: 'selOver', initiatedBy: UID.clientA });
    expect(JSON.stringify([sel, co])).not.toContain('u-spoofed');
  });

  test('GC approves on the client\'s behalf (approvedBy = GC uid); admin too', async () => {
    expect((await approve('gc', 'selUnder', { optionId: 'optP' })).status).toBe(200);
    expect(db.store.get('projects/projA/selections/selUnder')).toMatchObject({ approvedBy: UID.gc, status: 'approved', changeOrderId: null });
    expect(cos()).toHaveLength(0); // within allowance → no CO
    expect((await approve('admin')).status).toBe(200);
    expect(db.store.get('projects/projA/selections/selOver').approvedBy).toBe(UID.admin);
  });

  test('double approve (same option) → ONE change order; replay returns the existing CO id', async () => {
    const first = await approve('clientA');
    const second = await approve('clientA');
    expect(second.status).toBe(200);
    expect(second.body.changeOrderId).toBe(first.body.changeOrderId);
    expect(second.body.alreadyApproved).toBe(true);
    expect(cos()).toHaveLength(1);
  });

  test('CONCURRENT approves (client + GC racing) → exactly one change order', async () => {
    const results = await Promise.all([approve('clientA'), approve('gc'), approve('clientA')]);
    for (const r of results) expect(r.status).toBe(200);
    expect(cos()).toHaveLength(1);
    expect(new Set(results.map((r) => r.body.changeOrderId)).size).toBe(1);
  });

  test('approving a DIFFERENT option after approval → 409, no second CO', async () => {
    await approve('clientA');
    const out = await approve('clientA', 'selOver', { optionId: 'opt2' });
    expect(out.status).toBe(409);
    expect(cos()).toHaveLength(1);
    expect(db.store.get('projects/projA/selections/selOver').selectedOptionId).toBe('opt1');
  });

  test('unknown option / selection → 404 (no optionId = items shape, round 5)', async () => {
    expect((await approve('clientA', 'selOver', { optionId: 'nope' })).status).toBe(404);
    expect((await approve('clientA', 'selMissing', { optionId: 'opt1' })).status).toBe(404);
  });

  test('wiring: index.ts registers the module; the inline handler is gone', () => {
    expect(INDEX_SRC).toMatch(/registerSelectionApproveRoute\(app, db\)/);
    expect(INDEX_SRC).not.toMatch(/app\.post\('\/api\/projects\/:projectId\/selections\/:selectionId\/approve'/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Blocker D — daily-workflow / digest / project-tasks / materials: GC-only
// ═══════════════════════════════════════════════════════════════════════════
describe('Blocker D: daily-workflow / digest / material containment', () => {
  const app = makeApp();
  beforeEach(() => {
    app.routes.clear();
    registerDailyWorkflowRoutes(app as any, db as any);
  });
  const CASES: Array<{ key: string; params?: any; body?: any }> = [
    { key: 'GET /api/projects/:id/daily-workflow', params: { id: 'projA' } },
    { key: 'GET /api/daily-digest' },
    { key: 'PATCH /api/project-tasks/:taskId', params: { taskId: 't1' }, body: { status: 'complete', assignedContactId: 'c-x' } },
    { key: 'GET /api/project-tasks/:taskId/recommend-sub', params: { taskId: 't1' } },
    { key: 'POST /api/material-orders/:id/order', params: { id: 'm1' }, body: { vendorContactId: 'v1', expectedDelivery: FUTURE } },
    { key: 'POST /api/material-orders/:id/delivered', params: { id: 'm1' } },
    { key: 'POST /api/material-orders/:id/delayed', params: { id: 'm1' }, body: { newExpectedDelivery: FUTURE, reason: 'x' } },
    { key: 'GET /api/projects/:id/materials', params: { id: 'projA' } },
  ];

  test('PM (assigned or not), client, sub, designer → 403 on every route; nothing written', async () => {
    const before = snapshot();
    for (const c of CASES) {
      for (const who of ['pmA', 'pmB', 'clientA', 'designerA', 'subA'] as Who[]) {
        const out = await call(app, c.key, makeReq(who, { params: c.params, body: c.body }));
        expect([c.key, who, out.status]).toEqual([c.key, who, 403]);
      }
      const anon = await call(app, c.key, makeReq('anon', { params: c.params, body: c.body }));
      expect([c.key, 'anon', anon.status]).toEqual([c.key, 'anon', 401]);
    }
    expect(snapshot()).toBe(before);
  });

  test('GC and admin pass every gate', async () => {
    for (const c of CASES) {
      for (const who of ['gc', 'admin'] as Who[]) {
        const out = await gatesPass(app, c.key, makeReq(who, { params: c.params, body: c.body }));
        expect([c.key, who, out.passed]).toEqual([c.key, who, true]);
      }
    }
  });

  test('unchanged: GET /:id/tasks (role-filtered) and POST generate-tasks (staff + project) stay registered', async () => {
    expect(app.routes.has('GET /api/projects/:id/tasks')).toBe(true);
    const gen = await gatesPass(app, 'POST /api/projects/:id/generate-tasks', makeReq('pmA', { params: { id: 'projA' } }));
    expect(gen.passed).toBe(true);
    const genB = await gatesPass(app, 'POST /api/projects/:id/generate-tasks', makeReq('pmB', { params: { id: 'projA' } }));
    expect(genB.passed).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Blocker E — no logging of headers / tokens / bodies
// ═══════════════════════════════════════════════════════════════════════════
describe('Blocker E: sensitive logging', () => {
  const SECRETS = ['SECRET_ID_TOKEN_abc123', 'pii-person@private.test', 'gate code 4321', 'Secret Person', '555-9999'];
  let spies: any[] = [];
  beforeEach(() => {
    spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      jest.spyOn(console, m).mockImplementation(() => undefined));
  });
  afterEach(() => { spies.forEach((s) => s.mockRestore()); });
  const logged = () => spies.flatMap((s: any) => (s.mock.calls as unknown[][]).map((args) => {
    try { return JSON.stringify(args); } catch { return String(args); }
  })).join('\n');

  const app = makeApp();
  beforeEach(() => {
    app.routes.clear();
    registerContactCreateRoute(app, db as any);
  });
  const create = (who: Caller, body: any) => call(app, 'POST /api/contacts', makeReq(who, {
    body,
    headers: { authorization: `Bearer ${SECRETS[0]}`, cookie: 'session=SECRET_ID_TOKEN_abc123' },
  }));

  test('contact creation never logs headers, bearer tokens, or body PII (success path)', async () => {
    const out = await create('gc', { name: 'Secret Person', email: 'pii-person@private.test', phone: '555-9999', notes: 'gate code 4321', role: 'sub' });
    expect(out.status).toBe(201);
    expect(out.body).toMatchObject({ name: 'Secret Person', type: 'sub' });
    const text = logged();
    for (const s of SECRETS) expect([s, text.includes(s)]).toEqual([s, false]);
  });

  test('…nor on the validation-error paths', async () => {
    expect((await create('gc', { email: 'pii-person@private.test', notes: 'gate code 4321' })).status).toBe(400);
    expect((await create('gc', 'Secret Person 555-9999' as any)).status).toBe(400);
    const text = logged();
    for (const s of SECRETS) expect([s, text.includes(s)]).toEqual([s, false]);
  });

  test('contact create stays staff-only (client/sub/designer 403)', async () => {
    for (const who of ['clientA', 'subA', 'designerA'] as Who[]) {
      expect([who, (await create(who, { name: 'x' })).status]).toEqual([who, 403]);
    }
  });

  test('wiring: index.ts registers the module and no longer logs request headers', () => {
    expect(INDEX_SRC).toMatch(/registerContactCreateRoute\(app, db\)/);
    expect(INDEX_SRC).not.toMatch(/app\.post\('\/api\/contacts',/);
  });

  // Source sweep: no single-line console.* call in functions/src logs raw
  // request headers, the authorization header, a raw request body, an
  // id token value, or any slice of a secret.
  test('source sweep: no console.* line logs headers / bodies / tokens / secret slices', () => {
    const SRC = resolve(__dirname, '..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === '__tests__' || name === 'lib') continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts')) files.push(p);
      }
    };
    walk(SRC);
    const BAD = [
      /req\.headers\s*[,)]/,                 // whole header object
      /headers\.authorization/i,             // the bearer header value
      /JSON\.stringify\(\s*req\.body/,       // whole body, stringified
      /\breq\.body\s*[,)]/,                  // whole body object
      /\bidToken\s*[,)]/,                    // a raw ID token value
      /[Ss]ecret\w*\.slice\(/,               // any slice of a secret
    ];
    const offenders: string[] = [];
    for (const f of files) {
      readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
        if (!/console\.(log|info|warn|error|debug)\(/.test(line)) return;
        if (BAD.some((re) => re.test(line))) offenders.push(`${f.slice(SRC.length + 1)}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
