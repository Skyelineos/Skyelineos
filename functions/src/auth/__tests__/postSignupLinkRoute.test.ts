/**
 * Post-signup-link security regression tests (SKY-003 round 5, Findings 1 + 2).
 *
 * Tests POST /api/sub/post-signup-link (functions/src/auth/postSignupLinkRoute.ts)
 * with a fake Express app and an in-memory fake Firestore — no emulator, no
 * network, no live Firebase. firebase-admin is mocked; the verifyIdToken mock
 * is stashed on globalThis so individual tests can change the authenticated
 * identity (including email_verified).
 *
 * What is pinned here (each test fails if the guard regresses):
 *  1. A VERIFIED email match links the contact (linkedVia 'verified_email')
 *     and upgrades a 'client' user to the contact's role (sub/designer).
 *  2. An UNVERIFIED email match does NOT link — the user stays unlinked
 *     and keeps role 'client' (the hole Finding 2 closes: anyone can
 *     register with someone else's unregistered email).
 *  3. A verified email match does NOT steal a contact already linked to a
 *     different uid.
 *  4. A valid portal-invite token links + upgrades the role and consumes
 *     the invite (status 'used') — the server-issued invitation path that
 *     lets an invited sub land in their portal before verifying email.
 *  5. An invite token whose email does not match the caller, or that is
 *     already used or expired, does NOT link.
 *  6. The fuzzy path still queues for staff review (no link) — existing
 *     behavior preserved.
 *  7. already_linked idempotency: a user with linkedContactId set is a
 *     no-op.
 *  8. (SKY-003 round 6, P2c) An invite with NO recorded email does NOT
 *     link — the old fail-open check treated a missing invite email as
 *     a match, so any caller could claim it.
 *  9. (SKY-003 round 6, P2c) A caller with NO email does NOT link via
 *     invite — the old check treated a missing caller email as a match.
 * 10. (SKY-003 round 6, P2c) An invite whose expiry is a Firestore
 *     Timestamp (not a string) in the past does NOT link — the old
 *     check only evaluated string expiries, so it never expired.
 * 11. (SKY-003 round 6, P2c) An invite whose Timestamp expiry is in
 *     the future DOES link — the new expiry handling must not break
 *     legitimate Timestamp invites.
 * 12. (SKY-003 round 10, F1) An invite with NO expiresAt does NOT link
 *     — the round-8 grandfathering is REVERSED: a missing expiry fails
 *     closed (treated as expired). Empty, null, and malformed expiries
 *     fail closed the same way. Staff reissue legitimate old invites
 *     with a fresh 30-day expiry.
 * 13. (SKY-003 round 10, F1) Concurrent redemption of the same
 *     one-time invite: exactly one caller wins — the transaction
 *     serializes the redemptions and the second aborts on re-reading
 *     the invite as 'used'.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerPostSignupLinkRoute } from '../postSignupLinkRoute';

// --- firebase-admin mock ---
jest.mock('firebase-admin', () => {
  const verifyIdToken = jest.fn(async (_token: string) => ({
    auth_time: 1796582401,
    uid: 'sub-uid-1',
    email: 'sub@test.local',
    email_verified: true,
  }));
  (globalThis as any).__mockAdmin = { verifyIdToken };
  return {
    auth: () => ({ verifyIdToken }),
    firestore: {
      FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
    },
  };
});

function getVerifyMock() {
  return (globalThis as any).__mockAdmin.verifyIdToken as any;
}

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
  const req: any = { headers: {}, body };
  if (authHeader !== undefined) req.headers.authorization = authHeader;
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

/**
 * In-memory fake Firestore: path-keyed store + chainable where/limit/get
 * (the route uses .where('email','==',…).limit(1).get(),
 * .where('role','in',[…]).get() and .where('token','==',…).limit(1).get())
 * + doc refs with .ref for updates + .add for the review queue.
 */
function makeDb(seedDocs: Record<string, any> = {}) {
  const store = new Map<string, any>();
  for (const [path, data] of Object.entries(seedDocs)) store.set(path, data);
  // SKY-003 round 10 (F1): runTransaction with a promise-chain mutex
  // so concurrent redemptions of the same one-time invite serialize —
  // the second transaction re-reads the invite AFTER the first has
  // committed it to 'used' and aborts. The fake has no snapshot
  // isolation (tx.get reads the live store), but serializing the whole
  // transaction body through the mutex gives the same observable
  // result: exactly one redeemer wins. Real Firestore provides true
  // serializability on top of this.
  let mutex: Promise<void> = Promise.resolve();
  const runTransaction = async (fn: (tx: any) => Promise<any>) => {
    const run = async () => {
      const tx = {
        get: async (ref: any) => ref.get(),
        set: async (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: async (ref: any, data: any) => ref.update(data),
      };
      return fn(tx);
    };
    const p = mutex.then(run, run);
    mutex = p.then(() => undefined, () => undefined);
    return p;
  };
  const docRef = (path: string) => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return { id: path.split('/').pop() as string, exists: data !== undefined, data: () => data, ref: docRef(path) };
    },
    set: async (data: any, _opts?: any) => {
      store.set(path, { ...(store.get(path) || {}), ...data });
    },
    update: async (data: any) => {
      store.set(path, { ...(store.get(path) || {}), ...data });
    },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const collectionRef = (path: string) => ({
    doc: (id?: string) => docRef(id ? `${path}/${id}` : `${path}/new-doc-id`),
    add: async (data: any) => {
      const id = 'new-queue-id';
      store.set(`${path}/${id}`, data);
      return { id };
    },
    where: (field: string, op: string, value: unknown) => {
      const conditions: [string, string, unknown][] = [[field, op, value]];
      const query: any = {
        where: (f: string, o: string, v: unknown) => {
          conditions.push([f, o, v]);
          return query;
        },
        limit: (_n: number) => query,
        get: async () => {
          const docs: any[] = [];
          for (const [key, data] of store.entries()) {
            if (!key.startsWith(`${path}/`) || key.slice(path.length + 1).includes('/')) continue;
            const matches = conditions.every(([f, o, v]) => {
              const actual = (data as any)?.[f];
              if (o === '==') return actual === v;
              if (o === 'in') return Array.isArray(v) && (v as unknown[]).includes(actual);
              return false;
            });
            if (matches) {
              docs.push({ id: key.slice(path.length + 1), data: () => data, ref: docRef(key) });
            }
          }
          return { docs, empty: docs.length === 0 };
        },
      };
      return query;
    },
  });
  return {
    store,
    collection: (name: string) => collectionRef(name),
    runTransaction,
  };
}

// Relative expiries: hardcoded 'future' dates time-bombed this suite
// when 2027-01-01 passed (CI verify failed Jan 1, 2027 UTC).
const FUTURE_EXPIRY = new Date(Date.now() + 30 * 86400000).toISOString();
const PAST_EXPIRY = new Date(Date.now() - 30 * 86400000).toISOString();

const defaultSeedDocs: Record<string, any> = {
  'users/sub-uid-1': { role: 'client', email: 'sub@test.local' },
  'users/sub-uid-9': { role: 'client', email: 'nine@test.local' },
  'contacts/contact-1': { name: 'Sub One', email: 'sub@test.local', role: 'subcontractor' },
  'contacts/contact-9': { name: 'Sub Nine', email: 'nine@test.local', role: 'subcontractor' },
  'contacts/contact-designer': { name: 'Designer One', email: 'designer@test.local', role: 'designer' },
  'contacts/contact-stolen': {
    name: 'Victim Sub',
    email: 'victim@test.local',
    role: 'subcontractor',
    linkedUserId: 'victim-uid-1',
  },
  'portalInvites/invite-1': {
    token: 'invite-token-1',
    contactId: 'contact-9',
    email: 'nine@test.local',
    role: 'subcontractor',
    status: 'pending',
    expiresAt: FUTURE_EXPIRY,
  },
  'portalInvites/invite-used': {
    token: 'invite-token-used',
    contactId: 'contact-9',
    email: 'nine@test.local',
    role: 'subcontractor',
    status: 'used',
    expiresAt: FUTURE_EXPIRY,
  },
  'portalInvites/invite-expired': {
    token: 'invite-token-expired',
    contactId: 'contact-9',
    email: 'nine@test.local',
    role: 'subcontractor',
    status: 'pending',
    expiresAt: PAST_EXPIRY,
  },
  'portalInvites/invite-no-email': {
    token: 'invite-token-no-email',
    contactId: 'contact-9',
    role: 'subcontractor',
    status: 'pending',
    expiresAt: FUTURE_EXPIRY,
    // NOTE (SKY-003 round 6, P2c): deliberately NO email field — the
    // old fail-open check treated a missing invite email as a match.
  },
  'portalInvites/invite-ts-expired': {
    token: 'invite-token-ts-expired',
    contactId: 'contact-9',
    email: 'nine@test.local',
    role: 'subcontractor',
    status: 'pending',
    // Firestore-Timestamp-shaped expiry in the past: the old check only
    // evaluated string expiries, so this never expired.
    expiresAt: { toMillis: () => Date.parse(PAST_EXPIRY) },
  },
  'portalInvites/invite-ts-future': {
    token: 'invite-token-ts-future',
    contactId: 'contact-9',
    email: 'nine@test.local',
    role: 'subcontractor',
    status: 'pending',
    expiresAt: { toMillis: () => Date.parse(FUTURE_EXPIRY) },
  },
  'portalInvites/invite-no-expiry': {
    token: 'invite-token-no-expiry',
    contactId: 'contact-9',
    email: 'nine@test.local',
    role: 'subcontractor',
    status: 'pending',
    // NOTE (SKY-003 round 10, F1): deliberately NO expiresAt field —
    // an old invite created before the 30-day default existed. Round 8
    // grandfathered it (missing expiry = non-expiring); round 10
    // REVERSES that — a missing expiry fails closed (treated as
    // expired), so this invite must NOT link (see the test below).
    // Staff reissue it with a fresh 30-day expiry.
  },
  'portalInvites/invite-expires-empty': {
    token: 'invite-token-expires-empty',
    contactId: 'contact-9',
    email: 'nine@test.local',
    role: 'subcontractor',
    status: 'pending',
    expiresAt: '',
  },
  'portalInvites/invite-expires-null': {
    token: 'invite-token-expires-null',
    contactId: 'contact-9',
    email: 'nine@test.local',
    role: 'subcontractor',
    status: 'pending',
    expiresAt: null,
  },
  'portalInvites/invite-expires-malformed': {
    token: 'invite-token-expires-malformed',
    contactId: 'contact-9',
    email: 'nine@test.local',
    role: 'subcontractor',
    status: 'pending',
    expiresAt: 'not-a-date',
  },
  // Second caller for the round-10 concurrency test: a DIFFERENT uid
  // with the SAME email as sub-uid-9 (the fake permits it; the point
  // is that both callers pass the invite's email match and only the
  // transaction decides the winner).
  'users/sub-uid-10': { role: 'client', email: 'nine@test.local' },
};

function setup(seedDocs: Record<string, any> = defaultSeedDocs) {
  const app = makeApp();
  const db = makeDb(seedDocs);
  registerPostSignupLinkRoute(app as any, db as any);
  const handler = app.routes.get('/api/sub/post-signup-link') as Handler;
  return { db, handler };
}

beforeEach(() => {
  getVerifyMock().mockReset();
  getVerifyMock().mockImplementation(async (_token: string) => ({
    auth_time: 1796582401,
    uid: 'sub-uid-1',
    email: 'sub@test.local',
    email_verified: true,
  }));
});

describe('POST /api/sub/post-signup-link', () => {
  test('verified email match links the contact and upgrades client -> sub (SKY-003 round 5, Finding 2)', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ vendorName: 'Sub One' }, 'Bearer tok');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.outcome).toBe('email_match');
    expect(out.payload.contactId).toBe('contact-1');
    expect(out.payload.role).toBe('sub');
    const contact = db.store.get('contacts/contact-1');
    expect(contact.linkedUserId).toBe('sub-uid-1');
    expect(contact.linkedVia).toBe('verified_email');
    const user = db.store.get('users/sub-uid-1');
    expect(user.linkedContactId).toBe('contact-1');
    expect(user.role).toBe('sub');
  });

  test('unverified email match does NOT link (SKY-003 round 5, Finding 2)', async () => {
    // The attack: register with the victim's unregistered email. The
    // email matches the contact, but the token is unverified — no link,
    // no role upgrade. The fuzzy path may queue (no sub contacts match
    // the name/phone), but the contact must stay unlinked.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-1',
      email: 'sub@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ vendorName: 'Sub One' }, 'Bearer tok');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.outcome).not.toBe('email_match');
    const contact = db.store.get('contacts/contact-1');
    expect(contact.linkedUserId).toBeUndefined();
    const user = db.store.get('users/sub-uid-1');
    expect(user.linkedContactId).toBeUndefined();
    expect(user.role).toBe('client');
  });

  test('verified email match does NOT steal a contact linked to another uid', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'attacker-uid-1',
      email: 'victim@test.local',
      email_verified: true,
    }));
    const seedDocs = {
      ...defaultSeedDocs,
      'users/attacker-uid-1': { role: 'client', email: 'victim@test.local' },
    };
    const { db, handler } = setup(seedDocs);
    const { req, res } = makeReqRes({ vendorName: 'Victim Sub' }, 'Bearer tok');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.outcome).not.toBe('email_match');
    const contact = db.store.get('contacts/contact-stolen');
    expect(contact.linkedUserId).toBe('victim-uid-1');
    const user = db.store.get('users/attacker-uid-1');
    expect(user.linkedContactId).toBeUndefined();
    expect(user.role).toBe('client');
  });

  test('valid invite token links + upgrades role and consumes the invite (SKY-003 round 5, Finding 1)', async () => {
    // The invited sub has NOT verified their email yet — the invite
    // token is the attestation. The invite names nine@test.local and
    // contact-9; the caller signs in as nine@test.local.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { vendorName: 'Sub Nine', inviteToken: 'invite-token-1' },
      'Bearer tok',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.outcome).toBe('invite_match');
    expect(out.payload.contactId).toBe('contact-9');
    expect(out.payload.role).toBe('sub');
    const contact = db.store.get('contacts/contact-9');
    expect(contact.linkedUserId).toBe('sub-uid-9');
    expect(contact.linkedVia).toBe('invite');
    const user = db.store.get('users/sub-uid-9');
    expect(user.linkedContactId).toBe('contact-9');
    expect(user.role).toBe('sub');
    const invite = db.store.get('portalInvites/invite-1');
    expect(invite.status).toBe('used');
    expect(invite.claimedByUid).toBe('sub-uid-9');
  });

  test('invite token with a mismatched email does NOT link', async () => {
    // The caller presents someone else's invite token but signs in with
    // their own email — the invite's email (nine@test.local) does not
    // match the caller (sub@test.local).
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { vendorName: 'Sub One', inviteToken: 'invite-token-1' },
      'Bearer tok',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.outcome).not.toBe('invite_match');
    const contact = db.store.get('contacts/contact-9');
    expect(contact.linkedUserId).toBeUndefined();
    const invite = db.store.get('portalInvites/invite-1');
    expect(invite.status).toBe('pending');
  });

  test('already-used invite token does NOT link', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { vendorName: 'Sub Nine', inviteToken: 'invite-token-used' },
      'Bearer tok',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.payload.outcome).not.toBe('invite_match');
    expect(db.store.get('contacts/contact-9').linkedUserId).toBeUndefined();
  });

  test('expired invite token does NOT link', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { vendorName: 'Sub Nine', inviteToken: 'invite-token-expired' },
      'Bearer tok',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.payload.outcome).not.toBe('invite_match');
    expect(db.store.get('contacts/contact-9').linkedUserId).toBeUndefined();
  });

  test('invite with NO expiresAt does NOT link — fail closed (SKY-003 round 10, F1)', async () => {
    // DELIBERATE behavior change (round 10 reverses the round-8
    // grandfathering): a missing expiresAt is treated as expired, so
    // this old invite cannot be redeemed. The ninth review found a
    // non-expiring invitation capability is itself the vulnerability.
    // Staff reissue legitimate old invites with a fresh 30-day expiry.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { vendorName: 'Sub Nine', inviteToken: 'invite-token-no-expiry' },
      'Bearer tok',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.payload.outcome).not.toBe('invite_match');
    expect(db.store.get('contacts/contact-9').linkedUserId).toBeUndefined();
    expect(db.store.get('portalInvites/invite-no-expiry').status).toBe('pending');
  });

  test('invite with an EMPTY expiresAt does NOT link (SKY-003 round 10, F1)', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { vendorName: 'Sub Nine', inviteToken: 'invite-token-expires-empty' },
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().payload.outcome).not.toBe('invite_match');
    expect(db.store.get('contacts/contact-9').linkedUserId).toBeUndefined();
    expect(db.store.get('portalInvites/invite-expires-empty').status).toBe('pending');
  });

  test('invite with a NULL expiresAt does NOT link (SKY-003 round 10, F1)', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { vendorName: 'Sub Nine', inviteToken: 'invite-token-expires-null' },
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().payload.outcome).not.toBe('invite_match');
    expect(db.store.get('contacts/contact-9').linkedUserId).toBeUndefined();
    expect(db.store.get('portalInvites/invite-expires-null').status).toBe('pending');
  });

  test('invite with a MALFORMED expiresAt does NOT link (SKY-003 round 10, F1)', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { vendorName: 'Sub Nine', inviteToken: 'invite-token-expires-malformed' },
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().payload.outcome).not.toBe('invite_match');
    expect(db.store.get('contacts/contact-9').linkedUserId).toBeUndefined();
    expect(db.store.get('portalInvites/invite-expires-malformed').status).toBe('pending');
  });

  test('concurrent redemption of the same one-time invite: exactly one caller wins (SKY-003 round 10, F1)', async () => {
    // Two different uids present the SAME valid invite token at the
    // same time (both pass the email match — the fake gives them the
    // same email). Before round 10 the three writes were separate, so
    // both could link; now the transaction serializes them and the
    // second re-reads the invite as 'used' and aborts. Assert exactly
    // one winner without assuming which caller the scheduler runs
    // first: one outcome is invite_match, the other is not; the
    // contact is linked to the winner, the invite is consumed by the
    // winner, and the loser stays unlinked.
    getVerifyMock().mockImplementation(async (token: string) => ({
      auth_time: 1796582401,
      uid: token === 'tok-a' ? 'sub-uid-9' : 'sub-uid-10',
      email: 'nine@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const callA = makeReqRes({ vendorName: 'Sub Nine', inviteToken: 'invite-token-1' }, 'Bearer tok-a');
    const callB = makeReqRes({ vendorName: 'Sub Nine', inviteToken: 'invite-token-1' }, 'Bearer tok-b');
    const [outA, outB] = await Promise.all([
      handler(callA.req, callA.res).then(() => callA.res._get()),
      handler(callB.req, callB.res).then(() => callB.res._get()),
    ]);
    const outcomes = [outA.payload.outcome, outB.payload.outcome];
    expect(outcomes.filter(o => o === 'invite_match')).toHaveLength(1);
    const winnerUid = outA.payload.outcome === 'invite_match' ? 'sub-uid-9' : 'sub-uid-10';
    const loserUid = winnerUid === 'sub-uid-9' ? 'sub-uid-10' : 'sub-uid-9';
    expect(db.store.get('contacts/contact-9').linkedUserId).toBe(winnerUid);
    expect(db.store.get('contacts/contact-9').linkedVia).toBe('invite');
    const invite = db.store.get('portalInvites/invite-1');
    expect(invite.status).toBe('used');
    expect(invite.claimedByUid).toBe(winnerUid);
    expect(db.store.get(`users/${winnerUid}`).linkedContactId).toBe('contact-9');
    expect(db.store.get(`users/${loserUid}`).linkedContactId).toBeUndefined();
  });

  test('invitation reassigned between lookup and transaction does NOT link the old contact (SKY-003 round 11, Fix 5)', async () => {
    // The contact ID is selected OUTSIDE the transaction. If the GC
    // reassigns the invitation to a different contact after the
    // lookup but before the transaction commits, the old contact
    // must NOT be linked. The reassignment is simulated by wrapping
    // the fake's runTransaction: the handler has already resolved
    // contact-9 by the time it calls runTransaction, so mutating the
    // invite there is exactly the mid-flight window.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const invite = db.store.get('portalInvites/invite-1');
      db.store.set('portalInvites/invite-1', { ...invite, contactId: 'contact-1' });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(
      { vendorName: 'Sub Nine', inviteToken: 'invite-token-1' },
      'Bearer <redacted>',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.payload.outcome).toBe('queued_for_review');
    // Neither contact was linked to this uid, and the invite was not
    // consumed (it still names contact-1 and stays pending for staff
    // to reconcile).
    expect(db.store.get('contacts/contact-9').linkedUserId).toBeUndefined();
    expect(db.store.get('contacts/contact-1').linkedUserId).toBeUndefined();
    expect(db.store.get('users/sub-uid-9').linkedContactId).toBeUndefined();
    expect(db.store.get('portalInvites/invite-1').status).toBe('pending');
  });

  test('email-fallback contact whose email changes mid-flight does NOT link (SKY-003 round 11, Fix 5)', async () => {
    // The invitation names NO contactId, so the contact is resolved
    // by the caller's email outside the transaction. If the contact's
    // email changes between that lookup and the transaction, the
    // contact is no longer the one the invitation proved — the link
    // must abort. Simulated the same way: the wrapper mutates the
    // contact's email inside runTransaction, after the lookup.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: false,
    }));
    const seedDocs = {
      ...defaultSeedDocs,
      'portalInvites/invite-3': {
        token: 'invite-token-3',
        email: 'nine@test.local',
        role: 'subcontractor',
        status: 'pending',
        expiresAt: FUTURE_EXPIRY,
        // NOTE: deliberately NO contactId — the contact is resolved
        // by the email fallback.
      },
    };
    const { db, handler } = setup(seedDocs);
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const contact = db.store.get('contacts/contact-9');
      db.store.set('contacts/contact-9', { ...contact, email: 'changed@test.local' });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(
      { vendorName: 'Sub Nine', inviteToken: 'invite-token-3' },
      'Bearer <redacted>',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.payload.outcome).toBe('queued_for_review');
    expect(db.store.get('contacts/contact-9').linkedUserId).toBeUndefined();
    expect(db.store.get('users/sub-uid-9').linkedContactId).toBeUndefined();
    expect(db.store.get('portalInvites/invite-3').status).toBe('pending');
  });

  test('invite token rotated between lookup and transaction does NOT link the old token (SKY-003 round 12, Fix 4)', async () => {
    // The token is presented at lookup time, but the transaction
    // re-read the invite document without comparing its token — so
    // if staff reissued the invite (rotating the token) after the
    // lookup, the OLD token still redeemed. The rotation is simulated
    // by wrapping the fake's runTransaction, exactly like the
    // round-11 mid-flight tests: the handler has already resolved
    // invite-1 by the time it calls runTransaction.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const invite = db.store.get('portalInvites/invite-1');
      db.store.set('portalInvites/invite-1', { ...invite, token: 'invite-token-rotated' });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(
      { vendorName: 'Sub Nine', inviteToken: 'invite-token-1' },
      'Bearer <redacted>',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.payload.outcome).toBe('queued_for_review');
    expect(db.store.get('contacts/contact-9').linkedUserId).toBeUndefined();
    expect(db.store.get('users/sub-uid-9').linkedContactId).toBeUndefined();
    // The rotated invite is untouched — it still names the new token
    // and stays pending for the holder of that token.
    expect(db.store.get('portalInvites/invite-1').status).toBe('pending');
    expect(db.store.get('portalInvites/invite-1').token).toBe('invite-token-rotated');
  });

  test('two different invitations targeting conflicting associations for the same UID: exactly one links (SKY-003 round 11, Fix 5)', async () => {
    // The same uid presents TWO different valid invite tokens at once
    // — invite-1 names contact-9, invite-2 names contact-1, both for
    // the same email. Both pass the top idempotency check before
    // either links; the transaction serializes them and the second
    // re-reads the user as already linked to a DIFFERENT contact and
    // aborts. Exactly one invite_match; the user ends linked to
    // exactly one contact and the other invite stays pending.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: false,
    }));
    const seedDocs = {
      ...defaultSeedDocs,
      'portalInvites/invite-2': {
        token: 'invite-token-2',
        contactId: 'contact-1',
        email: 'nine@test.local',
        role: 'subcontractor',
        status: 'pending',
        expiresAt: FUTURE_EXPIRY,
      },
    };
    const { db, handler } = setup(seedDocs);
    const callOne = async (token: string) => {
      const { req, res } = makeReqRes({ vendorName: 'Sub Nine', inviteToken: token }, 'Bearer <redacted>');
      await handler(req, res);
      return res._get();
    };
    const [out1, out2] = await Promise.all([callOne('invite-token-1'), callOne('invite-token-2')]);
    const outcomes = [out1.payload.outcome, out2.payload.outcome];
    expect(outcomes.filter(o => o === 'invite_match')).toHaveLength(1);
    const linkedContact = db.store.get('users/sub-uid-9').linkedContactId;
    expect(['contact-9', 'contact-1']).toContain(linkedContact);
    const otherContact = linkedContact === 'contact-9' ? 'contact-1' : 'contact-9';
    expect(db.store.get(`contacts/${linkedContact}`).linkedUserId).toBe('sub-uid-9');
    expect(db.store.get(`contacts/${otherContact}`).linkedUserId).toBeUndefined();
    const usedInvite = linkedContact === 'contact-9' ? 'portalInvites/invite-1' : 'portalInvites/invite-2';
    const pendingInvite = linkedContact === 'contact-9' ? 'portalInvites/invite-2' : 'portalInvites/invite-1';
    expect(db.store.get(usedInvite).status).toBe('used');
    expect(db.store.get(pendingInvite).status).toBe('pending');
  });

  test('fuzzy match still queues for staff review (no link)', async () => {
    // No email match (unverified + different email), no invite — but the
    // name + phone match the sub-9 contact, so it queues.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-1',
      email: 'unknown@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { vendorName: 'Sub Nine', phone: '2085551234', company: '' },
      'Bearer tok',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    // The fuzzy path scores name similarity (Sub Nine vs Sub Nine = 1.0
    // * 0.5 = 0.5 >= 0.4 threshold) — it queues, it does not link.
    expect(out.payload.outcome).toBe('queued_for_review');
    expect(db.store.get('contacts/contact-9').linkedUserId).toBeUndefined();
    expect(db.store.get('users/sub-uid-1').linkedContactId).toBeUndefined();
  });

  test('already_linked is a no-op', async () => {
    const seedDocs = {
      ...defaultSeedDocs,
      'users/sub-uid-1': { role: 'sub', email: 'sub@test.local', linkedContactId: 'contact-1' },
    };
    const { db, handler } = setup(seedDocs);
    const { req, res } = makeReqRes({ vendorName: 'Sub One' }, 'Bearer tok');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.outcome).toBe('already_linked');
    expect(out.payload.contactId).toBe('contact-1');
    expect(out.payload.role).toBe('sub');
    // The contact was not re-stamped by this call.
    expect(db.store.get('contacts/contact-1').linkedUserId).toBeUndefined();
  });

  test('invite with a missing invite email does NOT link (SKY-003 round 6, P2c)', async () => {
    // The old check (!inviteEmail || ...) treated a missing invite email
    // as a MATCH — any caller presenting this token would be linked to
    // contact-9. Fail closed: no invite email, no match.
getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { vendorName: 'Sub Nine', inviteToken: 'invite-token-no-email' },
      'Bearer x',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.outcome).not.toBe('invite_match');
    expect(db.store.get('contacts/contact-9').linkedUserId).toBeUndefined();
    expect(db.store.get('portalInvites/invite-no-email').status).toBe('pending');
  });

  test('caller with no email does NOT link via invite (SKY-003 round 6, P2c)', async () => {
    // The old check (!email || ...) treated a missing caller email as a
    // MATCH — a caller with no email on their token would match any
    // invite. Fail closed: no caller email, no match.
getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { vendorName: 'Sub Nine', inviteToken: 'invite-token-1' },
      'Bearer x',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.outcome).not.toBe('invite_match');
    expect(db.store.get('contacts/contact-9').linkedUserId).toBeUndefined();
    expect(db.store.get('portalInvites/invite-1').status).toBe('pending');
  });

  test('invite with a non-string (Timestamp) expiry in the past does NOT link (SKY-003 round 6, P2c)', async () => {
    // The old expiry check only evaluated string expiries, so a
    // Firestore-Timestamp expiry never expired and the invite stayed
    // usable forever. The new check evaluates Timestamp/number/Date
    // forms too.
getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { vendorName: 'Sub Nine', inviteToken: 'invite-token-ts-expired' },
      'Bearer x',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.outcome).not.toBe('invite_match');
    expect(db.store.get('contacts/contact-9').linkedUserId).toBeUndefined();
    expect(db.store.get('portalInvites/invite-ts-expired').status).toBe('pending');
  });

  test('invite with a non-string (Timestamp) expiry in the future DOES link (SKY-003 round 6, P2c)', async () => {
    // Positive control for the new expiry handling: a Timestamp expiry
    // in the future is a live invite and must still link + consume.
getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { vendorName: 'Sub Nine', inviteToken: 'invite-token-ts-future' },
      'Bearer x',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.outcome).toBe('invite_match');
    expect(out.payload.contactId).toBe('contact-9');
    const contact = db.store.get('contacts/contact-9');
    expect(contact.linkedUserId).toBe('sub-uid-9');
    expect(contact.linkedVia).toBe('invite');
    expect(db.store.get('portalInvites/invite-ts-future').status).toBe('used');
  });

  // SKY-003 round 9 (Issue 2): the handler verifies its own token and
  // must enforce the emergency session cutoff itself — a session from
  // before the cutoff is rejected with 401 before any contact is
  // linked, even though the token is otherwise valid. A post-cutoff
  // session is accepted (every other test in this file).
  test('pre-cutoff session is rejected (401, nothing written)', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1700000000,
      uid: 'sub-uid-1',
      email: 'sub@test.local',
      email_verified: true,
    }));
    const { db, handler } = setup();
    const before = JSON.stringify([...db.store.entries()]);
    const { req, res } = makeReqRes({ vendorName: 'Sub One' }, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
    expect(JSON.stringify([...db.store.entries()])).toBe(before);
  });
});
