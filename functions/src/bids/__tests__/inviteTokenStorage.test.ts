/**
 * Invite-token storage regression tests (SKY-003 round 13, Fix 6).
 *
 * The twelfth review flagged a potential P1: the send route persisted
 * augmented vendor entries WITH their inviteToken on the bidRequest
 * document, and the bid-request read rule permits authorized
 * subcontractors to read the whole document — Firestore rules are
 * document-level, so any invited sub could read every other vendor's
 * bearer token. Investigation against the actual code CONFIRMED the
 * exposure: sendBidRequestRoute persisted `vendors: augmentedVendors`
 * (tokens included), the read rule grants invited subs the whole doc,
 * and the token IS the auth for the public magic-link endpoint (no
 * auth required). A stolen token lets another sub resolve the victim's
 * invitation and flip their bidStatus to 'viewed'; submitting AS the
 * victim is still blocked by the submit route's authorization check
 * (caller-supplied vendorIndex is a resolution hint only), and the
 * token endpoint returns only the victim's own vendor slice — so the
 * confirmed blast radius is invitation-viewing + viewed-state
 * falsification, not bid impersonation. It is fixed anyway: a bearer
 * capability for another vendor has no business in a document that
 * vendor's competitors can read.
 *
 * Tests POST /api/bid-requests/send, POST /api/bid-packages/dispatch,
 * and POST /api/bid-requests/delete with a fake Express app and an
 * in-memory fake Firestore — no emulator, no network, no live Firebase.
 * firebase-admin, resend, twilio, and the notification helpers are
 * mocked. RESEND_API_KEY / Twilio env are unset in this process, so no
 * email or SMS is attempted.
 *
 * What is pinned here (each test fails if the guard regresses):
 *  1. Send: the persisted bidRequest doc's vendors[] rows carry NO
 *     inviteToken and NO inviteTokenExpiresAt, while the
 *     bidInviteTokens lookup docs ARE written (one per vendor, with
 *     the token + projectId + bidRequestId + vendorIndex + expiry)
 *     and the API response's vendorLinks DO carry the tokens + magic
 *     links for the GC caller.
 *  2. Dispatch: a resend mints fresh tokens in memory + lookup docs
 *     but NEVER writes them back onto the stored vendors[] rows —
 *     the rows stay token-free after dispatch.
 *  3. Delete: token lookup docs are cleaned up by querying
 *     bidInviteTokens by bidRequestId — even when the stored
 *     vendors[] rows carry no tokens at all (the old cleanup read
 *     the tokens off the rows and silently orphaned the lookup docs
 *     whenever a row had lost its token).
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerBidRequestRoute } from '../sendBidRequestRoute';
import { registerBidPackageDispatchRoute } from '../bidPackageDispatchRoute';
import { registerDeleteBidRequestRoute } from '../deleteBidRequestRoute';

// --- firebase-admin mock ---
jest.mock('firebase-admin', () => {
  const verifyIdToken = jest.fn(async (_token: string) => ({
    auth_time: 1796582401,
    uid: 'gc-uid-1',
    email: 'gc@skyelinehomes.com',
    email_verified: true,
  }));
  (globalThis as any).__mockAdmin = { verifyIdToken };
  return {
    auth: () => ({ verifyIdToken }),
    firestore: {
      FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
      Timestamp: {
        now: () => 'NOW',
        fromMillis: (ms: number) => ms,
        fromDate: (d: Date) => d,
      },
    },
  };
});

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: jest.fn(async () => ({ error: null })) },
  })),
}));

jest.mock('twilio', () => jest.fn(() => ({
  messages: { create: jest.fn(async () => ({})) },
})));

jest.mock('../../notifications/fireTrigger', () => ({
  fireTrigger: jest.fn(async () => undefined),
  loadFlowFor: jest.fn(async () => ({
    enabled: true,
    steps: [{ channels: { email: true, sms: false } }],
  })),
  renderTemplate: jest.fn((tpl: string) => tpl),
}));

jest.mock('../../notifications/sms', () => ({
  toE164: jest.fn((p: string) => p),
  isSmsOptedOut: jest.fn(async () => false),
}));

type Handler = (req: any, res: any) => Promise<any>;

function makeApp() {
  const routes = new Map<string, Handler>();
  return {
    routes,
    post: (path: string, handler: Handler) => {
      routes.set(path, handler);
    },
  };
}

function makeReqRes(body: any, authHeader?: string) {
  const res: any = {
    statusCode: 200,
    payload: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.payload = payload;
      return this;
    },
  };
  res._get = () => ({ statusCode: res.statusCode, payload: res.payload });
  return {
    req: { body, headers: authHeader ? { authorization: authHeader } : {}, params: {} },
    res,
  };
}

/** In-memory fake Firestore: path-keyed store + add/set/update/where/batch. */
function makeDb(seedDocs: Record<string, any> = {}) {
  const store = new Map<string, any>();
  for (const [path, data] of Object.entries(seedDocs)) store.set(path, data);
  const docRef = (path: string) => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return { id: path.split('/').pop() as string, exists: data !== undefined, data: () => data };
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
    add: async (data: any) => {
      const id = `auto-${store.size}`;
      store.set(`${path}/${id}`, data);
      return { id };
    },
    where: (field: string, _op: string, value: unknown) => {
      const conditions: [string, unknown][] = [[field, value]];
      const query: any = {
        where: (f: string, _o: string, v: unknown) => {
          conditions.push([f, v]);
          return query;
        },
        limit: (_n: number) => query,
        get: async () => {
          const docs: { id: string; data: () => any; ref: any }[] = [];
          for (const [key, data] of store.entries()) {
            if (!key.startsWith(`${path}/`) || key.slice(path.length + 1).includes('/')) continue;
            if (conditions.every(([f, v]) => (data as any)?.[f] === v)) {
              docs.push({ id: key.slice(path.length + 1), data: () => data, ref: docRef(key) });
            }
          }
          return { docs, empty: docs.length === 0 };
        },
      };
      return query;
    },
    get: async () => {
      const docs: { id: string; data: () => any; ref: any }[] = [];
      for (const [key, data] of store.entries()) {
        if (!key.startsWith(`${path}/`) || key.slice(path.length + 1).includes('/')) continue;
        docs.push({ id: key.slice(path.length + 1), data: () => data, ref: docRef(key) });
      }
      return { docs, empty: docs.length === 0 };
    },
  });
  return {
    store,
    collection: (name: string) => collectionRef(name),
    runTransaction: async (fn: any) => fn({
      get: (ref: any) => ref.get(),
      set: (ref: any, data: any) => { store.set(ref.path, data); },
      delete: (ref: any) => { store.delete(ref.path); },
    }),
    batch: () => {
      const staged: { op: 'delete'; ref: any }[] = [];
      return {
        delete: (ref: any) => {
          staged.push({ op: 'delete', ref });
        },
        commit: async () => {
          for (const { ref } of staged) store.delete(ref.path);
        },
      };
    },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('invite tokens are never stored on bidRequest documents (SKY-003 round 13, Fix 6)', () => {
  test('send persists token-free vendors[] while writing lookup docs + response links', async () => {
    const db = makeDb({
      'users/gc-uid-1': { role: 'gc', email: 'gc@skyelinehomes.com' },
    });
    const app = makeApp();
    registerBidRequestRoute(app as any, db as any);
    const handler = app.routes.get('/api/bid-requests/send') as Handler;
    const { req, res } = makeReqRes(
      {
        projectId: 'proj-1',
        projectName: 'Test Project',
        type: 'general',
        trade: 'Electrical',
        stage: 'rough',
        vendors: [
          { contactId: 'c1', vendorName: 'Sub One', email: 'one@test.local' },
          { contactId: 'c2', vendorName: 'Sub Two', email: 'two@test.local' },
        ],
        skipDispatch: true,
        requesterName: 'GC',
        dueDays: 7,
      },
      'Bearer <redacted>',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    const bidRequestId = out.payload.bidRequestId as string;
    expect(bidRequestId).toBeTruthy();

    // The persisted doc's vendors[] rows carry NO bearer token.
    const persisted = db.store.get(`projects/proj-1/bidRequests/${bidRequestId}`) as any;
    expect(persisted).toBeDefined();
    expect(persisted.vendors).toHaveLength(2);
    for (const row of persisted.vendors) {
      expect(row.inviteToken).toBeUndefined();
      expect(row.inviteTokenExpiresAt).toBeUndefined();
      expect(row.bidStatus).toBe('pending');
    }
    expect(persisted.vendors[0].vendorName).toBe('Sub One');
    expect(persisted.vendors[1].email).toBe('two@test.local');

    // Wave34 hash-at-rest: lookup docs exist, keyed by sha256(token),
    // carrying NO plaintext token (doc id or field).
    const { createHash } = require('crypto');
    const tokenDocs = [...db.store.entries()].filter(([k]) => k.startsWith('bidInviteTokens/'));
    expect(tokenDocs).toHaveLength(2);
    for (const [key, doc] of tokenDocs) {
      expect(doc.token).toBeUndefined();
      expect(doc.tokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect(key).toBe(`bidInviteTokens/${doc.tokenHash}`);
      expect(doc.projectId).toBe('proj-1');
      expect(doc.bidRequestId).toBe(bidRequestId);
      expect(doc.expiresAt).toBeDefined();
    }
    expect(new Set(tokenDocs.map(([, d]) => (d as any).tokenHash)).size).toBe(2);
    // Each response token hashes to exactly one stored lookup doc, and
    // no plaintext token appears in any stored doc.
    const storedJson = JSON.stringify([...db.store.values()]);
    for (const link of out.payload.vendorLinks) {
      const h = createHash('sha256').update(link.inviteToken).digest('hex');
      expect(db.store.has(`bidInviteTokens/${h}`)).toBe(true);
      expect(storedJson).not.toContain(link.inviteToken);
    }

    // The GC response still carries the tokens + magic links (the GC
    // needs them to display/share; the response goes to staff only).
    expect(out.payload.vendorLinks).toHaveLength(2);
    for (const link of out.payload.vendorLinks) {
      expect(typeof link.inviteToken).toBe('string');
      expect(link.magicLink).toContain(`/bid/respond/${link.inviteToken}`);
    }
  });

  test('send never logs a full invite token — only redacted fingerprints (SKY-003 round-13 follow-up, F1)', async () => {
    // Claude's round-13 verification found the send route still logged
    // every minted invite token IN FULL on every send (the old
    // diagnostic line). A token is the auth for the public magic-link
    // endpoint, so a full token in the Cloud Functions log is a live
    // bearer capability for anyone with project log access until it
    // expires (90 days). The fix logs redacted fingerprints only
    // (first 4 + last 4 + length, via the round-11 redactToken
    // helper). This test fails if the full-token log line returns:
    // it captures every console.log/warn/error emitted during the
    // send and asserts no minted token appears in full anywhere.
    const db = makeDb({
      'users/gc-uid-1': { role: 'gc', email: 'gc@skyelinehomes.com' },
    });
    const app = makeApp();
    registerBidRequestRoute(app as any, db as any);
    const handler = app.routes.get('/api/bid-requests/send') as Handler;
    const logged: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map(m =>
      jest.spyOn(console, m).mockImplementation((...args: any[]) => {
        logged.push(args.map(a => String(a)).join(' '));
      }),
    );
    try {
      const { req, res } = makeReqRes(
        {
          projectId: 'proj-1',
          projectName: 'Test Project',
          type: 'general',
          trade: 'Electrical',
          stage: 'rough',
          vendors: [
            { contactId: 'c1', vendorName: 'Sub One', email: 'one@test.local' },
            { contactId: 'c2', vendorName: 'Sub Two', email: 'two@test.local' },
          ],
          skipDispatch: true,
          requesterName: 'GC',
          dueDays: 7,
        },
        'Bearer <redacted>',
      );
      await handler(req, res);
      const out = res._get();
      expect(out.statusCode).toBe(200);
      const tokens = (out.payload.vendorLinks as any[]).map(l => l.inviteToken as string);
      expect(tokens).toHaveLength(2);
      for (const token of tokens) {
        expect(token.length).toBeGreaterThanOrEqual(16);
        for (const line of logged) {
          expect(line).not.toContain(token);
        }
      }
      // The diagnostic line still fires — count + bidRequestId + the
      // redacted fingerprints — so a future 404 can still be
      // cross-referenced without the capability ever hitting logs.
      const diag = logged.find(l => l.includes('wrote 2 bidInviteTokens'));
      expect(diag).toBeDefined();
      expect(diag).toContain(`bidRequestId=${out.payload.bidRequestId}`);
      for (const token of tokens) {
        expect(diag).toContain(token.slice(0, 4));
        expect(diag).toContain(token.slice(-4));
      }
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  test('dispatch mints tokens in memory only — stored vendors[] stay token-free', async () => {
    const db = makeDb({
      'users/gc-uid-1': { role: 'gc', email: 'gc@skyelinehomes.com' },
      'projects/proj-1/bidPackages/pkg-1': { projectName: 'Test Project', name: 'Package 1' },
      'projects/proj-1/bidRequests/br-1': {
        trade: 'Electrical',
        bidPackageId: 'pkg-1',
        vendors: [
          { contactId: 'c1', vendorName: 'Sub One', email: 'one@test.local', bidStatus: 'pending' },
          { contactId: 'c2', vendorName: 'Sub Two', email: 'two@test.local', bidStatus: 'pending' },
        ],
      },
    });
    const app = makeApp();
    registerBidPackageDispatchRoute(app as any, db as any);
    const handler = app.routes.get('/api/bid-packages/dispatch') as Handler;
    const { req, res } = makeReqRes(
      { projectId: 'proj-1', bidPackageId: 'pkg-1', requesterName: 'GC' },
      'Bearer <redacted>',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);

    // The stored rows are byte-identical on the token fields: no
    // inviteToken was written back by the resend.
    const stored = db.store.get('projects/proj-1/bidRequests/br-1') as any;
    expect(stored.vendors).toHaveLength(2);
    for (const row of stored.vendors) {
      expect(row.inviteToken).toBeUndefined();
      expect(row.inviteTokenExpiresAt).toBeUndefined();
    }

    // But the lookup docs exist, so the emailed links resolve.
    const tokenDocs = [...db.store.entries()].filter(([k]) => k.startsWith('bidInviteTokens/'));
    expect(tokenDocs).toHaveLength(2);
    for (const [key, doc] of tokenDocs) {
      expect(doc.token).toBeUndefined();
      expect(doc.tokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect(key).toBe(`bidInviteTokens/${doc.tokenHash}`);
      expect(doc.projectId).toBe('proj-1');
      expect(doc.bidRequestId).toBe('br-1');
    }
  });

  test('dispatch generates NO invitation from unresolved bid associations (SKY-003 round 14, Fix 1)', async () => {
    // The migration quarantines historical bids with no independent
    // invitation evidence in unresolvedBidAssociations and leaves
    // the operational vendors[] empty. Dispatch iterates vendors[]
    // only, so an unresolved candidate can never mint a token or
    // receive an outbound invitation — this pins that contract: if
    // dispatch ever learned to read unresolvedBidAssociations (or
    // the migration put the row back in vendors[]), a token doc
    // would appear here.
    const db = makeDb({
      'users/gc-uid-1': { role: 'gc', email: 'gc@skyelinehomes.com' },
      'projects/proj-1/bidPackages/pkg-1': { projectName: 'Test Project', name: 'Package 1' },
      'projects/proj-1/bidRequests/br-1': {
        trade: 'Electrical',
        bidPackageId: 'pkg-1',
        vendors: [],
        unresolvedBidAssociations: [
          { bidId: 'b-forged', subContactId: 'c-attacker', subUserId: 'u-attacker', subEmail: 'attacker@test.local', ownerVerified: false },
        ],
      },
    });
    const app = makeApp();
    registerBidPackageDispatchRoute(app as any, db as any);
    const handler = app.routes.get('/api/bid-packages/dispatch') as Handler;
    const { req, res } = makeReqRes(
      { projectId: 'proj-1', bidPackageId: 'pkg-1', requesterName: 'GC' },
      'Bearer <redacted>',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    const tokenDocs = [...db.store.entries()].filter(([k]) => k.startsWith('bidInviteTokens/'));
    expect(tokenDocs).toHaveLength(0);
  });

  test('delete cleans up token docs by query even when stored rows carry no tokens', async () => {
    const db = makeDb({
      'users/gc-uid-1': { role: 'gc', email: 'gc@skyelinehomes.com' },
      // Token-free stored rows (the post-fix shape) — the old cleanup
      // read tokens off these rows and would have orphaned both
      // lookup docs.
      'projects/proj-1/bidRequests/br-1': {
        trade: 'Electrical',
        vendors: [
          { contactId: 'c1', vendorName: 'Sub One', email: 'one@test.local', bidStatus: 'pending' },
          { contactId: 'c2', vendorName: 'Sub Two', email: 'two@test.local', bidStatus: 'pending' },
        ],
      },
      'bidInviteTokens/tok-aaa': { projectId: 'proj-1', bidRequestId: 'br-1', vendorIndex: 0 },
      'bidInviteTokens/tok-bbb': { projectId: 'proj-1', bidRequestId: 'br-1', vendorIndex: 1 },
      // A token for a DIFFERENT request must survive.
      'bidInviteTokens/tok-other': { projectId: 'proj-1', bidRequestId: 'br-2', vendorIndex: 0 },
      // SKY-003 round 14 (Fix 3): a token for the SAME request id in
      // a DIFFERENT project must survive — request ids are unique
      // only within a project, and the old bidRequestId-only query
      // deleted this live invitation link too.
      'bidInviteTokens/tok-cross-project': { projectId: 'proj-2', bidRequestId: 'br-1', vendorIndex: 0 },
    });
    const app = makeApp();
    registerDeleteBidRequestRoute(app as any, db as any);
    const handler = app.routes.get('/api/bid-requests/delete') as Handler;
    const { req, res } = makeReqRes(
      { projectId: 'proj-1', bidRequestId: 'br-1' },
      'Bearer <redacted>',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    expect(out.payload.deletedTokens).toBe(2);
    expect(db.store.get('projects/proj-1/bidRequests/br-1')).toBeUndefined();
    expect(db.store.get('bidInviteTokens/tok-aaa')).toBeUndefined();
    expect(db.store.get('bidInviteTokens/tok-bbb')).toBeUndefined();
    expect(db.store.get('bidInviteTokens/tok-other')).toBeDefined();
    expect(db.store.get('bidInviteTokens/tok-cross-project')).toBeDefined();
  });
});
