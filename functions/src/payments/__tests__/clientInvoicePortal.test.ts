/**
 * Client invoice portal routes — homeowner view of the payments core.
 *
 * Pinned here (each fails if the guard regresses):
 *  1. Owning homeowner lists their invoices with status/balance/due, but
 *     draft/void are hidden and internal fields (Stripe intent id, payment
 *     error, ACH attempt, QBO id, draw period id) never reach them.
 *  2. A homeowner on another project gets 403 and no invoice data — no
 *     cross-project leak — on list, get-one, config, and intent alike.
 *  3. PM/sub/designer are refused by the role gate.
 *  4. GC/admin keep the full record (draft/void + internal fields).
 *  5. ach/config probe returns only {achEnabled, publishableKey}: no secret,
 *     no missing-config names, publishable key only when enabled.
 *  6. ACH intent while unconfigured is a 503 with code
 *     stripe_ach_not_configured; homeowners do not get missing env names,
 *     staff still do. Nothing is recorded as paid.
 */
import { describe, test, expect, jest, afterEach } from '@jest/globals';

// requireProjectAccess reads admin.firestore(); point it at the fake db the
// routes are registered with. The holder is set per test before dispatch.
const dbHolder: { db: any } = { db: null };
jest.mock('firebase-admin', () => ({
  firestore: Object.assign(() => dbHolder.db, {
    FieldValue: {
      serverTimestamp: () => 'TS',
      arrayUnion: (v: any) => ({ __arrayUnion: v }),
    },
    Timestamp: { now: () => 'NOW' },
  }),
}));

import { registerPaymentRoutes } from '../paymentRoutes';

// ── In-memory Firestore fake (path-keyed, with orderBy/where/limit) ────────
function makeDb(seed: Record<string, any> = {}) {
  const store = new Map(Object.entries(seed));
  const docRef = (path: string): any => ({
    id: path.split('/').pop(),
    get: async () => ({
      id: path.split('/').pop(),
      exists: store.has(path),
      data: () => store.get(path),
      ref: docRef(path),
    }),
    create: async (data: any) => {
      if (store.has(path)) throw new Error('already exists');
      store.set(path, data);
    },
    update: async (data: any) => store.set(path, { ...store.get(path), ...data }),
    collection: (n: string) => colRef(`${path}/${n}`),
  });
  const colRef = (path: string, filters: Array<[string, any]> = []): any => ({
    doc: (id: string) => docRef(`${path}/${id}`),
    orderBy: () => colRef(path, filters),
    where: (field: string, _op: string, value: any) =>
      colRef(path, [...filters, [field, value]]),
    limit: () => colRef(path, filters),
    get: async () => {
      const docs = Array.from(store.entries())
        .filter(([p]) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/'))
        .filter(([, d]) => filters.every(([f, v]) => d?.[f] === v))
        .map(([p, d]) => ({ id: p.split('/').pop(), exists: true, data: () => d, ref: docRef(p) }));
      return { docs, empty: docs.length === 0, size: docs.length };
    },
  });
  return {
    store,
    collection: (n: string) => colRef(n),
    runTransaction: async (fn: any) =>
      fn({
        get: async (ref: any) => ref.get(),
        create: async (ref: any, data: any) => ref.create(data),
        update: async (ref: any, data: any) => ref.update(data),
      }),
  } as any;
}

// ── Tiny express fake: capture routes, run the middleware chain ────────────
function makeApp(db: any) {
  dbHolder.db = db;
  const routes: Array<{ method: string; path: string; handlers: any[] }> = [];
  const app: any = {
    get: (path: string, ...handlers: any[]) => routes.push({ method: 'GET', path, handlers }),
    post: (path: string, ...handlers: any[]) => routes.push({ method: 'POST', path, handlers }),
  };
  registerPaymentRoutes(app, db);
  return routes;
}

async function dispatch(
  routes: any[],
  method: string,
  path: string,
  user: { uid: string; role: string },
  body: any = {},
) {
  // Match route pattern segments (:param) against the concrete path.
  const route = routes.find((r) => {
    if (r.method !== method) return false;
    const pat = r.path.split('/');
    const seg = path.split('/');
    return pat.length === seg.length &&
      pat.every((p: string, i: number) => p.startsWith(':') || p === seg[i]);
  });
  if (!route) throw new Error(`no route ${method} ${path}`);
  const params: Record<string, string> = {};
  route.path.split('/').forEach((p: string, i: number) => {
    if (p.startsWith(':')) params[p.slice(1)] = path.split('/')[i];
  });
  const req: any = {
    params,
    body,
    query: {},
    user: { uid: user.uid },
    userProfile: { role: user.role },
  };
  // Middleware calls next() without awaiting it (express style), so
  // completion is signalled by res.json, not by the chain promise.
  let done!: () => void;
  const finished = new Promise<void>((resolve) => { done = resolve; });
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: any) { this.body = payload; done(); return this; },
  };
  let idx = 0;
  const next = () => {
    const handler = route.handlers[idx++];
    if (handler) {
      const out = handler(req, res, next);
      if (out?.catch) out.catch(done);
    } else {
      done();
    }
  };
  next();
  await finished;
  return res;
}

const INVOICE = {
  projectId: 'p1',
  projectName: 'Gardanier',
  drawPeriodId: 'p1-2026-12-A',
  drawNumber: 8,
  periodLabel: 'December 1–15, 2026',
  status: 'sent',
  currency: 'usd',
  amountDueCents: 25764682,
  amountPaidCents: 1000000,
  balanceCents: 24764682,
  dueDate: '2999-01-01',
  sentAt: null,
  paidAt: null,
  voidedAt: null,
  achStatus: 'none',
  achAttempt: 2,
  lastStripePaymentIntentId: 'pi_secret_internal',
  lastPaymentError: 'internal bank error detail',
  qboInvoiceId: 'qbo-123',
  createdAt: null,
  updatedAt: null,
};

function seedDb() {
  return makeDb({
    'projects/p1': { name: 'Gardanier', clientUid: 'homeowner-1' },
    'projects/p2': { name: 'Other Home', clientUid: 'homeowner-2' },
    'projects/p1/clientInvoices/inv-a': { ...INVOICE },
    'projects/p1/clientInvoices/inv-draft': {
      ...INVOICE, drawNumber: 9, status: 'draft', balanceCents: 500,
    },
    'projects/p1/clientInvoices/inv-void': {
      ...INVOICE, drawNumber: 7, status: 'void', balanceCents: 0,
    },
    'projects/p2/clientInvoices/inv-other': {
      ...INVOICE, projectId: 'p2', drawNumber: 3,
    },
    'users/homeowner-1': {},
    'users/homeowner-2': {},
  });
}

const OWNER = { uid: 'homeowner-1', role: 'client' };
const OTHER_CLIENT = { uid: 'homeowner-2', role: 'client' };
const GC = { uid: 'gc-1', role: 'gc' };

const STRIPE_ENV = [
  'STRIPE_ACH_ENABLED', 'STRIPE_SECRET_KEY',
  'STRIPE_PUBLISHABLE_KEY', 'STRIPE_WEBHOOK_SECRET',
];
afterEach(() => {
  for (const k of STRIPE_ENV) delete process.env[k];
});

describe('homeowner invoice list', () => {
  test('owning homeowner sees status/balance/due; draft/void + internals hidden', async () => {
    const routes = makeApp(seedDb());
    const res = await dispatch(routes, 'GET', '/api/projects/p1/client-invoices', OWNER);
    expect(res.statusCode).toBe(200);
    expect(res.body).toHaveLength(1);
    const inv = res.body[0];
    expect(inv).toMatchObject({
      id: 'inv-a',
      projectId: 'p1',
      drawNumber: 8,
      status: 'sent',
      effectiveStatus: 'sent',
      amountDueCents: 25764682,
      amountPaidCents: 1000000,
      balanceCents: 24764682,
      dueDate: '2999-01-01',
    });
    for (const leaked of [
      'lastStripePaymentIntentId', 'lastPaymentError', 'achAttempt',
      'qboInvoiceId', 'drawPeriodId', 'projectName', 'voidedAt',
    ]) {
      expect(inv).not.toHaveProperty(leaked);
    }
    expect(JSON.stringify(res.body)).not.toContain('pi_secret_internal');
  });

  test('homeowner on another project gets 403 and no data', async () => {
    const routes = makeApp(seedDb());
    const res = await dispatch(routes, 'GET', '/api/projects/p1/client-invoices', OTHER_CLIENT);
    expect(res.statusCode).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain('25764682');
    const one = await dispatch(
      routes, 'GET', '/api/projects/p1/client-invoices/inv-a', OTHER_CLIENT,
    );
    expect(one.statusCode).toBe(403);
    expect(JSON.stringify(one.body)).not.toContain('balanceCents');
  });

  test('PM, sub, designer, and unexpected roles are refused', async () => {
    const routes = makeApp(seedDb());
    // Unexpected/empty roles never reach the handler (403 at the role
    // gate); isHomeowner's fail-closed DTO is the second layer if the
    // gate ever changes. requireRole normalizes staff to exactly
    // 'admin'/'gc', so fail-closed cannot demote real staff.
    for (const role of ['projectManager', 'sub', 'designer', 'vendor', '']) {
      const res = await dispatch(
        routes, 'GET', '/api/projects/p1/client-invoices', { uid: 'x-1', role },
      );
      expect(res.statusCode).toBe(403);
    }
  });

  test('draft/void get-one is 404 for homeowner, full record for GC', async () => {
    const routes = makeApp(seedDb());
    for (const id of ['inv-draft', 'inv-void']) {
      const res = await dispatch(
        routes, 'GET', `/api/projects/p1/client-invoices/${id}`, OWNER,
      );
      expect(res.statusCode).toBe(404);
    }
    const gcList = await dispatch(routes, 'GET', '/api/projects/p1/client-invoices', GC);
    expect(gcList.statusCode).toBe(200);
    expect(gcList.body).toHaveLength(3);
    expect(gcList.body[0]).toHaveProperty('lastStripePaymentIntentId');
  });
});

describe('ach/config probe', () => {
  test('unconfigured: achEnabled false, no key, no missing names', async () => {
    const routes = makeApp(seedDb());
    const res = await dispatch(
      routes, 'GET', '/api/projects/p1/client-invoices/ach/config', OWNER,
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ achEnabled: false, publishableKey: null });
    expect(JSON.stringify(res.body)).not.toContain('STRIPE_');
  });

  test('test mode: homeowner probe stays off (fake money must not pay real invoices); staff probe on', async () => {
    process.env.STRIPE_ACH_ENABLED = 'true';
    process.env.STRIPE_SECRET_KEY = 'sk_test_never_leak';
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_public';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_never_leak';
    const routes = makeApp(seedDb());
    const res = await dispatch(
      routes, 'GET', '/api/projects/p1/client-invoices/ach/config', OWNER,
    );
    expect(res.body).toEqual({ achEnabled: false, publishableKey: null });
    const staff = await dispatch(
      routes, 'GET', '/api/projects/p1/client-invoices/ach/config', GC,
    );
    expect(staff.body).toEqual({ achEnabled: true, publishableKey: 'pk_test_public' });
    expect(JSON.stringify(staff.body)).not.toContain('sk_test');
    expect(JSON.stringify(staff.body)).not.toContain('whsec_');
    // Live mode is what turns the homeowner button on.
    process.env.STRIPE_SECRET_KEY = 'sk_live_never_leak';
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_live_public';
    const live = await dispatch(
      routes, 'GET', '/api/projects/p1/client-invoices/ach/config', OWNER,
    );
    expect(live.body).toEqual({ achEnabled: true, publishableKey: 'pk_live_public' });
  });

  test('other project homeowner cannot probe config', async () => {
    const routes = makeApp(seedDb());
    const res = await dispatch(
      routes, 'GET', '/api/projects/p1/client-invoices/ach/config', OTHER_CLIENT,
    );
    expect(res.statusCode).toBe(403);
  });
});

describe('ach/payment-intent while unconfigured', () => {
  test('homeowner gets 503 code without env names; nothing recorded paid', async () => {
    const db = seedDb();
    const routes = makeApp(db);
    const res = await dispatch(
      routes, 'POST',
      '/api/projects/p1/client-invoices/inv-a/ach/payment-intent', OWNER,
    );
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe('stripe_ach_not_configured');
    expect(res.body).not.toHaveProperty('missing');
    expect(JSON.stringify(res.body)).not.toContain('STRIPE_');
    const stored = db.store.get('projects/p1/clientInvoices/inv-a');
    expect(stored.amountPaidCents).toBe(1000000);
    expect(stored.status).toBe('sent');
  });

  test('staff still get missing config names on 503', async () => {
    const routes = makeApp(seedDb());
    const res = await dispatch(
      routes, 'POST',
      '/api/projects/p1/client-invoices/inv-a/ach/payment-intent', GC,
    );
    expect(res.statusCode).toBe(503);
    expect(res.body.missing).toContain('STRIPE_ACH_ENABLED');
  });

  test('draft invoice intent: 404 homeowner / 409 staff once ACH configured (live)', async () => {
    process.env.STRIPE_ACH_ENABLED = 'true';
    process.env.STRIPE_SECRET_KEY = 'sk_live_x';
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_live_x';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_x';
    const routes = makeApp(seedDb());
    const owner = await dispatch(
      routes, 'POST',
      '/api/projects/p1/client-invoices/inv-draft/ach/payment-intent', OWNER,
    );
    expect(owner.statusCode).toBe(404);
    const gc = await dispatch(
      routes, 'POST',
      '/api/projects/p1/client-invoices/inv-draft/ach/payment-intent', GC,
    );
    expect(gc.statusCode).toBe(409);
    expect(gc.body.code).toBe('draft');
    // Void is hidden the same way.
    const voidOwner = await dispatch(
      routes, 'POST',
      '/api/projects/p1/client-invoices/inv-void/ach/payment-intent', OWNER,
    );
    expect(voidOwner.statusCode).toBe(404);
    const voidGc = await dispatch(
      routes, 'POST',
      '/api/projects/p1/client-invoices/inv-void/ach/payment-intent', GC,
    );
    expect(voidGc.statusCode).toBe(409);
    expect(voidGc.body.code).toBe('void');
  });

  test('other project homeowner cannot start an intent', async () => {
    const routes = makeApp(seedDb());
    const res = await dispatch(
      routes, 'POST',
      '/api/projects/p1/client-invoices/inv-a/ach/payment-intent', OTHER_CLIENT,
    );
    expect(res.statusCode).toBe(403);
  });
});

describe('stripe/ach/checklist (staff only)', () => {
  test('gc gets checklist with no secret values; client/PM/sub/designer get 403', async () => {
    process.env.STRIPE_ACH_ENABLED = 'true';
    process.env.STRIPE_SECRET_KEY = 'sk_test_never_leak';
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_public';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_never_leak';
    const routes = makeApp(seedDb());
    const gc = await dispatch(routes, 'GET', '/api/stripe/ach/checklist', GC);
    expect(gc.statusCode).toBe(200);
    expect(gc.body).toMatchObject({ enabled: true, mode: 'test' });
    expect(Array.isArray(gc.body.items)).toBe(true);
    const json = JSON.stringify(gc.body);
    expect(json).not.toContain('never_leak');
    expect(json).not.toContain('pk_test_public');
    for (const role of ['client', 'projectManager', 'sub', 'designer', 'pending_gc']) {
      const res = await dispatch(
        routes, 'GET', '/api/stripe/ach/checklist', { uid: 'u1', role },
      );
      expect(res.statusCode).toBe(403);
    }
  });
});

describe('test mode homeowner intent (direct call)', () => {
  test('homeowner POST payment-intent in test mode gets 503, nothing starts', async () => {
    process.env.STRIPE_ACH_ENABLED = 'true';
    process.env.STRIPE_SECRET_KEY = 'sk_test_x';
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_x';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_x';
    const db = seedDb();
    const routes = makeApp(db);
    const res = await dispatch(
      routes, 'POST',
      '/api/projects/p1/client-invoices/inv-a/ach/payment-intent', OWNER,
    );
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe('stripe_ach_not_configured');
    expect(JSON.stringify(res.body)).not.toContain('STRIPE_');
    const stored = db.store.get('projects/p1/clientInvoices/inv-a');
    expect(stored.status).toBe('sent');
    // Seeded intent id unchanged: no new PaymentIntent was started.
    expect(stored.lastStripePaymentIntentId).toBe('pi_secret_internal');
  });
});
