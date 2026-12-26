/**
 * Bid-token endpoint security regression tests (SKY-003 round 10, F1).
 *
 * Tests GET /api/bid-requests/by-token/:token
 * (functions/src/bids/bidTokenEndpoint.ts) with a fake Express app and
 * an in-memory fake Firestore — no emulator, no network, no live
 * Firebase. firebase-admin is mocked; Timestamp.now() is pinned to a
 * fixed instant (2026-12-10) so expiry assertions are deterministic.
 *
 * What is pinned here (each test fails if the guard regresses):
 *  1. A token with a valid FUTURE expiry resolves (tokenExpired false)
 *     and marks the vendor 'viewed'.
 *  2. A token with a valid PAST expiry still resolves with
 *     tokenExpired: true (existing behavior — BidRespond renders the
 *     "invitation has expired" card).
 *  3. A token with NO expiresAt does NOT resolve — 410 Gone (the old
 *     check treated a missing expiry as live, so legacy no-expiry
 *     tokens were non-expiring invitations).
 *  4. A token with a MALFORMED expiresAt does NOT resolve — 410 Gone
 *     (the old check threw on a non-Timestamp expiry and became a 500).
 *  5. A token with a NUMERIC (epoch-millis) expiry resolves — the
 *     shared parser evaluates every stored form, not just Timestamps.
 *  6. An unknown token is 404; a malformed (short) token is 400.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerBidTokenEndpoint } from '../bidTokenEndpoint';

// Fixed "now" for deterministic expiry assertions: 2026-12-10 12:00 UTC.
const NOW_MS = Date.parse('2026-12-10T12:00:00Z');

jest.mock('firebase-admin', () => {
  return {
    auth: () => ({ verifyIdToken: jest.fn() }),
    firestore: {
      FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
      Timestamp: {
        now: () => ({ toMillis: () => NOW_MS }),
        fromDate: (d: Date) => ({ toMillis: () => d.getTime() }),
      },
    },
    storage: () => ({
      bucket: () => ({
        file: () => ({
          getSignedUrl: async () => ['https://signed.example/plan.pdf'],
        }),
      }),
    }),
  };
});

type Handler = (req: any, res: any) => Promise<any>;

function makeApp() {
  const routes = new Map<string, Handler>();
  return {
    routes,
    get: (path: string, handler: Handler) => {
      routes.set(path, handler);
    },
  };
}

function makeReqRes(params: any) {
  const req: any = { params, headers: {}, body: {} };
  let statusCode = 200;
  let payload: any;
  const res: any = {
    status: (code: number) => {
      statusCode = code;
      return res;
    },
    json: (data: any) => {
      payload = data;
      return res;
    },
    _get: () => ({ statusCode, payload }),
  };
  return { req, res };
}

/** In-memory fake Firestore: path-keyed store + doc/collection chaining. */
function makeDb(seedDocs: Record<string, any> = {}) {
  const store = new Map<string, any>();
  for (const [path, data] of Object.entries(seedDocs)) store.set(path, data);
  const docRef = (path: string) => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return {
        id: path.split('/').pop() as string,
        exists: data !== undefined,
        data: () => data,
        ref: docRef(path),
      };
    },
    set: async (data: any, _opts?: any) => {
      store.set(path, { ...(store.get(path) || {}), ...data });
    },
    update: async (data: any) => {
      store.set(path, { ...(store.get(path) || {}), ...data });
    },
    delete: async () => { store.delete(path); },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const collectionRef = (path: string) => ({
    doc: (id?: string) => docRef(id ? `${path}/${id}` : `${path}/new-doc-id`),
  });
  return {
    store,
    collection: (name: string) => collectionRef(name),
    runTransaction: async (fn: any) => fn({
      get: (ref: any) => ref.get(),
      set: (ref: any, data: any) => { store.set(ref.path, data); },
      update: (ref: any, data: any) => { store.set(ref.path, { ...store.get(ref.path), ...data }); },
      delete: (ref: any) => { store.delete(ref.path); },
    }),
  };
}

const tokenDoc = (expiresAt: any, token?: string) => ({
  ...(token ? { token } : {}),
  projectId: 'proj-1',
  bidRequestId: 'br-1',
  vendorIndex: 0,
  ...(expiresAt === undefined ? {} : { expiresAt }),
});

const bidRequestDoc = {
  trade: 'Electrical',
  type: 'general',
  stage: 'bidding',
  scope: 'Wire the house',
  dueByDate: { toDate: () => new Date('2026-12-20T00:00:00Z') },
  plans: [],
  attachedSelectionIds: [],
  vendors: [
    {
      vendorName: 'Sub One',
      email: 'sub@test.local',
      contactId: 'contact-1',
      bidStatus: 'pending',
    },
  ],
};

const defaultSeedDocs: Record<string, any> = {
  'bidInviteTokens/token-future-1234567890': tokenDoc({ toMillis: () => Date.parse('2027-06-01T00:00:00Z') }, 'token-future-1234567890'),
  'bidInviteTokens/token-expired-123456789': tokenDoc({ toMillis: () => Date.parse('2026-01-01T00:00:00Z') }, 'token-expired-123456789'),
  'bidInviteTokens/token-no-expiry-12345678': tokenDoc(undefined, 'token-no-expiry-12345678'),
  'bidInviteTokens/token-malformed-1234567': tokenDoc('not-a-date', 'token-malformed-1234567'),
  'bidInviteTokens/token-number-1234567890': tokenDoc(Date.parse('2027-06-01T00:00:00Z'), 'token-number-1234567890'),
  'projects/proj-1/bidRequests/br-1': bidRequestDoc,
  'projects/proj-1': { name: 'Test Project' },
};

function setup(seedDocs: Record<string, any> = defaultSeedDocs) {
  const app = makeApp();
  const db = makeDb(seedDocs);
  registerBidTokenEndpoint(app as any, db as any);
  const handler = app.routes.get('/api/bid-requests/by-token/:token') as Handler;
  return { db, handler };
}

describe('GET /api/bid-requests/by-token/:token', () => {
  test('valid future expiry resolves with tokenExpired false (SKY-003 round 10, F1)', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ token: 'token-future-1234567890' });
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.tokenExpired).toBe(false);
    expect(out.payload.bidRequestId).toBe('br-1');
    expect(out.payload.vendor.vendorName).toBe('Sub One');
    // First view marks the vendor 'viewed'.
    const br = db.store.get('projects/proj-1/bidRequests/br-1');
    expect(br.vendors[0].bidStatus).toBe('viewed');
  });

  test('valid past expiry resolves with tokenExpired true (SKY-003 round 10, F1)', async () => {
    // Existing behavior preserved: the context carries tokenExpired
    // and BidRespond renders the "invitation has expired" card.
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ token: 'token-expired-123456789' });
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.tokenExpired).toBe(true);
    expect(out.payload.bidRequestId).toBe('br-1');
    // An expired token does NOT mark the vendor viewed.
    const br = db.store.get('projects/proj-1/bidRequests/br-1');
    expect(br.vendors[0].bidStatus).toBe('pending');
  });

  test('token with NO expiresAt is 410 Gone (SKY-003 round 10, F1)', async () => {
    const { handler } = setup();
    const { req, res } = makeReqRes({ token: 'token-no-expiry-12345678' });
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(410);
    expect(out.payload.error).toMatch(/no valid expiry/i);
  });

  test('token with a MALFORMED expiresAt is 410 Gone, not 500 (SKY-003 round 10, F1)', async () => {
    const { handler } = setup();
    const { req, res } = makeReqRes({ token: 'token-malformed-1234567' });
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(410);
    expect(out.payload.error).toMatch(/no valid expiry/i);
  });

  test('token with a NUMERIC expiry resolves (SKY-003 round 10, F1)', async () => {
    const { handler } = setup();
    const { req, res } = makeReqRes({ token: 'token-number-1234567890' });
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.tokenExpired).toBe(false);
  });

  test('unknown token is 404', async () => {
    const { handler } = setup();
    const { req, res } = makeReqRes({ token: 'token-unknown-123456789' });
    await handler(req, res);
    expect(res._get().statusCode).toBe(404);
  });

  test('Wave34: hashed lookup doc resolves; legacy plaintext migrates on use', async () => {
    const { createHash } = require('crypto');
    const hashedToken = 'hashed-token-1234567890';
    const h = createHash('sha256').update(hashedToken).digest('hex');
    const seed = {
      ...defaultSeedDocs,
      [`bidInviteTokens/${h}`]: { ...tokenDoc({ toMillis: () => Date.parse('2027-06-01T00:00:00Z') }), tokenHash: h },
      'bidInviteTokens/legacy-token-123456789': { ...tokenDoc({ toMillis: () => Date.parse('2027-06-01T00:00:00Z') }), token: 'legacy-token-123456789' },
    };
    const { db, handler } = setup(seed);
    const r1 = makeReqRes({ token: hashedToken });
    await handler(r1.req, r1.res);
    expect(r1.res._get().statusCode).toBe(200);
    // Legacy link still works once, then plaintext doc is gone and the
    // hashed doc (no token field) carries the invitation.
    const r2 = makeReqRes({ token: 'legacy-token-123456789' });
    await handler(r2.req, r2.res);
    expect(r2.res._get().statusCode).toBe(200);
    expect(db.store.has('bidInviteTokens/legacy-token-123456789')).toBe(false);
    const lh = createHash('sha256').update('legacy-token-123456789').digest('hex');
    const migrated = db.store.get(`bidInviteTokens/${lh}`);
    expect(migrated).toBeDefined();
    expect(migrated.token).toBeUndefined();
    expect(migrated.tokenHash).toBe(lh);
    // Second use resolves via the hashed doc.
    const r3 = makeReqRes({ token: 'legacy-token-123456789' });
    await handler(r3.req, r3.res);
    expect(r3.res._get().statusCode).toBe(200);
  });

  test('expired/no-expiry/revoked legacy tokens are NOT migrated', async () => {
    const { createHash } = require('crypto');
    const seed = { ...defaultSeedDocs,
      'bidInviteTokens/revoked-token-12345678': { ...tokenDoc({ toMillis: () => Date.parse('2027-06-01T00:00:00Z') }, 'revoked-token-12345678'), status: 'revoked' } };
    const { db, handler } = setup(seed);
    for (const t of ['token-expired-123456789','token-no-expiry-12345678','revoked-token-12345678']) {
      const r = makeReqRes({ token: t }); await handler(r.req, r.res);
      const h = createHash('sha256').update(t).digest('hex');
      expect(db.store.has(`bidInviteTokens/${h}`)).toBe(false);
      expect(db.store.has(`bidInviteTokens/${t}`)).toBe(true);
    }
    const r = makeReqRes({ token: 'revoked-token-12345678' }); await handler(r.req, r.res);
    expect(r.res._get().statusCode).toBe(404);
  });

  test('Wave35: leaked hash (doc id) is NOT redeemable as a token', async () => {
    const { createHash } = require('crypto');
    const real = 'real-token-1234567890abc';
    const h = createHash('sha256').update(real).digest('hex');
    const seed = { ...defaultSeedDocs,
      [`bidInviteTokens/${h}`]: { ...tokenDoc({ toMillis: () => Date.parse('2027-06-01T00:00:00Z') }), tokenHash: h } };
    const { handler } = setup(seed);
    const r = makeReqRes({ token: h });
    await handler(r.req, r.res);
    expect(r.res._get().statusCode).toBe(404);
    const ok = makeReqRes({ token: real });
    await handler(ok.req, ok.res);
    expect(ok.res._get().statusCode).toBe(200);
    const dbl = makeReqRes({ token: createHash('sha256').update(h).digest('hex') });
    await handler(dbl.req, dbl.res);
    expect(dbl.res._get().statusCode).toBe(404);
  });

  test('Wave36: revoked hashed doc cannot be bypassed via legacy plaintext doc', async () => {
    const { createHash } = require('crypto');
    const real = 'legacy-token-1234567890ab';
    const h = createHash('sha256').update(real).digest('hex');
    const future = { toMillis: () => Date.parse('2027-06-01T00:00:00Z') };
    const seed = { ...defaultSeedDocs,
      [`bidInviteTokens/${real}`]: tokenDoc(future, real),
      [`bidInviteTokens/${h}`]: { ...tokenDoc(future), tokenHash: h, status: 'revoked' } };
    const { handler } = setup(seed);
    const r = makeReqRes({ token: real });
    await handler(r.req, r.res);
    expect(r.res._get().statusCode).toBe(404);
  });

  test('Wave37: expired token returns stub only — no scope/plans/selections', async () => {
    const { handler } = setup();
    const r = makeReqRes({ token: 'token-expired-123456789' });
    await handler(r.req, r.res);
    const out = r.res._get();
    expect(out.payload.tokenExpired).toBe(true);
    expect(out.payload.plans).toBeUndefined();
    expect(out.payload.scope).toBeUndefined();
    expect(out.payload.selections).toBeUndefined();
  });

  test('malformed (short) token is 400', async () => {
    const { handler } = setup();
    const { req, res } = makeReqRes({ token: 'short' });
    await handler(req, res);
    expect(res._get().statusCode).toBe(400);
  });

  test('while bid writes are suspended the invitation still serves but the viewed flip is skipped (SKY-003 round 13, Fix 4)', async () => {
    // The viewed flip is a WRITE to the bid request's vendors[] — during
    // the migration window it could be lost when the migration rebuilds
    // vendors[]. The GET itself is a read, so it still serves the
    // invitation (200, tokenExpired false); only the flip is skipped.
    // A skipped flip is harmless — the next unsuspended view flips it.
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'system/maintenance': { bidsWriteSuspended: true },
    });
    const { req, res } = makeReqRes({ token: 'token-future-1234567890' });
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.tokenExpired).toBe(false);
    const br = db.store.get('projects/proj-1/bidRequests/br-1');
    expect(br.vendors[0].bidStatus).toBe('pending');
  });

  test('the 404 and 410 warnings never log the full bearer token (SKY-003 round 11, small item)', async () => {
    // The token IS the auth for this view — printing it would write a
    // bearer capability into Cloud Function logs. Both warns must log
    // only the redacted fingerprint (first/last 4 chars + length).
    const warns: string[] = [];
    const spy = jest.spyOn(console, 'warn').mockImplementation((...args: any[]) => {
      warns.push(args.map(String).join(' '));
    });
    try {
      const { handler } = setup();
      const unknownToken = 'token-unknown-123456789';
      const r1 = makeReqRes({ token: unknownToken });
      await handler(r1.req, r1.res);
      expect(r1.res._get().statusCode).toBe(404);
      const noExpiryToken = 'token-no-expiry-12345678';
      const r2 = makeReqRes({ token: noExpiryToken });
      await handler(r2.req, r2.res);
      expect(r2.res._get().statusCode).toBe(410);
      expect(warns.some(w => w.includes(unknownToken))).toBe(false);
      expect(warns.some(w => w.includes(noExpiryToken))).toBe(false);
      // The fingerprint IS logged (diagnosability preserved).
      expect(warns.some(w => w.includes('toke') && w.includes('…'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
