/**
 * Award-endpoint security regression tests (SKY-003 round 4, P0-4).
 *
 * Tests POST /api/bids/award (functions/src/bids/awardBidRoute.ts) with a
 * fake Express app and an in-memory fake Firestore — no emulator, no
 * network, no live Firebase. firebase-admin, fireTrigger, and generatePo
 * are mocked; the estimate reconciliation, budget sync, and PO generation
 * are exercised only as far as their (mocked/empty) collaborators allow.
 *
 * What is pinned here (each test fails if the guard regresses):
 *  1. The D-016 compliance check inspects the ACTUAL awarded vendor —
 *     not submittedByUid. For a GC-recorded paper bid submittedByUid is
 *     the GC: the old resolution order tried it first, so a compliant GC
 *     could award a non-compliant sub (or be blocked on the GC's own
 *     paperwork). Now the order is subUserId → subId → contact link →
 *     submittedByUid-only-if-a-sub.
 *  2. A complianceVerifiedAt stamp sitting on the bid doc does not pass
 *     the gate — the endpoint re-checks the vendor's user doc, so a
 *     fabricated stamp is inert here.
 *  3. The awarded vendor must actually BE a sub (role guard): a bid
 *     whose owner is a client/designer/GC — craftable under the old
 *     direct-write hole — cannot be awarded on their paperwork.
 *  4. Unauthorized awards: only gc/admin award directly; a PM's award
 *     queues an approval request; clients, designers, and subs get 403;
 *     no token gets 401.
 *  6. (SKY-003 round 5, Finding 8) Award resolution is fail-closed on
 *     disagreement: a bid whose populated ownership fields resolve to
 *     DIFFERENT users (compliant A in subUserId, non-compliant B in
 *     subId/contact) is NOT awarded on whichever profile happens to be
 *     compliant — it fails with a reconcile message. A subUserId naming
 *     a missing user doc does NOT silently fall back to subId/contact.
 *     And the vendor must be on the bid request's invitation (when the
 *     request carries a vendors array) — a vendor not invited fails.
 *
 *  7. (SKY-003 round 6, P3) Award resolution requires trusted contact
 *     provenance and fails closed on unreadable/dangling/stale
 *     ownership identifiers; the invitation check proves ownership
 *     (trusted contact link or verified Auth email) and requires a
 *     valid bid request — a missing request, missing vendors, or an
 *     unreadable request fails closed instead of skipping the check.
 *
 * The direct-Firestore award restriction (round 3) is covered by the
 * emulator rules test (client/src/components/bidding/__tests__/
 * bidsRules.test.tsx). The PM approve/deny endpoints share executeAward,
 * so the vendor-resolution fix flows through them; they have dedicated
 * tests in the describe below (SKY-003 round-7 follow-up, F3 — ChatGPT's
 * sixth review asked for these as CI proof).
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerAwardBidRoute } from '../awardBidRoute';

// --- firebase-admin mock ---
// Same pattern as submitBidRoute.test.ts: the verifyIdToken mock is stashed
// on globalThis so individual tests can change the authenticated identity.
jest.mock('firebase-admin/firestore', () => ({
  FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
  Timestamp: { now: () => 'NOW', fromMillis: (ms: number) => ms },
}));

jest.mock('firebase-admin', () => {
  const verifyIdToken = jest.fn(async (_token: string) => ({
    auth_time: 1796582401,
    uid: 'gc-uid-1',
    email: 'gc@skyelinehomes.com',
  }));
  // SKY-003 round 6 (P3c): the award route reads the resolved sub's
  // VERIFIED Auth email via admin.auth().getUser for the invitation
  // email arm. The default map mirrors the seeded users (all verified);
  // individual tests override it via getUserMock().
  const getUser = jest.fn(async (uid: string) => {
    const known: Record<string, { email: string; emailVerified: boolean }> = {
      'sub-uid-1': { email: 'sub@test.local', emailVerified: true },
      'sub-uid-2': { email: 'other@test.local', emailVerified: true },
      'gc-uid-1': { email: 'gc@skyelinehomes.com', emailVerified: true },
      'client-uid-1': { email: 'client@test.local', emailVerified: true },
      'designer-uid-1': { email: 'designer@test.local', emailVerified: true },
      'pm-uid-1': { email: 'pm@test.local', emailVerified: true },
    };
    const rec = known[uid];
    if (!rec) throw new Error('User not found');
    return { uid, ...rec };
  });
  (globalThis as any).__mockAdmin = { verifyIdToken, getUser };
  return {
    auth: () => ({ verifyIdToken, getUser }),
    firestore: {
      FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
      Timestamp: { now: () => 'NOW', fromMillis: (ms: number) => ms },
    },
  };
});

jest.mock('../../notifications/fireTrigger', () => ({
  fireTrigger: jest.fn(async () => undefined),
}));

jest.mock('../generatePoRoute', () => {
  const generatePo = jest.fn(async () => ({ ok: true }));
  (globalThis as any).__mockGeneratePo = generatePo;
  return { generatePo };
});

function getVerifyMock(): jest.Mock {
  return (globalThis as any).__mockAdmin.verifyIdToken;
}

function getUserMock(): jest.Mock {
  return (globalThis as any).__mockAdmin.getUser;
}

// Default getUser implementation, shared by the mock factory above and
// the beforeEach reset (the factory cannot reference this — jest.mock
// factories run before the module body is evaluated — so the small map
// is intentionally duplicated there).
async function defaultGetUser(uid: string) {
  const known: Record<string, { email: string; emailVerified: boolean }> = {
    'sub-uid-1': { email: 'sub@test.local', emailVerified: true },
    'sub-uid-2': { email: 'other@test.local', emailVerified: true },
    'gc-uid-1': { email: 'gc@skyelinehomes.com', emailVerified: true },
    'client-uid-1': { email: 'client@test.local', emailVerified: true },
    'designer-uid-1': { email: 'designer@test.local', emailVerified: true },
    'pm-uid-1': { email: 'pm@test.local', emailVerified: true },
  };
  const rec = known[uid];
  if (!rec) throw new Error('User not found');
  return { uid, ...rec };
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

/** In-memory fake Firestore: path-keyed store + batch capture + chainable queries. */
function makeDb(seedDocs: Record<string, any> = {}, throwPaths: string[] = []) {
  const store = new Map<string, any>();
  for (const [path, data] of Object.entries(seedDocs)) store.set(path, data);
  const sets = new Map<string, any>();
  const updates = new Map<string, any>();

  const docRef = (path: string) => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      // SKY-003 round 6 (P3a): a listed path throws on read, so a test
      // can prove a failed contact read fails closed instead of being
      // treated as absent.
      if (throwPaths.includes(path)) throw new Error('Simulated Firestore read failure');
      const data = store.get(path);
      // Real Firestore snapshots carry .id — executeAward returns
      // check.resolvedUid, which is userSnap.id.
      return { id: path.split('/').pop() as string, exists: data !== undefined, data: () => data };
    },
    set: async (data: any, _opts?: any) => {
      const merged = { ...(store.get(path) || {}), ...data };
      store.set(path, merged);
      sets.set(path, data);
    },
    update: async (data: any) => {
      const merged = { ...(store.get(path) || {}), ...data };
      store.set(path, merged);
      updates.set(path, data);
    },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });

  const collectionRef = (path: string) => ({
    doc: (id?: string) => docRef(id ? `${path}/${id}` : `${path}/new-doc-id`),
    add: async (data: any) => {
      const id = 'new-req-id';
      store.set(`${path}/${id}`, data);
      return { id };
    },
    // Chainable where/limit/get: the award route uses
    // .where().where().limit(1).get() for the estimate and dupe checks.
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
  });

  // SKY-003 round 11 (Fix 4): runTransaction with a promise-chain
  // mutex, mirroring the postSignupLink fake — concurrent award
  // attempts serialize, so the second transaction re-reads AFTER the
  // first has committed and aborts on the already-awarded request.
  // The fake has no snapshot isolation (tx.get reads the live store),
  // but serializing the whole transaction body through the mutex
  // gives the same observable result: exactly one award wins. Real
  // Firestore provides true serializability on top of this.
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

  return {
    store,
    sets,
    updates,
    collection: (name: string) => collectionRef(name),
    runTransaction,
    batch: () => {
      const staged: { ref: any; data: any }[] = [];
      return {
        update: (ref: any, data: any) => {
          staged.push({ ref, data });
        },
        commit: async () => {
          for (const { ref, data } of staged) {
            const merged = { ...(store.get(ref.path) || {}), ...data };
            store.set(ref.path, merged);
            updates.set(ref.path, data);
          }
        },
      };
    },
  };
}

// --- Seeds ---
// The GC is deliberately FULLY compliant — that is the trap for the old
// resolution order: if compliance were checked against submittedByUid,
// a GC-recorded paper bid for a non-compliant vendor would award.
const compliantGc = {
  role: 'gc',
  email: 'gc@skyelinehomes.com',
  w9Filed: true,
  insuranceCurrent: true,
  agreementSigned: true,
  contractorLicenseNumber: 'GC-LIC-1',
};
const compliantSub = {
  role: 'sub',
  email: 'sub@test.local',
  w9Filed: true,
  insuranceCurrent: true,
  agreementSigned: true,
  contractorLicenseNumber: 'SUB-LIC-1',
};
const nonCompliantSub = {
  role: 'sub',
  email: 'other@test.local',
  w9Filed: false,
  insuranceCurrent: true,
  agreementSigned: false,
  contractorLicenseNumber: '',
};

const defaultSeedDocs: Record<string, any> = {
  'users/gc-uid-1': compliantGc,
  'users/sub-uid-1': compliantSub,
  'users/sub-uid-2': nonCompliantSub,
  'users/client-uid-1': { role: 'client', email: 'client@test.local' },
  'users/designer-uid-1': { role: 'designer', email: 'designer@test.local' },
  'users/pm-uid-1': { role: 'projectManager', email: 'pm@test.local' },
  // SKY-003 round 8 (Issue 2): the PM assignment record. pm-uid-1 is
  // assigned to proj-1 only. proj-2 exists but does not list them;
  // proj-3 has no project doc at all (a missing doc fails closed).
  'projects/proj-1': { assignedUserIds: ['pm-uid-1'] },
  'projects/proj-2': { assignedUserIds: [] },
  'contacts/contact-1': { linkedUserId: 'sub-uid-1', linkedVia: 'verified_email', email: 'sub@test.local' },
  'contacts/contact-2': { linkedUserId: 'sub-uid-2', linkedVia: 'verified_email', email: 'other@test.local' },
  // Portal bid, compliant vendor, submitted by the sub themselves.
  'bids/bid-1': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-1',
    subContactId: 'contact-1',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 5000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
    ownerDisputed: false,
  },
  // GC-recorded paper bid (manual modal shape: no subId), vendor is
  // NON-compliant while the GC recorder IS compliant.
  'bids/bid-paper-bad': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: 'sub-uid-2',
    subContactId: 'contact-2',
    submittedByUid: 'gc-uid-1',
    status: 'pending_review',
    totalAmount: 9000,
    trade: 'Plumbing',
    projectName: 'Test Project',
    subName: 'Sub Two',
    ownerDisputed: false,
  },
  // GC-recorded paper bid, vendor IS compliant.
  'bids/bid-paper-good': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: 'sub-uid-1',
    subContactId: 'contact-1',
    submittedByUid: 'gc-uid-1',
    status: 'pending_review',
    totalAmount: 7000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
    ownerDisputed: false,
  },
  // Non-compliant vendor's bid with a compliance stamp already on it.
  'bids/bid-fabricated': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: 'sub-uid-2',
    subId: 'sub-uid-2',
    subContactId: 'contact-2',
    submittedByUid: 'sub-uid-2',
    status: 'received',
    complianceVerifiedAt: '2026-01-01T00:00:00Z',
    totalAmount: 4000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub Two',
    ownerDisputed: false,
  },
  'bids/bid-awarded': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-1',
    subContactId: 'contact-1',
    submittedByUid: 'sub-uid-1',
    status: 'awarded',
    totalAmount: 5000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
    ownerDisputed: false,
  },
  // Crafted under the old direct-write hole: the bid's owner is a client.
  // (SKY-003 round 5: the ownership is CONSISTENT — subId agrees with
  // subUserId and there is no contact link — so the failure comes from
  // the vendor-role guard, not from a conflict. A disagreeing contact
  // link is pinned by the bid-conflict test below.)
  'bids/bid-client-owner': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: 'client-uid-1',
    subId: 'client-uid-1',
    subContactId: '',
    submittedByUid: 'client-uid-1',
    status: 'received',
    totalAmount: 3000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Not A Sub',
    ownerDisputed: false,
  },
  // No subUserId on the bid at all — resolution must fall through to the
  // contact link (sub-uid-2, non-compliant).
  'bids/bid-contact-only': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: '',
    subContactId: 'contact-2',
    submittedByUid: 'gc-uid-1',
    status: 'pending_review',
    totalAmount: 6000,
    trade: 'Plumbing',
    projectName: 'Test Project',
    subName: 'Sub Two',
    ownerDisputed: false,
  },
  // (SKY-003 round 5, Finding 8) Compliant A in subUserId, non-compliant
  // B in subId AND the contact link. The old resolver fell back to
  // whichever profile resolved and the compliance check inspected A —
  // so this bid could be awarded on A's paperwork while the money went
  // to B. Now the disagreement fails closed.
  'bids/bid-conflict': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-2',
    subContactId: 'contact-2',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 8000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
    ownerDisputed: false,
  },
  // (SKY-003 round 5, Finding 8) subUserId names a user doc that does
  // not exist; the other fields name the compliant sub-uid-1. The old
  // resolver silently fell back to subId and awarded. Now the missing
  // authoritative owner fails closed.
  'bids/bid-ghost-owner': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: 'ghost-uid-9',
    subId: 'sub-uid-1',
    subContactId: 'contact-1',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 8000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
    ownerDisputed: false,
  },
  'projects/proj-1/bidRequests/br-1': {
    status: 'pending',
    trade: 'Electrical',
    vendors: [
      { linkedUserId: 'sub-uid-1', email: 'sub@test.local', contactId: 'contact-1' },
      { linkedUserId: 'sub-uid-2', email: 'other@test.local', contactId: 'contact-2' },
    ],
  },
  // SKY-003 round 6 (P3): a contact whose linkedUserId stamp has NO
  // linkedVia — an unproven manual claim. It must neither authorize
  // nor contradict an award.
  'contacts/contact-untrusted': { linkedUserId: 'sub-uid-2', email: 'other@test.local' },
  // Bid whose contact link is untrusted: subUserId/subId name compliant
  // sub-uid-1, subContactId names the untrusted contact (linked to
  // sub-uid-2, unproven). The untrusted link must be ignored — the
  // award succeeds on sub-uid-1.
  'bids/bid-untrusted-link': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-1',
    subContactId: 'contact-untrusted',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 5000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
    ownerDisputed: false,
  },
  // Legacy bid (no subUserId): stale subId (no user doc) + a compliant
  // contact link. The old resolver silently dropped the stale subId and
  // awarded on the contact's sub — now it fails closed.
  'bids/bid-stale-subid': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: '',
    subId: 'ghost-uid-9',
    subContactId: 'contact-1',
    submittedByUid: 'gc-uid-1',
    status: 'pending_review',
    totalAmount: 6000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
    ownerDisputed: false,
  },
  // Bid whose contact read throws (the test passes throwPaths).
  'bids/bid-contact-read-fails': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-1',
    subContactId: 'contact-throws',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 5000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
    ownerDisputed: false,
  },
  // Bid for the invitation contactId-without-proof test: the vendor row
  // names ONLY contact-untrusted (no linkedUserId/email). The old
  // contactId arm matched on the id alone; the new arm requires trusted
  // ownership of the contact.
  'bids/bid-invite-contact-noproof': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-1',
    subContactId: 'contact-untrusted',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 5000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
    ownerDisputed: false,
  },
  // Bid for the invitation email-arm tests: no contact id at all, so
  // only the email arm can prove the invitation.
  'bids/bid-email-only-invite': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-1',
    subContactId: '',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 5000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
    ownerDisputed: false,
  },
  // Bid with NO bidRequestId anywhere (legacy bid predating requests).
  'bids/bid-no-request': {
    projectId: 'proj-1',
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-1',
    subContactId: 'contact-1',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 5000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
    ownerDisputed: false,
  },
  // SKY-003 round 8 (Issue 2): bids on other projects for the PM
  // scoping tests. Same compliant vendor as bid-1; the PM is not
  // assigned to proj-2, and proj-3 has no project doc at all.
  'bids/bid-proj-2': {
    bidRequestId: 'br-2',
    projectId: 'proj-2',
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-1',
    subContactId: 'contact-1',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 5000,
    trade: 'Electrical',
    projectName: 'Other Project',
    subName: 'Sub One',
    ownerDisputed: false,
  },
  'bids/bid-proj-3': {
    bidRequestId: 'br-3',
    projectId: 'proj-3',
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-1',
    subContactId: 'contact-1',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 5000,
    trade: 'Electrical',
    projectName: 'Missing Project',
    subName: 'Sub One',
    ownerDisputed: false,
  },
  // SKY-003 round 8 (Issue 7.3): vendor-row provenance for the award
  // invitation check. Both contacts link to the compliant sub-uid-1
  // with NO linkedVia (unproven legacy links). They differ in ONE
  // thing: contact-untrusted-1's email is stale (does not match the
  // sub's verified Auth email), so NOTHING proves the link; 
  // contact-email-proven's email IS the sub's verified Auth email,
  // which is a legitimate provenance base. Both vendor rows carry
  // linkedUserId + contactId and NO email, so the email arm cannot
  // match — only the uid arm (plus the contactId arm) is in play.
  'contacts/contact-untrusted-1': { linkedUserId: 'sub-uid-1', email: 'stale@test.local' },
  'contacts/contact-email-proven': { linkedUserId: 'sub-uid-1', email: 'sub@test.local' },
  'projects/proj-1/bidRequests/br-untrusted-vendor': {
    status: 'pending',
    trade: 'Electrical',
    vendors: [{ linkedUserId: 'sub-uid-1', contactId: 'contact-untrusted-1' }],
  },
  'projects/proj-1/bidRequests/br-email-proven': {
    status: 'pending',
    trade: 'Electrical',
    vendors: [{ linkedUserId: 'sub-uid-1', contactId: 'contact-email-proven' }],
  },
  'bids/bid-award-untrusted-vendor': {
    bidRequestId: 'br-untrusted-vendor',
    projectId: 'proj-1',
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-1',
    subContactId: 'contact-untrusted-1',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 5000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
    ownerDisputed: false,
  },
  'bids/bid-award-email-proven': {
    bidRequestId: 'br-email-proven',
    projectId: 'proj-1',
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-1',
    subContactId: 'contact-email-proven',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 5000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
    ownerDisputed: false,
  },
  // SKY-003 round 10 (D2): a bid whose owner is disputed — the
  // migration stamped ownerDisputed: true when the populated
  // subUserId failed verification. The named sub is compliant and
  // the invitation is fine on purpose: the ONLY thing blocking the
  // award must be the dispute marker.
  'bids/bid-disputed': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-1',
    subContactId: 'contact-1',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 5000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
    ownerDisputed: true,
  },
  // SKY-003 round 11 (Fix 3): a bid with NO ownerDisputed marker at
  // all — a historical bid the migration never verified. The award
  // gate is ownerDisputed === false, so this bid is ineligible even
  // though its owner is compliant and the invitation is fine.
  'bids/bid-unstamped': {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-1',
    subContactId: 'contact-1',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 5000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
  },
};

function setup(seedDocs: Record<string, any> = defaultSeedDocs, throwPaths: string[] = []) {
  const db = makeDb(seedDocs, throwPaths);
  const app = makeApp();
  registerAwardBidRoute(app as any, db as any);
  return {
    db,
    handler: app.routes.get('/api/bids/award') as Handler,
    // SKY-003 round-7 follow-up (F3): the PM approve/deny endpoints
    // are registered by the same module — return their handlers too.
    approveHandler: app.routes.get('/api/pending-sub-assignments/:id/approve') as Handler,
    denyHandler: app.routes.get('/api/pending-sub-assignments/:id/deny') as Handler,
  };
}

function awardBody(bidId: string) {
  return { bidId, projectId: 'proj-1', bidRequestId: 'br-1' };
}

beforeEach(() => {
  jest.clearAllMocks();
  getVerifyMock().mockImplementation(async (_token: string) => ({
    auth_time: 1796582401,
    uid: 'gc-uid-1',
    email: 'gc@skyelinehomes.com',
  }));
  getUserMock().mockImplementation(defaultGetUser);
});

describe('POST /api/bids/award', () => {
  test('GC awards a compliant portal bid (legitimate flow)', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    expect(out.payload.awardedSubUid).toBe('sub-uid-1');
    const bid = db.store.get('bids/bid-1');
    expect(bid.status).toBe('awarded');
    expect(bid.awardedByUserId).toBe('gc-uid-1');
    expect(bid.complianceVerifiedAt).toBe('SERVER_TIMESTAMP');
    const br = db.store.get('projects/proj-1/bidRequests/br-1');
    expect(br.status).toBe('awarded');
    expect(br.awardedBidId).toBe('bid-1');
  });

  test('GC-recorded paper bid checks the VENDOR, not the GC (SKY-003 round 4, P0-4)', async () => {
    // The recorder (GC) is fully compliant; the vendor (sub-uid-2) is
    // missing W-9 and agreement. Under the old resolution order
    // (submittedByUid first) this awarded with 200. Now it must 400
    // with the VENDOR's missing items.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-paper-bad'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.pendingPaperwork).toBe(true);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining(['W-9 tax form', 'Signed Subcontractor Agreement']),
    );
    expect(db.store.get('bids/bid-paper-bad').status).toBe('selected_pending_paperwork');
  });

  test('GC-recorded paper bid with a compliant vendor awards (legitimate staff-recorded bid)', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-paper-good'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.awardedSubUid).toBe('sub-uid-1');
    const bid = db.store.get('bids/bid-paper-good');
    expect(bid.status).toBe('awarded');
    // The GC recorded it, the VENDOR owns it.
    expect(bid.awardedByUserId).toBe('gc-uid-1');
  });

  test('a complianceVerifiedAt stamp on the bid does not pass the gate (fabricated compliance)', async () => {
    // The bid already carries a stamp, but the vendor's user doc is
    // non-compliant. The endpoint re-checks the doc, so the stamp is inert.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-fabricated'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.pendingPaperwork).toBe(true);
    expect(out.payload.missingItems).toEqual(expect.arrayContaining(['W-9 tax form']));
    expect(db.store.get('bids/bid-fabricated').status).toBe('selected_pending_paperwork');
  });

  test('client, designer, and sub cannot award (403)', async () => {
    for (const [uid, email] of [
      ['client-uid-1', 'client@test.local'],
      ['designer-uid-1', 'designer@test.local'],
      ['sub-uid-1', 'sub@test.local'],
    ] as const) {
getVerifyMock().mockImplementation(async (_token: string) => ({ uid, email, auth_time: 1796582401 }));
      const { db, handler } = setup();
      const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer x');
      await handler(req, res);
      expect(res._get().statusCode).toBe(403);
      expect(db.store.get('bids/bid-1').status).toBe('received');
    }
  });

  test('missing auth header -> 401', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-1'));
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(db.store.get('bids/bid-1').status).toBe('received');
  });

  test('GC cannot award a bid stamped ownerDisputed (SKY-003 round 10, D2)', async () => {
    // The migration stamps ownerDisputed: true when a populated
    // subUserId fails verification — the bid's owner is unproven, so
    // it can never be awarded, even though the named sub is compliant
    // and the invitation is fine. Staff must reconcile the owner
    // first; the bid stays unawarded.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-disputed'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/disputed/i);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining(['Bid ownership (disputed — reconcile before awarding)']),
    );
    expect(db.store.get('bids/bid-disputed').status).toBe('received');
  });

  test('PM cannot queue an award for a bid stamped ownerDisputed (SKY-003 round 10, D2)', async () => {
    // A disputed bid cannot even be queued — executeAward would reject
    // it at approval time, so queuing it only creates a dead request.
    // No pendingSubAssignments doc is created for the bid.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'pm-uid-1',
      email: 'pm@test.local',
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-disputed'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/disputed/i);
    expect(db.store.get('bids/bid-disputed').status).toBe('received');
    const queuedForBid = [...db.store.entries()].filter(
      ([key, doc]: [string, any]) => key.startsWith('pendingSubAssignments/') && doc?.bidId === 'bid-disputed',
    );
    expect(queuedForBid).toHaveLength(0);
  });

  test('GC cannot award a bid with NO ownerDisputed marker — award requires explicit false (SKY-003 round 11, Fix 3)', async () => {
    // Award-eligibility decision (round 11, Fix 3): the gate is
    // ownerDisputed === false, not merely !== true. An unstamped bid
    // means the migration never verified its owner — and the D1 award
    // check permits contact-less UID rows under the migration-audit
    // policy — so awarding it would rely on an audit that never ran
    // on it. The named sub is compliant and the invitation is fine on
    // purpose: the ONLY thing blocking the award is the missing
    // marker. Staff must run the migration (which stamps false on
    // verified bids) before awarding.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-unstamped'), 'Bearer <redacted>');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/disputed/i);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining(['Bid ownership (disputed — reconcile before awarding)']),
    );
    expect(db.store.get('bids/bid-unstamped').status).toBe('received');
  });

  test('PM cannot queue an award for a bid with NO ownerDisputed marker (SKY-003 round 11, Fix 3)', async () => {
    // Same explicit-false gate on the queue path: an unstamped bid
    // cannot be queued, or it would only die at approval time.
getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'pm-uid-1',
      email: 'pm@test.local',
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-unstamped'), 'Bearer <redacted>');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/disputed/i);
    expect(db.store.get('bids/bid-unstamped').status).toBe('received');
    const queuedForBid = [...db.store.entries()].filter(
      ([key, doc]: [string, any]) => key.startsWith('pendingSubAssignments/') && doc?.bidId === 'bid-unstamped',
    );
    expect(queuedForBid).toHaveLength(0);
  });

  test('award aborts when the bid amount changes between validation and commit (SKY-003 round 11, Fix 4)', async () => {
    // The tenth review's D2 race: a sub revises a $10,000 bid to
    // $20,000 after validation but before the award commits. The
    // transaction re-reads the bid and re-validates the price, so
    // the award aborts with 409 and nothing is awarded — and the
    // downstream estimate/budget/PO sync never runs on the stale
    // price. The revision is simulated by wrapping the fake's
    // runTransaction: the handler has already validated by the time
    // it calls runTransaction, so mutating the store there is exactly
    // the mid-award window.
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const bid = db.store.get('bids/bid-1');
      db.store.set('bids/bid-1', { ...bid, totalAmount: 20000 });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer <redacted>');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(409);
    expect(out.payload.error).toMatch(/amount changed/i);
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect((db.store.get('projects/proj-1/bidRequests/br-1') as any).status).toBe('pending');
  });

  test('award aborts when the dispute marker flips between validation and commit (SKY-003 round 11, Fix 4)', async () => {
    // Same race, different field: the bid becomes disputed after
    // validation (a migration run stamps it) but before the commit.
    // The transaction re-validates ownerDisputed === false, so the
    // award aborts with 400 and nothing is awarded.
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const bid = db.store.get('bids/bid-1');
      db.store.set('bids/bid-1', { ...bid, ownerDisputed: true });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer <redacted>');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/disputed/i);
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect((db.store.get('projects/proj-1/bidRequests/br-1') as any).status).toBe('pending');
  });

  // SKY-003 round 12 (Fix 3 — complete atomic award authorization):
  // the eleventh review's required regression tests. Each mutates one
  // Firestore-backed eligibility/compliance condition in the
  // mid-award window (between pre-validation and the transaction
  // commit, simulated by wrapping the fake's runTransaction exactly
  // like the round-11 mid-award tests). The transaction re-validates
  // the condition, so the award aborts with 400 and nothing is
  // awarded — and the downstream estimate/budget/PO sync never runs.
  test('award aborts when the W-9 approval is removed between validation and commit (SKY-003 round 12, Fix 3)', async () => {
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const u = db.store.get('users/sub-uid-1');
      db.store.set('users/sub-uid-1', { ...u, w9Filed: false });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer <redacted>');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/no longer eligible/i);
    expect(out.payload.missingItems).toContain('W-9 tax form');
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect((db.store.get('projects/proj-1/bidRequests/br-1') as any).status).toBe('pending');
    // Downstream never ran on the aborted award: no budget item.
    expect(db.store.get('projects/proj-1/budgetItems/Electrical')).toBeUndefined();
  });

  test('award aborts when the insurance is revoked between validation and commit (SKY-003 round 12, Fix 3)', async () => {
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const u = db.store.get('users/sub-uid-1');
      db.store.set('users/sub-uid-1', { ...u, insuranceCurrent: false });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer <redacted>');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/no longer eligible/i);
    expect(out.payload.missingItems).toContain('Certificate of Insurance');
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect((db.store.get('projects/proj-1/bidRequests/br-1') as any).status).toBe('pending');
  });

  test('award aborts when the subcontractor agreement is unsigned between validation and commit (SKY-003 round 12, Fix 3)', async () => {
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const u = db.store.get('users/sub-uid-1');
      db.store.set('users/sub-uid-1', { ...u, agreementSigned: false });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer <redacted>');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/no longer eligible/i);
    expect(out.payload.missingItems).toContain('Signed Subcontractor Agreement');
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect((db.store.get('projects/proj-1/bidRequests/br-1') as any).status).toBe('pending');
  });

  test('award aborts when the subcontractor role is revoked between validation and commit (SKY-003 round 12, Fix 3)', async () => {
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const u = db.store.get('users/sub-uid-1');
      db.store.set('users/sub-uid-1', { ...u, role: 'client' });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer <redacted>');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/no longer eligible/i);
    expect(out.payload.missingItems).toContain('Sub portal account (the awarded vendor is not registered as a subcontractor)');
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect((db.store.get('projects/proj-1/bidRequests/br-1') as any).status).toBe('pending');
  });

  test('award aborts when the vendor is removed from the invitation between validation and commit (SKY-003 round 12, Fix 3)', async () => {
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const br = db.store.get('projects/proj-1/bidRequests/br-1');
      db.store.set('projects/proj-1/bidRequests/br-1', { ...br, vendors: [br.vendors[1]] });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer <redacted>');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/no longer eligible/i);
    expect(out.payload.missingItems).toContain('Bid invitation (the awarded vendor is not on this bid invitation — check the invitation before awarding)');
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect((db.store.get('projects/proj-1/bidRequests/br-1') as any).status).toBe('pending');
  });

  test('award aborts when the contact linkage changes between validation and commit (SKY-003 round 12, Fix 3)', async () => {
    // The bid's contact is re-linked to a DIFFERENT sub mid-award.
    // Pre-validation saw contact-1 proving sub-uid-1; the transaction
    // re-resolves and finds the contact now names sub-uid-2, which
    // conflicts with the authoritative subUserId — so the award
    // aborts instead of paying the vendor the contact now names.
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const c = db.store.get('contacts/contact-1');
      db.store.set('contacts/contact-1', { ...c, linkedUserId: 'sub-uid-2' });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer <redacted>');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/no longer eligible/i);
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect((db.store.get('projects/proj-1/bidRequests/br-1') as any).status).toBe('pending');
  });

  test('award aborts when the bid trade changes to another trade between validation and commit (SKY-003 round 12, Fix 3)', async () => {
    // The bid is re-traded Electrical -> Plumbing mid-award. The
    // request still names Electrical, so the canonical-trade check
    // aborts — the award must not update the plumbing budget with
    // an electrical bid.
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const bid = db.store.get('bids/bid-1');
      db.store.set('bids/bid-1', { ...bid, trade: 'Plumbing' });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer <redacted>');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(409);
    expect(out.payload.error).toMatch(/trade/i);
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect((db.store.get('projects/proj-1/bidRequests/br-1') as any).status).toBe('pending');
    expect(db.store.get('projects/proj-1/budgetItems/Plumbing')).toBeUndefined();
  });

  test('award aborts when the bid request trade changes between validation and commit (SKY-003 round 12, Fix 3)', async () => {
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const br = db.store.get('projects/proj-1/bidRequests/br-1');
      db.store.set('projects/proj-1/bidRequests/br-1', { ...br, trade: 'Plumbing' });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer <redacted>');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(409);
    expect(out.payload.error).toMatch(/trade/i);
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect((db.store.get('projects/proj-1/bidRequests/br-1') as any).status).toBe('pending');
  });

  test('downstream sync uses the bid REQUEST trade, not the bid trade (SKY-003 round 12, Fix 3 — canonical trade)', async () => {
    // The bid's trade is 'electrical' (lowercase) while the request
    // names 'Electrical'. The award succeeds (trades agree
    // case-insensitively) and the budget item is keyed by the
    // request's trade — the bid's casing must not create a second
    // 'electrical' budget item.
    const seed = {
      ...defaultSeedDocs,
      'bids/bid-1': { ...defaultSeedDocs['bids/bid-1'], trade: 'electrical' },
    };
    const { db, handler } = setup(seed);
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer <redacted>');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(db.store.get('bids/bid-1').status).toBe('awarded');
    const item = db.store.get('projects/proj-1/budgetItems/Electrical') as any;
    expect(item).toBeDefined();
    expect(item.trade).toBe('Electrical');
    expect(item.budgetedCost).toBe(5000);
    expect(db.store.get('projects/proj-1/budgetItems/electrical')).toBeUndefined();
  });

  test('a bid request with NO verified trade cannot be awarded — blank trade yields no award, no PO, no estimate/budget mutation (SKY-003 round 13, Fix 3 — MERGE BLOCKER)', async () => {
    // The twelfth review's counterexample: a request with empty trade
    // plus a subcontractor-controlled bid trade of "Plumbing"
    // ($75,000 bid) would sync finances to the wrong trade under the
    // old reqTrade || bidTrade fallback. The award must 409 with
    // "no verified trade" and change nothing downstream. The seeded
    // approved estimate carries a Plumbing line item, so an award
    // that took the bid's trade would visibly mutate it.
    const seed = {
      ...defaultSeedDocs,
      'projects/proj-1/bidRequests/br-1': {
        ...defaultSeedDocs['projects/proj-1/bidRequests/br-1'],
        trade: '',
      },
      'bids/bid-1': { ...defaultSeedDocs['bids/bid-1'], trade: 'Plumbing', totalAmount: 75000 },
      'estimates/est-1': {
        projectId: 'proj-1',
        status: 'approved',
        lineItems: [{ trade: 'Plumbing', subCost: 0 }],
        totalSubCost: 0,
      },
    };
    const { db, handler } = setup(seed);
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer <redacted>');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(409);
    expect(out.payload.error).toMatch(/no verified trade/i);
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect((db.store.get('projects/proj-1/bidRequests/br-1') as any).status).toBe('pending');
    // No estimate mutation: the Plumbing line item keeps subCost 0
    // and gains no awardedBidId.
    const est = db.store.get('estimates/est-1') as any;
    expect(est.lineItems[0].subCost).toBe(0);
    expect(est.lineItems[0].awardedBidId).toBeUndefined();
    // No budget mutation: no budgetItems doc of any trade, and the
    // project doc gains no budget map.
    const budgetItemKeys = [...db.store.keys()].filter((k) => k.startsWith('projects/proj-1/budgetItems/'));
    expect(budgetItemKeys).toEqual([]);
    expect((db.store.get('projects/proj-1') as any).budget).toBeUndefined();
    // No PO: the mocked generatePo is never called (beforeEach clears
    // the mock, so an empty call history pins this run only).
    expect((globalThis as any).__mockGeneratePo).not.toHaveBeenCalled();
  });

  test('award aborts when the bid request trade is wiped between validation and commit (SKY-003 round 13, Fix 3)', async () => {
    // Pre-validation sees a valid 'Electrical' request; the trade is
    // removed before the transaction reads it. The in-transaction
    // check must abort — the award gate cannot rest on the
    // pre-validation snapshot alone.
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const br = db.store.get('projects/proj-1/bidRequests/br-1');
      db.store.set('projects/proj-1/bidRequests/br-1', { ...br, trade: '' });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer <redacted>');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(409);
    expect(out.payload.error).toMatch(/no verified trade/i);
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect((db.store.get('projects/proj-1/bidRequests/br-1') as any).status).toBe('pending');
    expect(db.store.get('projects/proj-1/budgetItems/Electrical')).toBeUndefined();
    expect((globalThis as any).__mockGeneratePo).not.toHaveBeenCalled();
  });

  test('two competing awards against the same request: exactly one wins (SKY-003 round 11, Fix 4)', async () => {
    // Both bids are valid on the same request br-1 (bid-1 $5,000 and
    // bid-paper-good $7,000, both the compliant sub-uid-1). Fired
    // concurrently, both pass pre-validation; the mutex-serialized
    // transactions mean the second re-reads the request AFTER the
    // first committed it to 'awarded' and aborts. Exactly one bid
    // ends awarded, and the request names exactly that winner.
    const { db, handler } = setup();
    const runOne = async (bidId: string) => {
      const { req, res } = makeReqRes(awardBody(bidId), 'Bearer <redacted>');
      await handler(req, res);
      return res._get();
    };
    const [r1, r2] = await Promise.all([runOne('bid-1'), runOne('bid-paper-good')]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 409]);
    const awarded = ['bids/bid-1', 'bids/bid-paper-good'].filter(
      (p) => (db.store.get(p) as any)?.status === 'awarded',
    );
    expect(awarded).toHaveLength(1);
    const reqDoc = db.store.get('projects/proj-1/bidRequests/br-1') as any;
    expect(reqDoc.status).toBe('awarded');
    expect(reqDoc.awardedBidId).toBe(awarded[0].split('/').pop());
  });

  // SKY-003 round 9 (Issue 2): the award handler verifies its own token
  // and must enforce the emergency session cutoff itself — a session
  // from before the cutoff is rejected with 401 before any award write,
  // even though the token is otherwise valid. A post-cutoff session is
  // accepted (every other test in this file).
  test('pre-cutoff session is rejected (401, bid untouched)', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1700000000,
      uid: 'gc-uid-1',
      email: 'gc@skyelinehomes.com',
      email_verified: true,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
    expect(db.store.get('bids/bid-1').status).toBe('received');
  });

  test('PM award queues an approval request instead of awarding', async () => {
getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'pm-uid-1',
      email: 'pm@test.local',
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.pendingApproval).toBe(true);
    expect(out.payload.requestId).toBe('new-req-id');
    expect(db.store.get('bids/bid-1').status).toBe('received');
    const queued = db.store.get('pendingSubAssignments/new-req-id');
    expect(queued.bidId).toBe('bid-1');
    expect(queued.status).toBe('pending');
  });

  test('PM cannot request an award on a project they are not assigned to (SKY-003 round 8, Issue 2)', async () => {
    // proj-2 exists but its assignedUserIds does not include the PM.
    // Note the request body still claims projectId 'proj-1' (an
    // assigned project) — the check uses the BID's own projectId,
    // so the claim does not help. Refused with 403 and no queue row
    // is created for this bid.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'pm-uid-1',
      email: 'pm@test.local',
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-proj-2'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(403);
    expect(db.store.get('bids/bid-proj-2').status).toBe('received');
    const queuedForBid = [...db.store.entries()].filter(
      ([key, doc]: [string, any]) => key.startsWith('pendingSubAssignments/') && doc?.bidId === 'bid-proj-2',
    );
    expect(queuedForBid).toHaveLength(0);
  });

  test('PM cannot request an award when the project doc is missing (SKY-003 round 8, Issue 2)', async () => {
    // proj-3 has no project doc at all — "no record" fails closed
    // instead of being treated as "assigned".
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'pm-uid-1',
      email: 'pm@test.local',
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-proj-3'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(403);
    expect(db.store.get('bids/bid-proj-3').status).toBe('received');
    const queuedForBid = [...db.store.entries()].filter(
      ([key, doc]: [string, any]) => key.startsWith('pendingSubAssignments/') && doc?.bidId === 'bid-proj-3',
    );
    expect(queuedForBid).toHaveLength(0);
  });

  test('bid whose owner is not a sub cannot be awarded (vendor-role guard)', async () => {
    // subUserId names a client; the contact link points at a compliant
    // sub. The authoritative owner must win: the award fails because
    // the OWNER is not a registered subcontractor.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-client-owner'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Sub portal account (the awarded vendor is not registered as a subcontractor)',
      ]),
    );
    expect(db.store.get('bids/bid-client-owner').status).toBe('received');
  });

  test('already-awarded bid -> 409', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-awarded'), 'Bearer x');
    await handler(req, res);
    expect(res._get().statusCode).toBe(409);
    expect(db.store.get('bids/bid-awarded').status).toBe('awarded');
  });

  test('unknown bid -> 404', async () => {
    const { handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-missing'), 'Bearer x');
    await handler(req, res);
    expect(res._get().statusCode).toBe(404);
  });

  test('contact-link fallback still resolves the vendor when subUserId is empty', async () => {
    // Old paper bid with no subUserId: resolution falls through to the
    // contact link → sub-uid-2, non-compliant → 400 with their gaps.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-contact-only'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.pendingPaperwork).toBe(true);
    expect(out.payload.missingItems).toEqual(expect.arrayContaining(['W-9 tax form']));
    expect(db.store.get('bids/bid-contact-only').status).toBe('selected_pending_paperwork');
  });

  test('conflicting ownership fields fail closed: compliant A vs non-compliant B is NOT awarded (SKY-003 round 5, Finding 8)', async () => {
    // subUserId names compliant sub-uid-1; subId AND the contact link
    // name non-compliant sub-uid-2. The endpoint must not award using
    // whichever profile happens to be compliant — it fails with a
    // reconcile message and the bid stays unawarded.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-conflict'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid ownership conflict (the bid names different subcontractors — reconcile before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-conflict').status).toBe('received');
  });

  test('subUserId naming a missing user doc fails closed — no silent fallback to subId (SKY-003 round 5, Finding 8)', async () => {
    // subUserId is a ghost uid; subId/contact name the compliant
    // sub-uid-1. The old resolver fell back to subId and awarded. Now
    // the missing authoritative owner blocks the award.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-ghost-owner'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Sub portal account (bid owner record not found — reconcile the bid before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-ghost-owner').status).toBe('received');
  });

  test('vendor not on the bid invitation cannot be awarded (SKY-003 round 5, Finding 8)', async () => {
    // The bid request's vendors array names only sub-uid-2; the bid's
    // vendor is compliant sub-uid-1. The invitation check blocks the
    // award even though the vendor is fully compliant.
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'projects/proj-1/bidRequests/br-1': {
        status: 'pending',
        trade: 'Electrical',
        vendors: [{ linkedUserId: 'sub-uid-2', email: 'other@test.local', contactId: 'contact-2' }],
      },
    });
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid invitation (the awarded vendor is not on this bid invitation — check the invitation before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-1').status).toBe('received');
  });

  test('caller bidRequestId disagreeing with the bid is rejected — the bid own request is authoritative (SKY-003 round-5 follow-up)', async () => {
    // Claude's round-5 verification proof: awarding bid-1 (whose own
    // request br-1 invites only sub-uid-2) while passing bidRequestId
    // 'br-2' (which invites sub-uid-1) returned 200 and marked br-2
    // awarded. The bid's own bidRequestId is now authoritative — a
    // mismatch fails, and neither request is marked awarded.
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'bids/bid-1': {
        ...defaultSeedDocs['bids/bid-1'],
      },
      'projects/proj-1/bidRequests/br-1': {
        status: 'pending',
        trade: 'Electrical',
        vendors: [{ linkedUserId: 'sub-uid-2', email: 'other@test.local', contactId: 'contact-2' }],
      },
      'projects/proj-1/bidRequests/br-2': {
        status: 'pending',
        trade: 'Electrical',
        vendors: [{ linkedUserId: 'sub-uid-1', email: 'sub@test.local', contactId: 'contact-1' }],
      },
    });
    const { req, res } = makeReqRes({ bidId: 'bid-1', projectId: 'proj-1', bidRequestId: 'br-2' }, 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/mismatch/i);
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect(db.store.get('projects/proj-1/bidRequests/br-2').status).toBe('pending');
    expect(db.store.get('projects/proj-1/bidRequests/br-1').status).toBe('pending');
  });

  test('invitation check still runs when the caller omits bidRequestId — the bid own request is used (SKY-003 round-5 follow-up)', async () => {
    // Same br-1 (the bid's vendor is not invited), but the caller
    // passes no bidRequestId at all. The old code skipped the check
    // entirely; the bid's own bidRequestId now drives it.
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'bids/bid-1': {
        ...defaultSeedDocs['bids/bid-1'],
      },
      'projects/proj-1/bidRequests/br-1': {
        status: 'pending',
        trade: 'Electrical',
        vendors: [{ linkedUserId: 'sub-uid-2', email: 'other@test.local', contactId: 'contact-2' }],
      },
    });
    const { req, res } = makeReqRes({ bidId: 'bid-1', projectId: 'proj-1' }, 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid invitation (the awarded vendor is not on this bid invitation — check the invitation before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-1').status).toBe('received');
  });

  test('untrusted contact link does NOT contradict the authoritative owner — award succeeds (SKY-003 round 6, P3a)', async () => {
    // subUserId/subId name compliant sub-uid-1; the contact link names
    // sub-uid-2 but with NO linkedVia (an unproven manual claim). The
    // untrusted link makes no claim, so there is no conflict — the
    // award succeeds on sub-uid-1. Contrast with bid-conflict, where
    // the SAME link shape WITH trusted linkedVia fails closed.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-untrusted-link'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    expect(out.payload.awardedSubUid).toBe('sub-uid-1');
    expect(db.store.get('bids/bid-untrusted-link').status).toBe('awarded');
  });

  test('failed contact read fails closed — never treated as absent (SKY-003 round 6, P3a)', async () => {
    // The contact read throws. The old code swallowed the error and
    // treated the link as absent, so the award proceeded on subUserId
    // with no way to know the link disagreed. Now it fails with a
    // reconcile message and the bid stays unawarded.
    const { db, handler } = setup(defaultSeedDocs, ['contacts/contact-throws']);
    const { req, res } = makeReqRes(awardBody('bid-contact-read-fails'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid ownership conflict (the subcontractor contact record could not be read — reconcile before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-contact-read-fails').status).toBe('received');
  });

  test('stale subId in a legacy bid fails closed even when the contact link resolves to a compliant sub (SKY-003 round 6, P3b)', async () => {
    // No subUserId; subId names a user doc that does not exist, while
    // the contact link resolves to compliant sub-uid-1. The old legacy
    // fallback silently dropped the stale subId and awarded on the
    // contact's sub. Now the populated-but-unresolved identifier fails
    // closed with a reconcile message.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-stale-subid'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid ownership conflict (the bid names a subcontractor (subId) whose portal account no longer exists — reconcile before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-stale-subid').status).toBe('pending_review');
  });

  test('invitation contactId match without ownership proof does NOT invite (SKY-003 round 6, P3c)', async () => {
    // The vendor row names ONLY contact-untrusted (no linkedUserId,
    // no email) and the bid's subContactId is that contact — but the
    // contact's link to sub-uid-2 is unproven (no linkedVia), so the
    // resolved sub (sub-uid-1) does NOT own it. The old contactId arm
    // matched on the id alone and awarded; the new arm requires trusted
    // ownership.
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'projects/proj-1/bidRequests/br-1': {
        status: 'pending',
        trade: 'Electrical',
        vendors: [{ contactId: 'contact-untrusted' }],
      },
    });
    const { req, res } = makeReqRes(awardBody('bid-invite-contact-noproof'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid invitation (the awarded vendor is not on this bid invitation — check the invitation before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-invite-contact-noproof').status).toBe('received');
  });

  test('invitation email arm admits the resolved sub verified Auth email (SKY-003 round 6, P3c)', async () => {
    // The vendor row carries ONLY an email; it equals the resolved
    // sub's VERIFIED Auth email, so the invitation is proven and the
    // award succeeds.
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'projects/proj-1/bidRequests/br-1': {
        status: 'pending',
        trade: 'Electrical',
        vendors: [{ email: 'sub@test.local' }],
      },
    });
    const { req, res } = makeReqRes(awardBody('bid-email-only-invite'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    expect(out.payload.awardedSubUid).toBe('sub-uid-1');
    expect(db.store.get('bids/bid-email-only-invite').status).toBe('awarded');
  });

  test('invitation email arm rejects an UNVERIFIED Auth email (SKY-003 round 6, P3c)', async () => {
    // Same email-only row, but the resolved sub's Auth email is
    // unverified — anyone can register with someone else's unregistered
    // address, so the match proves nothing and the award is blocked.
    getUserMock().mockImplementation(async (uid: string) => {
      if (uid === 'sub-uid-1') return { uid, email: 'sub@test.local', emailVerified: false };
      return defaultGetUser(uid);
    });
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'projects/proj-1/bidRequests/br-1': {
        status: 'pending',
        trade: 'Electrical',
        vendors: [{ email: 'sub@test.local' }],
      },
    });
    const { req, res } = makeReqRes(awardBody('bid-email-only-invite'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid invitation (the awarded vendor is not on this bid invitation — check the invitation before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-email-only-invite').status).toBe('received');
  });

  test('vendor row with an untrusted link is NOT accepted for award (SKY-003 round 8, Issue 7.3 / ChatGPT test 3)', async () => {
    // The vendors[] row names the compliant sub-uid-1 via linkedUserId,
    // but the ONLY backing is contact-untrusted-1: a legacy link with
    // no linkedVia and a stale email that does not match the sub's
    // verified Auth email. The old uid arm trusted the row outright
    // and this award SUCCEEDED; the new arm requires the contact to
    // prove the uid, so the award must fail on the invitation. The
    // bid itself is untouched.
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ bidId: 'bid-award-untrusted-vendor', projectId: 'proj-1', bidRequestId: 'br-untrusted-vendor' }, 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid invitation (the awarded vendor is not on this bid invitation — check the invitation before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-award-untrusted-vendor').status).toBe('received');
  });

  test('vendor row whose contact email matches the verified Auth email IS accepted for award (SKY-003 round 8, Issue 7.3 control)', async () => {
    // Same shape as the untrusted-row test — linkedUserId + contactId,
    // no linkedVia, no row email — but contact-email-proven's email IS
    // the resolved sub's verified Auth email, which is a legitimate
    // provenance base (the same base contactLinkTrusted() uses). The
    // fix must not over-block: this award succeeds.
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ bidId: 'bid-award-email-proven', projectId: 'proj-1', bidRequestId: 'br-email-proven' }, 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    expect(out.payload.awardedSubUid).toBe('sub-uid-1');
    expect(db.store.get('bids/bid-award-email-proven').status).toBe('awarded');
  });

  test('award rejects a conflicting linked UID despite a matching verified email (SKY-003 round 10, D1)', async () => {
    // The vendor row's linkedUserId names sub-uid-2, but its email is
    // sub-uid-1's VERIFIED Auth email. The old invitation loop fell
    // through to the email arm and admitted sub-uid-1; the shared
    // resolver makes the populated linked UID authoritative, so no
    // weaker claim rescues the conflict — the award is blocked on the
    // invitation, and the bid stays unawarded.
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'projects/proj-1/bidRequests/br-1': {
        status: 'pending',
        trade: 'Electrical',
        vendors: [{ linkedUserId: 'sub-uid-2', email: 'sub@test.local', contactId: 'contact-2' }],
      },
    });
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid invitation (the awarded vendor is not on this bid invitation — check the invitation before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-1').status).toBe('received');
  });

  test('bid with no bid request anywhere fails closed — the invitation check is required (SKY-003 round 6, P3d)', async () => {
    // The bid carries no bidRequestId and the caller passes none. The
    // old code skipped the invitation check entirely and awarded; now
    // a missing bid request fails closed with a reconcile message.
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ bidId: 'bid-no-request', projectId: 'proj-1' }, 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid request (this bid has no bid request — reconcile the bid before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-no-request').status).toBe('received');
  });

  test('bid request that does not exist fails closed (SKY-003 round 6, P3d)', async () => {
    // SKY-003 round 7 (P1, D1): the bid must carry its OWN bidRequestId
    // for this path to be reached — a bid with no bidRequestId at all
    // fails earlier with the "has no bid request" reconcile message
    // (see the caller-supplied-request test below). Here the bid names
    // 'br-missing' and the caller agrees, so the missing request doc
    // itself is what fails closed.
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'bids/bid-no-request': { ...defaultSeedDocs['bids/bid-no-request'], bidRequestId: 'br-missing' },
    });
    const { req, res } = makeReqRes(
      { bidId: 'bid-no-request', projectId: 'proj-1', bidRequestId: 'br-missing' },
      'Bearer x',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid request (the bid request for this bid was not found — reconcile the bid before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-no-request').status).toBe('received');
  });

  test('bid request with no vendors array fails closed (SKY-003 round 6, P3d)', async () => {
    // The request exists but carries no vendors array — the old code
    // skipped the check ("cannot be checked") and awarded. Now it
    // fails closed with a reconcile message.
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'projects/proj-1/bidRequests/br-1': {
        status: 'pending',
        trade: 'Electrical',
      },
    });
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid invitation (this bid request has no invited vendors — reconcile the bid before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-1').status).toBe('received');
  });

  test('caller-supplied bidRequestId is ignored when the bid has none — legacy bid fails closed (SKY-003 round 7, P1 D1 / ad627d7)', async () => {
    // The D1 hole: a staff caller could supply an unrelated VALID
    // invitation request for a legacy bid lacking bidRequestId, and the
    // award checked — and marked awarded — that unrelated request.
    // Caller-supplied IDs are now claims to check, never values to
    // use: the bid has no bidRequestId of its own, so it fails closed
    // even though the caller named br-1 (which exists and invites the
    // vendor). br-1 must stay pending.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { bidId: 'bid-no-request', projectId: 'proj-1', bidRequestId: 'br-1' },
      'Bearer x',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid request (this bid has no bid request — reconcile the bid before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-no-request').status).toBe('received');
    expect(db.store.get('projects/proj-1/bidRequests/br-1').status).toBe('pending');
  });

  test('wrong-project award attempt fails — the bid own projectId is authoritative (SKY-003 round 7, P1 D1)', async () => {
    // The bid belongs to proj-2; the caller passes proj-1. The old
    // code loaded the request (and marked it awarded) under the
    // CALLER's projectId. Now the project mismatch fails before any
    // compliance or invitation check runs, and br-1 stays pending.
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'bids/bid-1': { ...defaultSeedDocs['bids/bid-1'], projectId: 'proj-2' },
    });
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/mismatch/i);
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect(db.store.get('projects/proj-1/bidRequests/br-1').status).toBe('pending');
  });

  test('bid with no projectId fails closed (SKY-003 round 7, P1 D1)', async () => {
    // The bid has its own bidRequestId but no project of its own — the
    // request cannot be loaded from the bid's association, so the award
    // fails closed instead of trusting the caller's projectId.
    const { projectId: _dropped, ...bidWithoutProject } = defaultSeedDocs['bids/bid-1'] as Record<string, any>;
    expect(_dropped).toBe('proj-1');
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'bids/bid-1': bidWithoutProject,
    });
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid project (this bid has no project — reconcile the bid before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect(db.store.get('projects/proj-1/bidRequests/br-1').status).toBe('pending');
  });

  test('failed submitter-profile read fails closed — never treated as absent (SKY-003 round 7, P1 D2)', async () => {
    // The bid's submittedByUid names sub-uid-2, whose profile read
    // throws. The old code swallowed the error and treated the
    // submitter as absent — the award then proceeded on sub-uid-1
    // with no way to know the submitter disagreed. Now a populated
    // submittedByUid that cannot be read fails closed with a
    // reconcile message and the bid stays unawarded. (Pin: under the
    // old code this exact setup returned 200.)
    const { db, handler } = setup(
      {
        ...defaultSeedDocs,
        'bids/bid-1': { ...defaultSeedDocs['bids/bid-1'], submittedByUid: 'sub-uid-2' },
      },
      ['users/sub-uid-2'],
    );
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid ownership conflict (the submitter record for this bid could not be read — reconcile before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-1').status).toBe('received');
  });

  // SKY-003 round 7 (P2): the award endpoint independently validates
  // the amount before awarding — a zero, negative, non-finite, or
  // non-numeric total must never be awarded, even if it got onto the
  // bid before the rules hardened. Each case pins the guard: without
  // it, the award succeeds and the bad number flows into the estimate
  // reconciliation, budget sync, and PO.
  test.each([
    ['zero totalAmount', { totalAmount: 0 }],
    ['negative totalAmount', { totalAmount: -500 }],
    ['non-finite totalAmount (NaN)', { totalAmount: Number.NaN }],
    ['non-numeric totalAmount (string)', { totalAmount: '5000' as unknown as number }],
  ])('award with %s fails — amount validated before awarding (SKY-003 round 7, P2)', async (_label, override) => {
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'bids/bid-1': { ...defaultSeedDocs['bids/bid-1'], ...override },
    });
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/amount/i);
    expect(db.store.get('bids/bid-1').status).toBe('received');
  });

  test('award with no totalAmount at all fails (SKY-003 round 7, P2)', async () => {
    const { totalAmount: _dropped, ...bidWithoutAmount } = defaultSeedDocs['bids/bid-1'] as Record<string, any>;
    expect(_dropped).toBe(5000);
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'bids/bid-1': bidWithoutAmount,
    });
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/amount/i);
    expect(db.store.get('bids/bid-1').status).toBe('received');
  });
});

describe('POST /api/pending-sub-assignments/:id/approve and /deny (SKY-003 round-7 follow-up, F3)', () => {
  // ChatGPT's sixth review explicitly asked for dedicated tests of the
  // PM approve/deny HTTP plumbing: auth, role gating, 404/409 handling,
  // status transitions, and approve surfacing a compliance failure while
  // leaving the request pending (so it can be retried once the sub is
  // compliant). The award itself runs through executeAward, so the
  // vendor-resolution/compliance pins above apply here too.
  const pendingSeeds: Record<string, any> = {
    'pendingSubAssignments/req-1': {
      bidId: 'bid-1', projectId: 'proj-1', bidRequestId: 'br-1',
      status: 'pending', requestedByUid: 'pm-uid-1',
    },
    'pendingSubAssignments/req-bad': {
      bidId: 'bid-paper-bad', projectId: 'proj-1', bidRequestId: 'br-1',
      status: 'pending', requestedByUid: 'pm-uid-1',
    },
    'pendingSubAssignments/req-resolved': {
      bidId: 'bid-1', projectId: 'proj-1', bidRequestId: 'br-1',
      status: 'approved', requestedByUid: 'pm-uid-1', resolvedByUid: 'gc-uid-1',
    },
  };

  function seedWithPending(): Record<string, any> {
    return { ...defaultSeedDocs, ...pendingSeeds };
  }

  test('GC approves a pending request and the award executes', async () => {
    const { db, approveHandler } = setup(seedWithPending());
    const { req, res } = makeReqRes({}, 'Bearer x');
    req.params = { id: 'req-1' };
    await approveHandler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    expect(out.payload.awardedSubUid).toBe('sub-uid-1');
    const queued = db.store.get('pendingSubAssignments/req-1');
    expect(queued.status).toBe('approved');
    expect(queued.resolvedByUid).toBe('gc-uid-1');
    expect(queued.awardedSubUid).toBe('sub-uid-1');
    expect(db.store.get('bids/bid-1').status).toBe('awarded');
    expect(db.store.get('projects/proj-1/bidRequests/br-1').status).toBe('awarded');
  });

  test('approve with a non-compliant sub surfaces the failure and leaves the request pending', async () => {
    // bid-paper-bad's vendor (sub-uid-2) is missing W-9 and agreement.
    // The approve must 400 with their gaps and NOT resolve the request,
    // so it can be retried once the sub is compliant.
    const { db, approveHandler } = setup(seedWithPending());
    const { req, res } = makeReqRes({}, 'Bearer x');
    req.params = { id: 'req-bad' };
    await approveHandler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.pendingPaperwork).toBe(true);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining(['W-9 tax form', 'Signed Subcontractor Agreement']),
    );
    expect(db.store.get('pendingSubAssignments/req-bad').status).toBe('pending');
    expect(db.store.get('bids/bid-paper-bad').status).toBe('selected_pending_paperwork');
  });

  test('approve fails for a bid that became disputed after queuing and leaves the request pending (SKY-003 round 10, D2)', async () => {
    // The PM queued the award while the owner verified; the migration
    // has since stamped the bid ownerDisputed. executeAward rejects
    // it at approval time, so the request stays pending for staff to
    // reconcile — it is not resolved and the bid is not awarded.
    const { db, approveHandler } = setup({
      ...seedWithPending(),
      'pendingSubAssignments/req-disputed': {
        bidId: 'bid-disputed', projectId: 'proj-1', bidRequestId: 'br-1',
        status: 'pending', requestedByUid: 'pm-uid-1',
      },
    });
    const { req, res } = makeReqRes({}, 'Bearer x');
    req.params = { id: 'req-disputed' };
    await approveHandler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/disputed/i);
    expect(db.store.get('pendingSubAssignments/req-disputed').status).toBe('pending');
    expect(db.store.get('bids/bid-disputed').status).toBe('received');
  });

  test('PM cannot approve their own queued request (403)', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'pm-uid-1',
      email: 'pm@test.local',
    }));
    const { db, approveHandler } = setup(seedWithPending());
    const { req, res } = makeReqRes({}, 'Bearer x');
    req.params = { id: 'req-1' };
    await approveHandler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(db.store.get('pendingSubAssignments/req-1').status).toBe('pending');
    expect(db.store.get('bids/bid-1').status).toBe('received');
  });

  test('GC denies a pending request and records the reason', async () => {
    const { db, denyHandler } = setup(seedWithPending());
    const { req, res } = makeReqRes({ reason: 'too expensive' }, 'Bearer x');
    req.params = { id: 'req-1' };
    await denyHandler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    const queued = db.store.get('pendingSubAssignments/req-1');
    expect(queued.status).toBe('denied');
    expect(queued.resolvedByUid).toBe('gc-uid-1');
    expect(queued.denyReason).toBe('too expensive');
    expect(db.store.get('bids/bid-1').status).toBe('received');
  });

  test('sub cannot deny (403)', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-1',
      email: 'sub@test.local',
    }));
    const { db, denyHandler } = setup(seedWithPending());
    const { req, res } = makeReqRes({ reason: 'no' }, 'Bearer x');
    req.params = { id: 'req-1' };
    await denyHandler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(db.store.get('pendingSubAssignments/req-1').status).toBe('pending');
  });

  test('approve/deny of an already-resolved request -> 409', async () => {
    const { approveHandler } = setup(seedWithPending());
    const { req: reqA, res: resA } = makeReqRes({}, 'Bearer x');
    reqA.params = { id: 'req-resolved' };
    await approveHandler(reqA, resA);
    expect(resA._get().statusCode).toBe(409);

    const { denyHandler } = setup(seedWithPending());
    const { req: reqD, res: resD } = makeReqRes({ reason: 'late' }, 'Bearer x');
    reqD.params = { id: 'req-resolved' };
    await denyHandler(reqD, resD);
    expect(resD._get().statusCode).toBe(409);
  });

  test('approve/deny of a missing request -> 404', async () => {
    const { approveHandler } = setup(seedWithPending());
    const { req: reqA, res: resA } = makeReqRes({}, 'Bearer x');
    reqA.params = { id: 'req-missing' };
    await approveHandler(reqA, resA);
    expect(resA._get().statusCode).toBe(404);

    const { denyHandler } = setup(seedWithPending());
    const { req: reqD, res: resD } = makeReqRes({}, 'Bearer x');
    reqD.params = { id: 'req-missing' };
    await denyHandler(reqD, resD);
    expect(resD._get().statusCode).toBe(404);
  });

  test('approve/deny without auth -> 401', async () => {
    const { approveHandler } = setup(seedWithPending());
    const { req: reqA, res: resA } = makeReqRes({});
    reqA.params = { id: 'req-1' };
    await approveHandler(reqA, resA);
    expect(resA._get().statusCode).toBe(401);

    const { denyHandler } = setup(seedWithPending());
    const { req: reqD, res: resD } = makeReqRes({});
    reqD.params = { id: 'req-1' };
    await denyHandler(reqD, resD);
    expect(resD._get().statusCode).toBe(401);
  });
});

describe('Selected — pending paperwork smoke (Dec 16 ship, tested Dec 17)', () => {
  const seedWithEstimate = (): Record<string, any> => ({
    ...defaultSeedDocs,
    'estimates/est-1': {
      projectId: 'proj-1',
      status: 'approved',
      lineItems: [{ trade: 'Electrical', subCost: 1111 }],
    },
  });

  test('selection creates NO PO, NO budget/estimate sync; competing award blocked; finalize after paperwork does all three once', async () => {
    const { db, handler } = setup(seedWithEstimate());
    const poMock = (globalThis as any).__mockGeneratePo;

    // 1. Award attempt on the non-compliant vendor -> selected, not awarded.
    const sel = makeReqRes(awardBody('bid-fabricated'), 'Bearer <redacted>');
    await handler(sel.req, sel.res);
    expect(sel.res._get().statusCode).toBe(200);
    expect(sel.res._get().payload.pendingPaperwork).toBe(true);
    expect(db.store.get('bids/bid-fabricated').status).toBe('selected_pending_paperwork');
    const reqDoc = db.store.get('projects/proj-1/bidRequests/br-1');
    expect(reqDoc.status).toBe('selected_pending_paperwork');
    expect(reqDoc.selectedBidId).toBe('bid-fabricated');
    expect(reqDoc.awardedBidId).toBeUndefined();

    // No PO / no money sync while paperwork is missing.
    expect(poMock).not.toHaveBeenCalled();
    expect(db.store.get('projects/proj-1/budgetItems/Electrical')).toBeUndefined();
    expect(db.store.get('projects/proj-1').budget).toBeUndefined();
    expect(db.store.get('estimates/est-1').lineItems[0].subCost).toBe(1111);
    expect(db.store.get('bids/bid-fabricated').complianceVerifiedAt).toBe('2026-01-01T00:00:00Z');

    // 2. Re-awarding the same bid while still non-compliant stays pending, still no PO.
    const again = makeReqRes(awardBody('bid-fabricated'), 'Bearer <redacted>');
    await handler(again.req, again.res);
    expect(again.res._get().payload.pendingPaperwork).toBe(true);
    expect(poMock).not.toHaveBeenCalled();

    // 3. A competing compliant bid cannot jump the selected winner.
    const rival = makeReqRes(awardBody('bid-1'), 'Bearer <redacted>');
    await handler(rival.req, rival.res);
    expect(rival.res._get().statusCode).toBe(409);
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect(poMock).not.toHaveBeenCalled();

    // 4. Paperwork arrives -> same award call finalizes: PO + syncs happen now.
    db.store.set('users/sub-uid-2', {
      ...db.store.get('users/sub-uid-2'),
      w9Filed: true,
      agreementSigned: true,
      contractorLicenseNumber: 'SUB-LIC-2',
    });
    const fin = makeReqRes(awardBody('bid-fabricated'), 'Bearer <redacted>');
    await handler(fin.req, fin.res);
    expect(fin.res._get().statusCode).toBe(200);
    expect(fin.res._get().payload.pendingPaperwork).not.toBe(true);
    expect(db.store.get('bids/bid-fabricated').status).toBe('awarded');
    expect(db.store.get('bids/bid-fabricated').paperworkMissingItems).toEqual([]);
    expect(db.store.get('projects/proj-1/bidRequests/br-1').status).toBe('awarded');
    expect(poMock).toHaveBeenCalledTimes(1);
    expect(db.store.get('projects/proj-1/budgetItems/Electrical').budgetedCost).toBe(4000);
    expect(db.store.get('estimates/est-1').lineItems[0].subCost).toBe(4000);
  });
});
