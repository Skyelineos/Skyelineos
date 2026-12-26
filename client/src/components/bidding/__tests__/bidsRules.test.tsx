/**
 * Bid rules regression tests (SKY-003 fixes round).
 *
 * Exercises the REAL firestore.rules in the Firestore emulator with the
 * client SDK, as three different signed-in users. No mocks of the rules:
 * the emulator loads the repo's firestore.rules, and the test signs in
 * REAL users through the Auth emulator.
 *
 * What is proven here:
 *  1. A direct create with visibleToClient: true is DENIED (rules guard,
 *     Dec 8 fixes round). Before the guard, any signed-in user could do it
 *     — the API route strips the flag, but direct Firestore writes bypass
 *     the API.
 *  2. (SKY-003 round 8: API-only submission, ChatGPT seventh review,
 *     Issue 1) A direct create by a SUB is now DENIED, even with the
 *     old portal-fallback shape that rounds 2–6 allowed. Bids are
 *     submitted ONLY through /api/bids/submit, which checks trusted
 *     contact provenance and vendor-row authorization; the direct
 *     path could be satisfied by a uid inherited through a legacy
 *     contact link, and the portal fallback fired exactly when the
 *     API rejected the submission. Staff (GC) direct create is still
 *     allowed — RecordManualBidModal runs as the GC user.
 *  2b. (SKY-003 round 8, Issue 1) A sub whose uid sits in a request's
 *     invitedSubIds ONLY through legacy inheritance (br-stale: no
 *     vendor row, no contact — the uid propagated from a legacy
 *     contact's unproven linkedUserId) cannot create a bid directly.
 *     Under the old narrowed rule that write succeeded.
 *  3. A sub updating their own bid to set visibleToClient: true is DENIED.
 *  4. A GC direct create with visibleToClient: true is DENIED (the create
 *     guard applies to all roles).
 *  5. A client CANNOT read a bid even with visibleToClient: true — there
 *     is no client read carve-out for bids on main. The exposure the guard
 *     closes is LATENT: it becomes live only when PR #127's client Bids
 *     tab ships.
 *  6. (SKY-003 round 2, superseded by round 8) The
 *     .get('visibleToClient', false) default used to keep the portal
 *     fallback's exact shape working; round 8 removed the fallback,
 *     so a create with the flag set to false explicitly is now
 *     denied for subs just like a create without the flag.
 *  7. (SKY-003 round 2) GC publish is constrained: a GC CANNOT make a
 *     received, non-compliant bid client-visible, but CAN publish an
 *     awarded + compliance-verified bid. A PM cannot publish at all.
 *  8. (SKY-003 round 2) Create narrowing: a sub cannot create a bid for
 *     someone else (subUserId != uid), cannot omit bidRequestId, cannot
 *     smuggle complianceVerifiedAt or a spoofed submittedByUid, and cannot
 *     create with status 'awarded'. A GC CAN create with status
 *     'pending_review' (the manual modal's shape).
 *  9. (SKY-003 round 3) No direct transition into 'awarded': a GC cannot
 *     fabricate award + publish in one write, and cannot flip a received
 *     bid to 'awarded' even with a compliance stamp — only the server
 *     awards. A GC CAN still edit an already-awarded bid without
 *     touching the flag, and CAN still publish an awarded + stamped bid
 *     by changing ONLY the flag.
 * 10. (SKY-003 round 3; superseded by round 8) A client or designer
 *     cannot create a bid even with subUserId set to their own uid.
 *     Round 3 proved it through the non-staff branch's isSub()
 *     requirement; round 8 removed that branch, so they are now
 *     denied because direct create is staff-only. A sub cannot
 *     create against a bid request that does not exist, cannot create
 *     when they were never invited (not on invitedSubIds), cannot
 *     create with a zero/negative amount, and cannot create with an
 *     empty bidRequestId. The GC manual-modal shape (vendor contact
 *     id + linked uid, status 'pending_review') still creates — the
 *     invitation check passes through the contact id. (Round 8: the client/designer
 *     tests no longer isolate an isSub() clause — there is no
 *     non-staff create branch anymore; they are denied because
 *     direct create is staff-only.)
 * 11. (SKY-003 round-8 follow-up, Fix 1) A bid stamped
 *     ownerDisputed: true cannot be read or updated by the sub named
 *     in its subUserId — the migration stamps the marker when a
 *     populated subUserId fails verification, and the rules deny
 *     disputed bids to subs. GC can still read (and fix) a disputed
 *     bid; ownerDisputed: false restores the sub's read.
 * 12. (SKY-003 round-8 follow-up, Fix 2) A PM cannot create, update,
 *     or delete a bid request on a project they are not assigned to.
 *     A PM CAN create and update one on an assigned project; delete
 *     is GC/admin only even there. GC can create, update, and delete
 *     a bid request on any project.
 * 13. (SKY-003 round 10, C1) A manual bid's subContactId/subUserId
 *     must name the same subcontractor: the contact doc named by
 *     subContactId must link to the stamped subUserId (or both fields
 *     name the same uid, or subUserId is '' for an unlinked vendor).
 *     A conflicting pair is denied at create.
 * 14. (SKY-003 round 10, C2) The My Bids query carries the explicit
 *     ownerDisputed == false filter (the read rule requires it, so a
 *     query without it is denied as a whole once a disputed bid exists
 *     for the sub). ownerDisputed is locked for PM/sub updates — only
 *     GC/admin clear it while reconciling a disputed bid.
 * 15. (SKY-003 round 13, Fix 4) Production write suspension: while
 *     system/maintenance says bidsWriteSuspended == true, a GC direct
 *     bid create AND a GC bid-request update are both denied; clearing
 *     the flag lets the same create succeed. Only an admin may write
 *     the flag doc — a GC write to it is denied. The flag is flipped
 *     through the client SDK as the admin user (the runbook path),
 *     and try/finally clears it so no later test sees a suspended
 *     emulator. This suite cannot run locally (no Java) — CI is the
 *     gate, like every emulator test in this file.
 * 16. (Facet verify, Dec 18 2026) subTakeoffs isolation: a sub trusted
 *     on a bid request CAN create their own takeoff against it (the
 *     TakeoffStudio openSeedPlan shape); an uninvited sub cannot; the
 *     invited sub cannot claim another project, an empty
 *     projectId/bidRequestId, or a null bidRequestId; another sub and
 *     an unassigned PM cannot read the takeoff (assigned PM and GC
 *     can); the owner can update measurements but cannot change
 *     projectId, bidRequestId, or subUserId.
 *
 * RUN: `npm run test:bids-rules`
 * (firebase emulators:exec --project demo-skyelineos-test --only
 * firestore,auth — do NOT run plain `jest` on this file; without the
 * emulators the sign-in calls fail.)
 *
 * Seeding uses the emulator REST APIs with `Authorization: Bearer owner`
 * (the documented emulator bypass for test seeding). REST calls go through
 * `node:http` (see testUtils/emulatorHttp): fetch() is undefined under
 * jsdom (proven Dec 8, 2026 — SKY-003 fixes round).
 */
import { describe, test, expect, jest, beforeAll, afterAll } from '@jest/globals';
import http from 'node:http';
import { deleteApp, type FirebaseApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword, signOut, type Auth } from 'firebase/auth';
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  query,
  where,
  getDocs,
  terminate,
  type Firestore,
} from 'firebase/firestore';
import {
  assertEmulatorSafe,
  emulatorSignUp,
  emulatorVerifyEmail,
  emulatorCreateDoc,
} from '@/testUtils/emulatorHttp';
// Side-effect import ON PURPOSE: it is what runs the jest.mock factory
// below. jest.mock factories are lazy — they run only when something
// requires the mocked module. In the listener-lifecycle test,
// SignoffQueueCard imports '@/lib/firebase', so the factory runs; in
// THIS file nothing did (not this test, not testUtils/emulatorHttp, and
// jest.config.cjs has no setupFiles). __skyelineosTestFirebase was never
// set, so the first signIn() would throw a TypeError destructuring
// undefined, and the teardown below would have had nothing to release.
// The import resolves to the mock (jest.mock is hoisted above it); the
// real module, with its import.meta.env config, is never loaded.
import '@/lib/firebase';

jest.setTimeout(60000);

const EMULATOR_PROJECT = 'demo-skyelineos-test';
const SUB_EMAIL = 'sub-rules-test@skyelineos.test';
const SUB2_EMAIL = 'sub2-rules-test@skyelineos.test';
const GC_EMAIL = 'gc-rules-test@skyelineos.test';
const ADMIN_EMAIL = 'admin-rules-test@skyelineos.test';
const PM_EMAIL = 'pm-rules-test@skyelineos.test';
const CLIENT_EMAIL = 'client-rules-test@skyelineos.test';
const DESIGNER_EMAIL = 'designer-rules-test@skyelineos.test';
const UNVERIFIED_EMAIL = 'unverified-sub@skyelineos.test';
const PASSWORD = 'rules-test-password-1';

const FIRESTORE_REST = `http://127.0.0.1:8080/v1/projects/${EMULATOR_PROJECT}/databases/(default)/documents`;
const AUTH_REST = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1';

// Test Firebase app pointed at the emulators. The project id is inlined as
// a literal ON PURPOSE (see the lifecycle test): jest.mock factories are
// hoisted above the module body, so referencing the module-level
// EMULATOR_PROJECT const here throws ReferenceError.
jest.mock('@/lib/firebase', () => {
  const { initializeApp } = require('firebase/app');
  const { getAuth, connectAuthEmulator } = require('firebase/auth');
  const { getFirestore, connectFirestoreEmulator } = require('firebase/firestore');
  const app = initializeApp({
    apiKey: 'fake-api-key',
    authDomain: 'demo-skyelineos-test.firebaseapp.com',
    projectId: 'demo-skyelineos-test',
  });
  const auth = getAuth(app);
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  const db = getFirestore(app);
  connectFirestoreEmulator(db, '127.0.0.1', 8080);
  (globalThis as any).__skyelineosTestFirebase = { app, auth, db };
  return { app, auth, db };
});

function getTestFirebase() {
  return (globalThis as any).__skyelineosTestFirebase as {
    auth: ReturnType<typeof getAuth>;
    db: any;
  };
}

async function signIn(email: string) {
  const { auth } = getTestFirebase();
  await signInWithEmailAndPassword(auth, email, PASSWORD);
}

async function seedUser(email: string, role: string): Promise<string> {
  const uid = await emulatorSignUp(AUTH_REST, email, PASSWORD);
  await emulatorCreateDoc(FIRESTORE_REST, 'users', uid, {
    email: { stringValue: email },
    name: { stringValue: `Rules Test ${role}` },
    role: { stringValue: role },
  });
  return uid;
}

// TEARDOWN — same failure mode as CI run 49079433048 (draft PR #129),
// where the listener-lifecycle suite passed and Jest then hung ~14 min
// ("Jest did not exit one second after the test run has completed")
// because nothing released the Firebase SDK's live Node handles. This
// suite holds the same ones:
//  - the Firestore client's gRPC (@grpc/grpc-js, HTTP/2) channel to the
//    emulator at 127.0.0.1:8080, opened by the first getDoc/addDoc and
//    kept until the Firestore instance is terminated;
//  - Auth's proactive token-refresh timer. Firestore subscribes to Auth
//    token changes, so after each real signInWithEmailAndPassword Auth
//    schedules a refresh setTimeout ~5 min before the 1-hour ID-token
//    expiry (~55 min out) — alone enough to outlive a 15-minute CI step;
//  - pooled keep-alive sockets from the emulator REST seeding
//    (testUtils/emulatorHttp uses node:http's global agent).
// No component is rendered and no onSnapshot listener is opened here
// (every read is a one-shot getDoc/getDocs), so there is nothing to
// unmount or unsubscribe.
//
// This afterAll is at FILE level on purpose: the four describe blocks
// below all share the one test app from the '@/lib/firebase' mock. An
// afterAll inside the first describe would delete the app before the
// later blocks run. Jest runs a top-level afterAll once, after every
// describe in the file has finished.
//
// Each step runs even if an earlier one throws. Errors are collected and
// rethrown together at the end, so a broken teardown fails loudly
// instead of hanging. No assertion depends on any of this.
afterAll(async () => {
  const errors: unknown[] = [];
  const step = async (fn: () => unknown) => {
    try {
      await fn();
    } catch (e) {
      errors.push(e);
    }
  };
  const fb = (globalThis as any).__skyelineosTestFirebase as
    | { app: FirebaseApp; auth: Auth; db: Firestore }
    | undefined;

  if (fb) {
    // 1. Terminate Firestore. This closes the gRPC channel to the
    //    emulator (and any in-flight streams).
    await step(() => terminate(fb.db));
    // 2. Sign out. This clears the current user and stops Auth's
    //    proactive-refresh timer.
    await step(() => signOut(fb.auth));
    // 3. Delete the app. This tears down every registered component
    //    (Auth's internal listeners/timers, any remaining Firestore
    //    state).
    await step(() => deleteApp(fb.app));
  } else {
    // The side-effect import of '@/lib/firebase' above should always
    // have run the mock factory. If it did not, nothing was set up to
    // release. Say so instead of skipping silently.
    errors.push(new Error('__skyelineosTestFirebase is not set: the @/lib/firebase mock factory never ran'));
  }
  // 4. Drop pooled keep-alive sockets from the emulator REST seeding
  //    (node:http's global agent is keep-alive by default on Node 19+).
  //    Idle pooled sockets are normally unref'd, so this is
  //    belt-and-braces, not the fix.
  await step(() => http.globalAgent.destroy());

  if (errors.length > 0) {
    throw new Error(
      `bids-rules teardown failed (${errors.length}): ` +
        errors.map((e) => (e instanceof Error ? e.message : String(e))).join(' | '),
    );
  }
});

describe('SKY-003 bid rules: direct Firestore writes vs the real rules', () => {
  let subUid = '';
  let sub2Uid = '';
  let pmUid = '';
  let clientUid = '';
  let designerUid = '';

  // The portal fallback's exact payload shape (SubBidSubmissionForm): the
  // writer is the bid's own sub, so subUserId == the caller's uid.
  // (SKY-003 round 8: the fallback is gone — the payload shape is kept
  // for the denial tests, which prove the shape no longer writes.)
  function bidPayload(overrides: Record<string, unknown> = {}) {
    return {
      bidRequestId: 'br-1',
      projectId: 'proj-1',
      subContactId: subUid,
      subUserId: subUid,
      trade: 'Electrical',
      totalAmount: 1000,
      status: 'received',
      ...overrides,
    };
  }

  // SKY-003 round 8: subs can no longer create bids directly (API-only
  // submission), so update tests seed the sub's received bid through
  // the REST admin path instead of addDoc-as-sub. The seed mirrors
  // bidPayload() exactly: status 'received', owned by the test sub,
  // totalAmount 1000, not client-visible.
  async function seedSubReceivedBid(id: string) {
    // SKY-003 round 11 (Fix 3): the seed carries the EXPLICIT
    // ownerDisputed: false marker — the sub read/update rules now
    // fail closed on a missing marker, so every legitimate bid the
    // sub reads back after an update attempt must carry it.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', id, {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
      ownerDisputed: { booleanValue: false },
    });
  }

  // Facet verify (Dec 18, 2026): the subTakeoffs create payload mirrors
  // TakeoffStudio's openSeedPlan exactly — a sub opening a shared seed
  // plan writes their own doc (setDoc on a client-generated id) tagged
  // with subUserId + bidRequestId. The create rule requires the named
  // bid request to exist under the named project AND the writer to be
  // trusted on it (trustedInvitedSubIds) or a verified invited email.
  function takeoffPayload(overrides: Record<string, unknown> = {}) {
    const now = '2026-12-18T00:00:00.000Z';
    return {
      projectId: 'proj-1',
      name: 'Rules Test Plans',
      fileUrl: 'https://example.test/plans/rules-test-plans.pdf',
      fileName: 'rules-test-plans.pdf',
      fileSize: 0,
      pageCount: 1,
      calibrations: {},
      measurements: [],
      createdAt: now,
      createdBy: subUid,
      updatedAt: now,
      updatedBy: subUid,
      subUserId: subUid,
      subUserName: 'Rules Test sub',
      bidRequestId: 'br-1',
      seedPlan: true,
      ...overrides,
    };
  }

  // Read/update tests seed the owner's takeoff through the REST admin
  // path (same pattern as seedSubReceivedBid) so each test starts from
  // a known doc and a denied write in one test cannot pollute another.
  async function seedSubTakeoff(
    id: string,
    overrides: { projectId?: string; bidRequestId?: string; subUserId?: string } = {},
  ) {
    await emulatorCreateDoc(FIRESTORE_REST, 'subTakeoffs', id, {
      projectId: { stringValue: overrides.projectId ?? 'proj-1' },
      name: { stringValue: 'Rules Test Plans' },
      fileUrl: { stringValue: 'https://example.test/plans/rules-test-plans.pdf' },
      fileName: { stringValue: 'rules-test-plans.pdf' },
      fileSize: { integerValue: '0' },
      pageCount: { integerValue: '1' },
      calibrations: { mapValue: { fields: {} } },
      measurements: { arrayValue: { values: [] } },
      createdAt: { stringValue: '2026-12-18T00:00:00.000Z' },
      createdBy: { stringValue: overrides.subUserId ?? subUid },
      updatedAt: { stringValue: '2026-12-18T00:00:00.000Z' },
      updatedBy: { stringValue: overrides.subUserId ?? subUid },
      subUserId: { stringValue: overrides.subUserId ?? subUid },
      subUserName: { stringValue: 'Rules Test sub' },
      bidRequestId: { stringValue: overrides.bidRequestId ?? 'br-1' },
      seedPlan: { booleanValue: true },
    });
  }

  beforeAll(async () => {
    // Fail fast: never run this suite against a real project or host.
    assertEmulatorSafe(EMULATOR_PROJECT);
    subUid = await seedUser(SUB_EMAIL, 'sub');
    sub2Uid = await seedUser(SUB2_EMAIL, 'sub');
    await seedUser(GC_EMAIL, 'gc');
    // SKY-003 round 13 (Fix 4): the admin user flips the write-
    // suspension flag (only admins may write system/maintenance).
    await seedUser(ADMIN_EMAIL, 'admin');
    pmUid = await seedUser(PM_EMAIL, 'projectManager');
    clientUid = await seedUser(CLIENT_EMAIL, 'client');
    designerUid = await seedUser(DESIGNER_EMAIL, 'designer');
    // SKY-003 round 8 (Issue 3): a sub whose ONLY invitation is an
    // email match — their uid is NOT on any invitedSubIds. Their Auth
    // email starts UNVERIFIED (seedUser never verifies), so the email
    // branch must deny them until the email is verified.
    await seedUser(UNVERIFIED_EMAIL, 'sub');

    // SKY-003 round 8 (Issue 2): the project docs the PM-scoping
    // rules read. The test PM is assigned to proj-1 only; proj-2
    // exists but does not list them. Every PM update/read test below
    // that expects success runs against proj-1.
    await emulatorCreateDoc(FIRESTORE_REST, 'projects', 'proj-1', {
      assignedUserIds: { arrayValue: { values: [{ stringValue: pmUid }] } },
      name: { stringValue: 'Rules Test Project' },
    });
    await emulatorCreateDoc(FIRESTORE_REST, 'projects', 'proj-2', {
      assignedUserIds: { arrayValue: { values: [{ stringValue: sub2Uid }] } },
      name: { stringValue: 'Other Project' },
    });
    // The bid request every create test points at (projectId 'proj-1',
    // bidRequestId 'br-1'). SKY-003 round 3: the create rule requires it
    // to exist and the writer to be on invitedSubIds — so the seed carries
    // the same flat invitation list sendBidRequestRoute writes (contact
    // ids + linked uids + lowercased emails): the test sub's uid and
    // email, plus the contact id and linked uid the manual modal stamps.
    // SKY-003 round-3 follow-up: the client and designer uids are ALSO
    // on the list, on purpose — the client/designer isSub() tests must
    // isolate the isSub() clause, so the writer must pass the invitation
    // check and fail ONLY on isSub(). (Before this, the client was denied
    // by the invitation check anyway and the designer by a uid mismatch,
    // so neither test proved the clause — reverting isSub() alone would
    // not have flipped them.)
    await emulatorCreateDoc(FIRESTORE_REST, 'projects/proj-1/bidRequests', 'br-1', {
      invitedSubIds: {
        arrayValue: {
          values: [
            { stringValue: subUid },
            { stringValue: SUB_EMAIL.toLowerCase() },
            { stringValue: 'contact-1' },
            { stringValue: 'vendor-uid-1' },
            { stringValue: clientUid },
            { stringValue: designerUid },
            { stringValue: 'contact-sub-1' },
            { stringValue: 'contact-sub-2' },
            { stringValue: 'contact-sub-3' },
            // SKY-003 round 8 (Issue 3): the unverified-email control
            // — this address is on the list, but its owner is not
            // verified and their uid is nowhere on it.
            { stringValue: UNVERIFIED_EMAIL.toLowerCase() },
          ],
        },
      },
      // SKY-003 round 11 (Fix 2): the server-maintained trusted UID
      // set — the read rule's UID arm trusts ONLY this list. The test
      // sub is proven (contact-sub-1 links them with verified_email),
      // so the send route would have put their uid here.
      trustedInvitedSubIds: {
        arrayValue: {
          values: [{ stringValue: subUid }],
        },
      },
      trade: { stringValue: 'Electrical' },
      projectName: { stringValue: 'Rules Test Project' },
    });

    // SKY-003 round 8 (Issue 1): a request whose invitedSubIds carries a
    // uid ONLY through legacy inheritance — sub2 was never invited to
    // this request (no vendor row, no contact), but a legacy contact for
    // another sub, stamped with an unproven linkedUserId pointing at
    // sub2, propagated sub2's uid onto the list at invite time. Under
    // the old narrowed rule a direct create by sub2 against this
    // request SUCCEEDED; under API-only it is denied.
    await emulatorCreateDoc(FIRESTORE_REST, 'projects/proj-1/bidRequests', 'br-stale', {
      invitedSubIds: {
        arrayValue: { values: [{ stringValue: sub2Uid }] },
      },
      trade: { stringValue: 'Electrical' },
      projectName: { stringValue: 'Rules Test Project' },
    });

    // SKY-003 round 9 (Issue 1): a request on proj-2 — where the test
    // PM is NOT assigned — whose invitedSubIds carries the PM's uid
    // and a vendor contact id. The PM create test must pass the
    // invitation check and fail ONLY on the PM-scoping clause.
    await emulatorCreateDoc(FIRESTORE_REST, 'projects/proj-2/bidRequests', 'br-pm', {
      invitedSubIds: {
        arrayValue: {
          values: [
            { stringValue: pmUid },
            { stringValue: 'contact-pm-1' },
          ],
        },
      },
      trade: { stringValue: 'Electrical' },
      projectName: { stringValue: 'Other Project' },
    });

    // SKY-003 round 8 (Issue 3): bid requests on OTHER projects for
    // the read-scoping tests. proj-2 lists only sub2 as assigned (so
    // neither the PM nor the designer is assigned to it); proj-3
    // lists the designer (the positive control for the designer
    // branch). br-2's invitedSubIds carries the DESIGNER's email —
    // the email-match case on an unassigned project.
    await emulatorCreateDoc(FIRESTORE_REST, 'projects', 'proj-3', {
      assignedUserIds: { arrayValue: { values: [{ stringValue: designerUid }] } },
      name: { stringValue: 'Designer Project' },
    });
    await emulatorCreateDoc(FIRESTORE_REST, 'projects/proj-2/bidRequests', 'br-2', {
      invitedSubIds: {
        arrayValue: { values: [{ stringValue: DESIGNER_EMAIL.toLowerCase() }] },
      },
      trade: { stringValue: 'Electrical' },
      projectName: { stringValue: 'Other Project' },
    });
    await emulatorCreateDoc(FIRESTORE_REST, 'projects/proj-3/bidRequests', 'br-3', {
      invitedSubIds: {
        arrayValue: { values: [{ stringValue: subUid }] },
      },
      trade: { stringValue: 'Electrical' },
      projectName: { stringValue: 'Designer Project' },
    });
    // SKY-003 round 4 (P0-3): contact docs linked to each test sub, so
    // the create-binding tests can distinguish "a contact id that IS
    // mine" from "a contact id that is someone else's". Both contact
    // ids are on br-1's invitedSubIds on purpose — the binding tests
    // must pass the invitation check and fail ONLY on the binding.
    // SKY-003 round 6 (P2b): both seeds carry linkedVia 'verified_email'
    // — trusted provenance, the way postSignupLinkRoute stamps a
    // verified-email link. contact-sub-3 is the untrusted-provenance
    // control: its linkedUserId IS the test sub, but it has NO linkedVia
    // (a manual claim stamp with no proof) — the round-6 test below must
    // deny a create naming it.
    await emulatorCreateDoc(FIRESTORE_REST, 'contacts', 'contact-sub-1', {
      email: { stringValue: SUB_EMAIL.toLowerCase() },
      linkedUserId: { stringValue: subUid },
      linkedVia: { stringValue: 'verified_email' },
    });
    await emulatorCreateDoc(FIRESTORE_REST, 'contacts', 'contact-sub-2', {
      email: { stringValue: SUB2_EMAIL.toLowerCase() },
      linkedUserId: { stringValue: sub2Uid },
      linkedVia: { stringValue: 'verified_email' },
    });
    await emulatorCreateDoc(FIRESTORE_REST, 'contacts', 'contact-sub-3', {
      email: { stringValue: SUB_EMAIL.toLowerCase() },
      linkedUserId: { stringValue: subUid },
    });
    // SKY-003 round 10 (C1): the manual-modal placeholder pair the
    // GC/PM create tests use — 'contact-1' linked to 'vendor-uid-1',
    // both on br-1's invitedSubIds. The create rule's pair-consistency
    // check requires the contact doc to link to the stamped uid, so
    // the fixture pair must be a real, consistent pair (not a bare
    // placeholder), or the success tests below would fail on the pair
    // check instead of proving their own clause.
    await emulatorCreateDoc(FIRESTORE_REST, 'contacts', 'contact-1', {
      email: { stringValue: 'vendor1@test.local' },
      linkedUserId: { stringValue: 'vendor-uid-1' },
      linkedVia: { stringValue: 'verified_email' },
    });
  });

  test('sub direct create with visibleToClient: true is denied', async () => {
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(addDoc(collection(db, 'bids'), bidPayload({ visibleToClient: true }))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('sub direct create is denied even without the flag (SKY-003 round 8: API-only submission)', async () => {
    // Round 8 closed the direct-write path for subs entirely: bids are
    // submitted ONLY through /api/bids/submit, which checks trusted
    // contact provenance and vendor-row authorization. The old
    // portal-fallback shape below used to be allowed; now it is denied
    // even though every round-2–6 check would have passed it.
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(addDoc(collection(db, 'bids'), bidPayload())).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('sub direct create with visibleToClient: false explicitly is denied (SKY-003 round 8: API-only submission)', async () => {
    // Same closure as the no-flag test above: the portal fallback shape
    // (flag set to false explicitly) no longer writes directly.
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(addDoc(collection(db, 'bids'), bidPayload({ visibleToClient: false }))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('a sub whose uid is in invitedSubIds only through a legacy link cannot create a bid directly (SKY-003 round 8, Issue 1)', async () => {
    // The stale-UID inheritance case (ChatGPT seventh review, Issue 1):
    // br-stale's invitedSubIds carries sub2's uid — the way a legacy
    // contact for another sub, with an unproven linkedUserId pointing
    // at sub2, propagates sub2's uid onto the request at invite time.
    // Under the old narrowed rule this write SUCCEEDED (uid on the
    // list + the portal-fallback shape passes the binding), while the
    // API route would have rejected sub2 for having no trusted
    // association to that invitation. API-only closes it: no direct
    // create for any sub, invited or not.
    await signIn(SUB2_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(collection(db, 'bids'), bidPayload({ bidRequestId: 'br-stale', subContactId: sub2Uid, subUserId: sub2Uid })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('sub cannot create a bid for someone else (SKY-003 round 2)', async () => {
    // subUserId is another uid: neither the sub branch (subUserId != caller)
    // nor the staff branch (caller is not GC) admits the write.
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(addDoc(collection(db, 'bids'), bidPayload({ subUserId: 'someone-else-uid' }))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('sub cannot create a bid missing bidRequestId (SKY-003 round 2)', async () => {
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    const { bidRequestId: _dropped, ...rest } = bidPayload();
    await expect(addDoc(collection(db, 'bids'), rest)).rejects.toMatchObject({
      code: 'permission-denied',
    });
    expect(_dropped).toBe('br-1');
  });

  test('sub cannot smuggle complianceVerifiedAt on create (SKY-003 round 2)', async () => {
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(collection(db, 'bids'), bidPayload({ complianceVerifiedAt: '2026-12-08T00:00:00Z' })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('sub cannot spoof submittedByUid on create (SKY-003 round 2)', async () => {
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(addDoc(collection(db, 'bids'), bidPayload({ submittedByUid: 'someone-else-uid' }))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('sub cannot create with status awarded (SKY-003 round 2)', async () => {
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(addDoc(collection(db, 'bids'), bidPayload({ status: 'awarded' }))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('GC can create with status pending_review (SKY-003 round 2)', async () => {
    // The manual modal's shape: staff writer, the VENDOR's contact id and
    // linked uid (not the writer's uid), status 'pending_review' until
    // the attachment upload finalizes it to 'received'. SKY-003 round 3:
    // this is also the proof that the invitation check passes through the
    // vendor's CONTACT id — 'contact-1' is on br-1's invitedSubIds.
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    const ref = await addDoc(
      collection(db, 'bids'),
      bidPayload({ status: 'pending_review', subContactId: 'contact-1', subUserId: 'vendor-uid-1' }),
    );
    expect(ref.id).toBeTruthy();
  });

  // SKY-003 round 10 (C1, ChatGPT ninth review): the create rule's
  // invitation check is OR-based, so a staff write could stamp
  // subContactId for sub A and subUserId for sub B — and the sub read
  // rule trusts subUserId, so B would see A's bid. The pair check now
  // requires both identifiers to resolve to the same subcontractor:
  // the contact doc named by subContactId must link to the stamped
  // subUserId (or both fields name the same uid, or subUserId is '').
  test('GC manual create with conflicting subContactId/subUserId is denied (SKY-003 round 10, C1)', async () => {
    // contact-sub-2 links to sub2, but the stamped subUserId is the
    // test sub — the pair names two different subs. The invitation
    // check passes on purpose (both identifiers are on br-1's
    // invitedSubIds), so the denial must come ONLY from the pair check.
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(
        collection(db, 'bids'),
        bidPayload({ status: 'pending_review', subContactId: 'contact-sub-2', subUserId: subUid }),
      ),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('GC manual create with a matching contact/uid pair succeeds (SKY-003 round 10, C1)', async () => {
    // Positive control: contact-sub-1 links to the test sub, and the
    // stamped subUserId is the test sub — the pair names one sub.
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    const ref = await addDoc(
      collection(db, 'bids'),
      bidPayload({ status: 'pending_review', subContactId: 'contact-sub-1', subUserId: subUid }),
    );
    expect(ref.id).toBeTruthy();
  });

  test('GC manual create with subUserId empty (unlinked vendor) succeeds as staff-only (SKY-003 round 10, C1)', async () => {
    // The manual modal stamps '' for an unlinked vendor. No sub can
    // read the bid (the read rule requires subUserId == uid), so it
    // is staff-only until reconciled — the pair check passes it.
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    const ref = await addDoc(
      collection(db, 'bids'),
      bidPayload({ status: 'pending_review', subContactId: 'contact-sub-1', subUserId: '' }),
    );
    expect(ref.id).toBeTruthy();
  });

  // SKY-003 round 11 (Fix 1, ChatGPT tenth review): pair consistency
  // is NOT proof of ownership. contact-sub-3 links to the test sub
  // but carries NO linkedVia (an unproven manual-claim stamp) — a GC
  // create naming that pair with ownerDisputed: false must be denied,
  // because the sub read rule trusts subUserId and would expose the
  // bid to the wrong sub. The same pair stamped ownerDisputed: true
  // is allowed: it is staff-only until reconciled.
  test('GC manual create with a matching pair but UNPROVEN linkedVia is denied unless stamped disputed (SKY-003 round 11, Fix 1)', async () => {
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(
        collection(db, 'bids'),
        bidPayload({ status: 'pending_review', subContactId: 'contact-sub-3', subUserId: subUid, ownerDisputed: false }),
      ),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    // Same pair, stamped disputed: staff-only, allowed.
    const ref = await addDoc(
      collection(db, 'bids'),
      bidPayload({ status: 'pending_review', subContactId: 'contact-sub-3', subUserId: subUid, ownerDisputed: true }),
    );
    expect(ref.id).toBeTruthy();
  });

  test('PM cannot create a bid directly on an unassigned project (SKY-003 round 9, Issue 1)', async () => {
    // The manual modal runs as staff; isGC() includes PMs, so the old
    // create rule admitted a PM recording a bid on ANY project. The
    // invitation check passes here on purpose ('contact-pm-1' is on
    // br-pm's invitedSubIds) — the denial must come ONLY from the
    // PM-scoping clause.
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(
        collection(db, 'bids'),
        bidPayload({ projectId: 'proj-2', bidRequestId: 'br-pm', status: 'pending_review', subContactId: 'contact-pm-1', subUserId: 'vendor-uid-1' }),
      ),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('PM CAN create a bid directly on an assigned project (SKY-003 round 9, Issue 1)', async () => {
    // Same manual-modal shape on proj-1, where the test PM is assigned.
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    const ref = await addDoc(
      collection(db, 'bids'),
      bidPayload({ status: 'pending_review', subContactId: 'contact-1', subUserId: 'vendor-uid-1' }),
    );
    expect(ref.id).toBeTruthy();
  });

  test('GC cannot create a bid with totalAmount Infinity (SKY-003 round 8, Issue 4)', async () => {
    // The create branch is the only direct-create branch left, so it
    // is where the finite bound is proven on create: the GC manual
    // modal shape with totalAmount Infinity is denied. (The sub
    // direct-create path is closed entirely in round 8, so a sub
    // Infinity create is denied for the same staff-only reason —
    // the bound itself is pinned here and on the sub/PM update
    // branches below.)
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(collection(db, 'bids'), bidPayload({ status: 'pending_review', subContactId: 'contact-1', subUserId: 'vendor-uid-1', totalAmount: Infinity })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('GC CAN create a bid with a large but finite totalAmount (SKY-003 round 8, Issue 4)', async () => {
    // Positive control for the $100,000,000 bound: $50,000,000 is far
    // above any realistic bid on a ~$2.7M home and still passes. If
    // the bound is ever lowered below a real bid, this test is the
    // one that catches it.
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    const ref = await addDoc(
      collection(db, 'bids'),
      bidPayload({ status: 'pending_review', subContactId: 'contact-1', subUserId: 'vendor-uid-1', totalAmount: 50000000 }),
    );
    expect(ref.id).toBeTruthy();
  });

  test('client cannot create a bid even with subUserId set to their own uid (SKY-003 round 3)', async () => {
    // ChatGPT round-2 review (04d6cf2): the old rule let ANY signed-in
    // user create a bid by setting subUserId to their own uid. (SKY-003
    // round 8: there is no non-staff create branch anymore — direct
    // create is staff-only — so a client is denied because they are
    // not staff, even when every other field is well-formed.)
    await signIn(CLIENT_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(collection(db, 'bids'), bidPayload({ subContactId: clientUid, subUserId: clientUid })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('designer cannot create a bid even with subUserId set to their own uid (SKY-003 round 3)', async () => {
    // Same as the client case: a designer is not staff, so the
    // staff-only direct create denies them. (SKY-003 round 8: the
    // isSub() isolation claim in the old comment no longer applies —
    // there is no non-staff create branch.)
    await signIn(DESIGNER_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(collection(db, 'bids'), bidPayload({ subContactId: 'contact-1', subUserId: designerUid })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('sub cannot create against a bid request that does not exist (SKY-003 round 3)', async () => {
    // The bid request must exist at the path built from the payload's own
    // projectId + bidRequestId — a made-up request id is denied even when
    // the writer is a real sub.
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(collection(db, 'bids'), bidPayload({ bidRequestId: 'br-does-not-exist' })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('sub who was not invited cannot create a bid (SKY-003 round 3)', async () => {
    // The writer must be on the bid request's invitedSubIds. This sub is
    // a real sub with a well-formed payload, but br-1 never invited them
    // — neither their uid nor their contact id is on the list.
    await signIn(SUB2_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(collection(db, 'bids'), bidPayload({ subContactId: sub2Uid, subUserId: sub2Uid })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('sub cannot create a bid with a zero or negative amount (SKY-003 round 3)', async () => {
    // totalAmount must be a POSITIVE number. A $0 or negative bid is
    // junk data, not a bid — the rule rejects it at the door.
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(collection(db, 'bids'), bidPayload({ totalAmount: 0 })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(
      addDoc(collection(db, 'bids'), bidPayload({ totalAmount: -500 })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('sub cannot create a bid with an empty bidRequestId (SKY-003 round 3)', async () => {
    // Identifiers must be nonempty strings — an empty bidRequestId is not
    // a reference to a real invitation.
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(collection(db, 'bids'), bidPayload({ bidRequestId: '' })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('GC cannot create with status awarded (SKY-003 round 2)', async () => {
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await expect(addDoc(collection(db, 'bids'), bidPayload({ status: 'awarded' }))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('sub cannot flip their own bid client-visible with an update', async () => {
    await seedSubReceivedBid('own-bid-flip-1');
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(updateDoc(doc(db, 'bids', 'own-bid-flip-1'), { visibleToClient: true })).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('GC direct create with visibleToClient: true is denied', async () => {
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await expect(addDoc(collection(db, 'bids'), bidPayload({ visibleToClient: true }))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('GC cannot publish a received, non-compliant bid (SKY-003 round 2)', async () => {
    // Seed a received bid with no compliance stamp as the emulator owner,
    // then try to flip it client-visible as the GC. The publish clause
    // requires awarded + complianceVerifiedAt; this bid has neither.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'received-bid-1', {
      status: { stringValue: 'received' },
      subContactId: { stringValue: subUid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await expect(updateDoc(doc(db, 'bids', 'received-bid-1'), { visibleToClient: true })).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('GC CAN publish an awarded + compliance-verified bid (SKY-003 round 2)', async () => {
    // The publish clause: awarded AND complianceVerifiedAt present AND
    // visibleToClient set true. This is the only direct-write path that
    // may set the flag — it mirrors PR #127's client-side award effect,
    // which runs as the GC user after /api/bids/award stamps status +
    // compliance (Admin SDK).
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'awarded-bid-1', {
      status: { stringValue: 'awarded' },
      complianceVerifiedAt: { timestampValue: '2026-12-08T00:00:00Z' },
      subContactId: { stringValue: subUid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await updateDoc(doc(db, 'bids', 'awarded-bid-1'), { visibleToClient: true });
    const snap = await getDoc(doc(db, 'bids', 'awarded-bid-1'));
    expect(snap.data()?.visibleToClient).toBe(true);
  });

  test('GC cannot fabricate award + publish in one direct write (SKY-003 round 3)', async () => {
    // ChatGPT round-2 review (6fbfc1b): the old publish clause checked
    // only the MERGED document, so a GC could set status 'awarded' +
    // complianceVerifiedAt + visibleToClient: true in a single write and
    // self-award AND publish. The round-3 rule requires the bid to
    // ALREADY be awarded + stamped (resource.data) and the write to
    // change ONLY the flag — this fabricated state must be denied.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'received-bid-3', {
      status: { stringValue: 'received' },
      subContactId: { stringValue: subUid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'bids', 'received-bid-3'), {
        status: 'awarded',
        complianceVerifiedAt: new Date('2026-12-08T00:00:00Z'),
        visibleToClient: true,
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('GC cannot transition a received bid to awarded even with a stamp (SKY-003 round 3)', async () => {
    // No direct write may flip status INTO 'awarded' — only the server
    // (/api/bids/award, Admin SDK) awards. A compliance stamp attached
    // to the same write does not help: the stamp is client-forgeable.
    // This replaces the old D-016 tripwire, which allowed exactly this.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'received-bid-4', {
      status: { stringValue: 'received' },
      subContactId: { stringValue: subUid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'bids', 'received-bid-4'), {
        status: 'awarded',
        complianceVerifiedAt: new Date('2026-12-08T00:00:00Z'),
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('GC CAN still edit an already-awarded bid without touching the flag (SKY-003 round 3)', async () => {
    // The no-transition rule must not break legitimate edits to awarded
    // bids: a GC changing notes on an awarded + stamped bid (flag stays
    // off) still passes, as long as the stamp stays intact.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'awarded-bid-2', {
      status: { stringValue: 'awarded' },
      complianceVerifiedAt: { timestampValue: '2026-12-08T00:00:00Z' },
      subContactId: { stringValue: subUid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await updateDoc(doc(db, 'bids', 'awarded-bid-2'), { notes: 'round 3 check' });
    const snap = await getDoc(doc(db, 'bids', 'awarded-bid-2'));
    expect(snap.data()?.notes).toBe('round 3 check');
    expect(snap.data()?.status).toBe('awarded');
  });

  test('PM cannot publish a bid (SKY-003 round 2)', async () => {
    // A PM passes isGC() but not isGCOnly(); the publish clause is
    // GC-only, and the PM update clause forbids setting the flag.
    // (SKY-003 round 8: the seed carries projectId 'proj-1' so the PM
    // IS assigned — the flag lock stays the ONLY failing conjunct,
    // not the new assignment check.)
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'received-bid-2', {
      status: { stringValue: 'received' },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(updateDoc(doc(db, 'bids', 'received-bid-2'), { visibleToClient: true })).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('sub direct create via a linked contact id is denied (SKY-003 round 8: API-only submission)', async () => {
    // Round 4 proved the binding here (contact-sub-1 links to the
    // caller); round 8 closes the direct path entirely, so the same
    // payload is now denied. The binding logic lives on in the API
    // route (submitBidRoute: trusted-contact resolution + vendor-row
    // authorization) — that is the only submission path.
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(collection(db, 'bids'), bidPayload({ subContactId: 'contact-sub-1', subUserId: subUid })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('sub cannot create a bid naming another sub as subContactId (SKY-003 round 4, P0-3)', async () => {
    // ChatGPT third review (Finding 2): sub A could create a bid with
    // subContactId = B and B could then read/update it. The contact id
    // IS on br-1's invitedSubIds, so the invitation check passes — the
    // ONLY failing conjunct is the binding (contact-sub-2 links to
    // sub2, not to the caller).
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(collection(db, 'bids'), bidPayload({ subContactId: 'contact-sub-2', subUserId: subUid })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('sub cannot create a bid via a contact link with NO trusted provenance (SKY-003 round 6, P2b)', async () => {
    // contact-sub-3's linkedUserId IS the caller — but it carries no
    // linkedVia, so the link is unproven (a manual claim stamp). The
    // contact id IS on br-1's invitedSubIds, so the invitation check
    // passes — the ONLY failing conjunct is the provenance check. A
    // linkedUserId stamp alone is not enough.
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(collection(db, 'bids'), bidPayload({ subContactId: 'contact-sub-3', subUserId: subUid })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('sub can read their own bid but not another sub bid (SKY-003 round 4, P0-3)', async () => {
    // Read, create, and update now agree on one owner: subUserId.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'own-bid-1', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
      // SKY-003 round 11 (Fix 3): explicit-false marker — without it
      // the read below is denied (missing marker fails closed).
      ownerDisputed: { booleanValue: false },
    });
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'other-bid-1', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: sub2Uid },
      subContactId: { stringValue: sub2Uid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '2000' },
    });
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    const own = await getDoc(doc(db, 'bids', 'own-bid-1'));
    expect(own.exists()).toBe(true);
    await expect(getDoc(doc(db, 'bids', 'other-bid-1'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('sub cannot directly read a bid with a missing, null, or malformed ownerDisputed marker (SKY-003 round 11, Fix 3)', async () => {
    // The old read rule used get('ownerDisputed', false) != true, so
    // a historical bid with NO marker was readable by direct get even
    // though the portal never lists it (missing → allowed by rule,
    // excluded by query; null and non-boolean values likewise not
    // explicitly denied). The rule now requires the marker to be
    // EXPLICITLY false — missing, null, and malformed values all fail
    // closed. The same model gates the sub update branch, so an
    // update on the unstamped bid is denied too. A GC can still read
    // (and reconcile) these bids — the marker gates only the sub
    // branches.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'own-unstamped-1', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
      // No ownerDisputed field at all.
    });
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'own-null-marker-1', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
      ownerDisputed: { nullValue: null },
    });
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'own-malformed-marker-1', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
      ownerDisputed: { stringValue: 'false' },
    });
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'bids', 'own-unstamped-1'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
    await expect(getDoc(doc(db, 'bids', 'own-null-marker-1'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
    await expect(getDoc(doc(db, 'bids', 'own-malformed-marker-1'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
    // The update branch fails closed the same way.
    await expect(
      updateDoc(doc(db, 'bids', 'own-unstamped-1'), { notes: 'x' }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    // The GC can still read and reconcile the unstamped bid.
    await signIn(GC_EMAIL);
    const snap = await getDoc(doc(db, 'bids', 'own-unstamped-1'));
    expect(snap.exists()).toBe(true);
  });

  test('sub My Bids query by subUserId returns only their bids (SKY-003 round 5, Finding 7; round 11, Fix 3)', async () => {
    // The portal's exact query shape (SubcontractorPortal.tsx):
    // collection('bids') where('subUserId','==', effectiveUid) AND
    // where('ownerDisputed','==', false). The old query used the
    // legacy `subId` field, but the read rule authorizes by subUserId
    // — so the listener was denied and My Bids came back empty,
    // silently. This test executes the real query as the sub.
    // CORRECTION (round 11, Fix 3): the round-5 version of this test
    // ran the query WITHOUT the ownerDisputed filter and expected
    // success — while the round-10 C2 test correctly expects that
    // same unfiltered query to be denied (rules are not result
    // filters; a query that could return a disputed bid is denied as
    // a whole). The two tests contradicted each other. This test now
    // runs the portal's real filtered query, and the legitimate seed
    // carries the explicit false marker the rule requires.
    // (Other tests in this file also created bids owned by this sub, so
    // the assertion is contains/not-contains, not an exact set.)
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'own-bid-q', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
      ownerDisputed: { booleanValue: false },
    });
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'other-bid-q', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: sub2Uid },
      subContactId: { stringValue: sub2Uid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '2000' },
    });
    // A disputed bid owned by this sub must NOT appear in My Bids,
    // even though the subUserId filter matches it.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'own-disputed-q', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '4000' },
      ownerDisputed: { booleanValue: true },
    });
    // A bid with NO subUserId (historical, pre-P0-3) is invisible to the
    // sub through this query — the SKY-006 backfill stamps it.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'legacy-bid-q', {
      status: { stringValue: 'received' },
      subId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '3000' },
    });
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    const snap = await getDocs(
      query(collection(db, 'bids'), where('subUserId', '==', subUid), where('ownerDisputed', '==', false)),
    );
    const ids = snap.docs.map(d => d.id);
    expect(ids).toContain('own-bid-q');
    expect(ids).not.toContain('other-bid-q');
    expect(ids).not.toContain('own-disputed-q');
    expect(ids).not.toContain('legacy-bid-q');
  });

  test('sub Invoices query by subId returns only their invoices (SKY-003 round-5 follow-up)', async () => {
    // Same class as the Finding 7 My Bids regression, in the same file:
    // the portal queries invoices by subId, but the invoices read rule
    // never authorized subs — every sub silently saw "No invoices yet"
    // forever. The rule now has a sub branch. This test executes the
    // portal's exact query as the sub, plus direct reads.
    await emulatorCreateDoc(FIRESTORE_REST, 'invoices', 'own-inv-1', {
      status: { stringValue: 'sent' },
      subId: { stringValue: subUid },
      totalAmount: { integerValue: '1000' },
    });
    await emulatorCreateDoc(FIRESTORE_REST, 'invoices', 'other-inv-1', {
      status: { stringValue: 'sent' },
      subId: { stringValue: sub2Uid },
      totalAmount: { integerValue: '2000' },
    });
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    const snap = await getDocs(
      query(collection(db, 'invoices'), where('subId', '==', subUid)),
    );
    const ids = snap.docs.map(d => d.id);
    expect(ids).toContain('own-inv-1');
    expect(ids).not.toContain('other-inv-1');
    // Direct reads agree with the query: own invoice readable, other's denied.
    expect((await getDoc(doc(db, 'invoices', 'own-inv-1'))).exists()).toBe(true);
    await expect(getDoc(doc(db, 'invoices', 'other-inv-1'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('sub cannot rewrite ownership fields on update (SKY-003 round 4, P0-3)', async () => {
    await seedSubReceivedBid('own-bid-ownership-1');
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(updateDoc(doc(db, 'bids', 'own-bid-ownership-1'), { subUserId: sub2Uid })).rejects.toMatchObject({
      code: 'permission-denied',
    });
    await expect(
      updateDoc(doc(db, 'bids', 'own-bid-ownership-1'), { subContactId: 'contact-sub-2' }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(updateDoc(doc(db, 'bids', 'own-bid-ownership-1'), { projectId: 'proj-2' })).rejects.toMatchObject({
      code: 'permission-denied',
    });
    await expect(
      updateDoc(doc(db, 'bids', 'own-bid-ownership-1'), { complianceVerifiedAt: new Date('2026-12-09T00:00:00Z') }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('sub cannot rewrite subId on update (SKY-003 round-4 follow-up, P0-3)', async () => {
    // 'subId' is the legacy owner field the award route consults after
    // subUserId, so it belongs in the update lock list alongside
    // subUserId/subContactId. The bid is the sub's own (status
    // 'received', not client-visible), so the ONLY failing conjunct is
    // the lock.
    await seedSubReceivedBid('own-bid-subid-1');
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(updateDoc(doc(db, 'bids', 'own-bid-subid-1'), { subId: sub2Uid })).rejects.toMatchObject({
      code: 'permission-denied',
    });
    const snap = await getDoc(doc(db, 'bids', 'own-bid-subid-1'));
    expect((snap.data() as any)?.subId).not.toBe(sub2Uid);
  });

  test('sub CAN still revise their own bid content (SKY-003 round 4, P0-3)', async () => {
    // The ownership lock must not break legitimate revisions: a sub
    // changing their price and notes on their own bid still passes.
    await seedSubReceivedBid('own-bid-revise-1');
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await updateDoc(doc(db, 'bids', 'own-bid-revise-1'), { totalAmount: 1500, notes: 'revised price' });
    const snap = await getDoc(doc(db, 'bids', 'own-bid-revise-1'));
    expect((snap.data() as any)?.totalAmount).toBe(1500);
    expect((snap.data() as any)?.notes).toBe('revised price');
  });

  // SKY-003 round 7 (P2 — ChatGPT sixth review, financial-integrity
  // vulnerability): the old sub-update rule only required the MERGED
  // status not to be 'awarded' and the MERGED flag not to be true, so
  // a sub could demote their AWARDED bid with {status:'received',
  // visibleToClient:false, totalAmount:-500}. Status and visibility
  // are now locked for subs, and every sub update must retain a
  // finite, positive totalAmount. Each test isolates ONE failing
  // conjunct; the final test replays the exact attack payload.
  test('sub cannot demote their own awarded bid (SKY-003 round 7, P2)', async () => {
    // Seed an awarded bid owned by the sub as the emulator owner, then
    // try to flip it back to 'received' as the sub. Under the old rule
    // this passed (merged status 'received' != 'awarded'); now the
    // status lock denies it.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'awarded-sub-bid-1', {
      status: { stringValue: 'awarded' },
      complianceVerifiedAt: { timestampValue: '2026-12-08T00:00:00Z' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
      // SKY-003 round 11 (Fix 3): the sub reads the bid back after
      // the denied update, so the seed needs the explicit-false
      // marker or that read is denied too.
      ownerDisputed: { booleanValue: false },
    });
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'bids', 'awarded-sub-bid-1'), { status: 'received' }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    const snap = await getDoc(doc(db, 'bids', 'awarded-sub-bid-1'));
    expect((snap.data() as any)?.status).toBe('awarded');
  });

  test('sub cannot change visibleToClient at all, even to false (SKY-003 round 7, P2)', async () => {
    // The old rule only blocked setting the flag to TRUE (merged flag
    // != true) — setting it to false (un-publishing their own awarded
    // bid) passed. The flag is now in the sub lock list, so any change
    // to it fails. The bid is the sub's own received bid, so the ONLY
    // failing conjunct is the visibility lock.
    await seedSubReceivedBid('own-bid-flag-1');
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'bids', 'own-bid-flag-1'), { visibleToClient: false }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('sub cannot set a negative or zero totalAmount on update (SKY-003 round 7, P2)', async () => {
    // Create required a positive amount, but update never re-checked
    // it — a sub could rewrite their price to -500 or 0 after
    // submitting. Each attempt is isolated: the bid is the sub's own
    // received bid, so the ONLY failing conjunct is the amount guard.
    await seedSubReceivedBid('own-bid-amount-1');
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'bids', 'own-bid-amount-1'), { totalAmount: -500 }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(
      updateDoc(doc(db, 'bids', 'own-bid-amount-1'), { totalAmount: 0 }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    const snap = await getDoc(doc(db, 'bids', 'own-bid-amount-1'));
    expect((snap.data() as any)?.totalAmount).toBe(1000);
  });

  test('sub cannot set a non-finite totalAmount on update (SKY-003 round 7, P2; round 8, Issue 4)', async () => {
    // NaN is a number, but NaN > 0 is false, so the amount guard
    // denies it. CORRECTION (round 8): the old comment claiming
    // "Infinity cannot be stored in Firestore at all — the SDK
    // rejects it" was WRONG. The SDK serializes Infinity to
    // {doubleValue: 'Infinity'} and Infinity > 0 is true in rules,
    // so before the round-8 `< 100000000` bound an Infinity update
    // PASSED. NaN, +Infinity, and -Infinity are all denied now, and
    // the stored amount is unchanged after each attempt.
    await seedSubReceivedBid('own-bid-nonfinite-1');
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'bids', 'own-bid-nonfinite-1'), { totalAmount: Number.NaN }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(
      updateDoc(doc(db, 'bids', 'own-bid-nonfinite-1'), { totalAmount: Infinity }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(
      updateDoc(doc(db, 'bids', 'own-bid-nonfinite-1'), { totalAmount: -Infinity }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    const snap = await getDoc(doc(db, 'bids', 'own-bid-nonfinite-1'));
    expect((snap.data() as any)?.totalAmount).toBe(1000);
  });

  test('sub cannot demote + hide + corrupt their awarded bid in one write (SKY-003 round 7, P2)', async () => {
    // The exact attack payload from the sixth review: an awarded bid
    // updated with {status:'received', visibleToClient:false,
    // totalAmount:-500}. Every conjunct of the new guard fails it.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'awarded-sub-bid-2', {
      status: { stringValue: 'awarded' },
      complianceVerifiedAt: { timestampValue: '2026-12-08T00:00:00Z' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
      // SKY-003 round 11 (Fix 3): same as awarded-sub-bid-1 — the
      // sub's final read-back needs the explicit-false marker.
      ownerDisputed: { booleanValue: false },
    });
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'bids', 'awarded-sub-bid-2'), {
        status: 'received',
        visibleToClient: false,
        totalAmount: -500,
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    const snap = await getDoc(doc(db, 'bids', 'awarded-sub-bid-2'));
    expect((snap.data() as any)?.status).toBe('awarded');
    expect((snap.data() as any)?.totalAmount).toBe(1000);
  });

  // SKY-003 round-7 follow-up (F1, Claude verification): the PM
  // disjunct of the bids update rule had no lock list and no amount
  // check, so the exact P2 attack payload passed for a PM — the money
  // was safe (the award endpoint re-validates the amount) but the
  // bid/request state could be left inconsistent and a published bid
  // hidden from the client. The PM disjunct now carries the same
  // status/visibility lock list and positive-amount requirement as the
  // sub disjunct. The first test replays the exact payload as the PM;
  // the second is the positive control (a PM updating notes on a
  // received bid still passes).
  test('PM cannot demote + hide + corrupt an awarded bid in one write (SKY-003 round-7 follow-up, F1)', async () => {
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'awarded-pm-bid-1', {
      status: { stringValue: 'awarded' },
      complianceVerifiedAt: { timestampValue: '2026-12-08T00:00:00Z' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'bids', 'awarded-pm-bid-1'), {
        status: 'received',
        visibleToClient: false,
        totalAmount: -500,
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    const snap = await getDoc(doc(db, 'bids', 'awarded-pm-bid-1'));
    expect((snap.data() as any)?.status).toBe('awarded');
    expect((snap.data() as any)?.totalAmount).toBe(1000);
  });

  test('PM CAN still update notes on a received bid (SKY-003 round-7 follow-up, F1)', async () => {
    // The lock must not break legitimate PM edits: a PM changing only
    // notes on a received bid (status and amount untouched, amount
    // positive) still passes.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'received-pm-bid-1', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await updateDoc(doc(db, 'bids', 'received-pm-bid-1'), { notes: 'pm note' });
    const snap = await getDoc(doc(db, 'bids', 'received-pm-bid-1'));
    expect((snap.data() as any)?.notes).toBe('pm note');
    expect((snap.data() as any)?.status).toBe('received');
    expect((snap.data() as any)?.totalAmount).toBe(1000);
  });

  test('PM cannot set totalAmount to Infinity on update (SKY-003 round 8, Issue 4)', async () => {
    // The PM disjunct carries the same finite bound as the sub
    // disjunct: Infinity > 0 is true in rules and the SDK stores
    // Infinity, so without the `< 100000000` bound this update
    // passed. The bid is a received bid on proj-1, so the ONLY
    // failing conjunct is the amount bound.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'received-pm-bid-2', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'bids', 'received-pm-bid-2'), { totalAmount: Infinity }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    const snap = await getDoc(doc(db, 'bids', 'received-pm-bid-2'));
    expect((snap.data() as any)?.totalAmount).toBe(1000);
  });

  // SKY-003 round 8 (Issue 2 — ChatGPT seventh review, PM project
  // isolation): isGC() includes project managers, so a PM could
  // previously read every bid and delete any bid, and request awards
  // on any project. PMs are now scoped to their assigned projects
  // (assignedUserIds on the project doc; the test PM is assigned to
  // proj-1 only) and cannot delete bids at all.
  test('PM CAN read a bid on a project they are assigned to (SKY-003 round 8, Issue 2)', async () => {
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'pm-read-assigned-1', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    const snap = await getDoc(doc(db, 'bids', 'pm-read-assigned-1'));
    expect(snap.exists()).toBe(true);
  });

  test('PM cannot read a bid on a project they are not assigned to (SKY-003 round 8, Issue 2)', async () => {
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'pm-read-unassigned-1', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-2' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'bids', 'pm-read-unassigned-1'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('PM cannot delete an awarded bid (SKY-003 round 8, Issue 2)', async () => {
    // The delete rule was `allow delete: if isGC();` and isGC()
    // includes project managers — a PM could delete an awarded bid.
    // Deletion is now GC/admin only. The bid is on proj-1, where the
    // PM IS assigned, so assignment is not what denies this — the
    // delete rule itself is.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'pm-delete-awarded-1', {
      status: { stringValue: 'awarded' },
      complianceVerifiedAt: { timestampValue: '2026-12-08T00:00:00Z' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(deleteDoc(doc(db, 'bids', 'pm-delete-awarded-1'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
    const snap = await getDoc(doc(db, 'bids', 'pm-delete-awarded-1'));
    expect(snap.exists()).toBe(true);
  });

  test("PM cannot delete another vendor's bid (SKY-003 round 8, Issue 2)", async () => {
    // Even a received bid on an assigned project, owned by another
    // sub: deletion is GC/admin only.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'pm-delete-other-1', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: sub2Uid },
      subContactId: { stringValue: sub2Uid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(deleteDoc(doc(db, 'bids', 'pm-delete-other-1'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
    const snap = await getDoc(doc(db, 'bids', 'pm-delete-other-1'));
    expect(snap.exists()).toBe(true);
  });

  test('GC CAN still delete a bid (SKY-003 round 8, Issue 2)', async () => {
    // Positive control: isGCOnly() still lets the GC delete.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'gc-delete-1', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await deleteDoc(doc(db, 'bids', 'gc-delete-1'));
    const snap = await getDoc(doc(db, 'bids', 'gc-delete-1'));
    expect(snap.exists()).toBe(false);
  });

  test('PM cannot update a bid on a project they are not assigned to (SKY-003 round 8, Issue 2)', async () => {
    // The PM update disjunct now requires assignment: a notes-only
    // edit on a received bid in proj-2 is denied, even though the
    // same edit on proj-1 passes (see the F1 control above).
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'pm-update-unassigned-1', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-2' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'bids', 'pm-update-unassigned-1'), { notes: 'pm note' }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  // SKY-003 round 8 (Issue 3 — ChatGPT seventh review, bid-request
  // reads): the old rule let any signed-in user whose UID or email
  // appeared in invitedSubIds read a bid request, and the email
  // branch did not require email_verified — so an unverified account
  // using an invited vendor's email could read the request. The email
  // branch now requires email_verified == true, and the designer
  // branch is restricted to assigned projects. (The old duplicate
  // bidRequests block with an unscoped isDesigner() read is removed —
  // rules union across match blocks, so it would have bypassed this
  // scoping.)
  test('an unverified email cannot read a bid request merely through an email match (SKY-003 round 8, Issue 3)', async () => {
    // This user's email IS on br-1's invitedSubIds, but their Auth
    // email is unverified and their uid is nowhere on the list — so
    // neither the uid branch nor the email branch admits them.
    await signIn(UNVERIFIED_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-1'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('a verified email CAN read a bid request through an email match (SKY-003 round 8, Issue 3)', async () => {
    // Positive control: the SAME user, after verifying their email,
    // reads br-1 through the email branch. Verification is the only
    // difference from the test above.
    await emulatorVerifyEmail(AUTH_REST, UNVERIFIED_EMAIL, PASSWORD);
    await signIn(UNVERIFIED_EMAIL);
    const { db } = getTestFirebase();
    const snap = await getDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-1'));
    expect(snap.exists()).toBe(true);
  });

  test('a designer cannot read a bid request on a project they are not assigned to, even with an email match (SKY-003 round 8, Issue 3)', async () => {
    // br-2 is on proj-2 (the designer is not assigned there) and its
    // invitedSubIds carries the designer's email — but the designer's
    // Auth email is unverified, so the email branch fails, and the
    // designer branch fails on assignment. Neither branch admits them.
    await signIn(DESIGNER_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'projects', 'proj-2', 'bidRequests', 'br-2'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('a designer CAN read a bid request on a project they are assigned to (SKY-003 round 8, Issue 3)', async () => {
    // Positive control: the designer IS assigned to proj-3, so the
    // designer branch admits them to br-3 (their uid and email are
    // not on its invitedSubIds — assignment alone carries this read).
    await signIn(DESIGNER_EMAIL);
    const { db } = getTestFirebase();
    const snap = await getDoc(doc(db, 'projects', 'proj-3', 'bidRequests', 'br-3'));
    expect(snap.exists()).toBe(true);
  });

  test('a PM cannot read a bid request on a project they are not assigned to (SKY-003 round 8, Issue 3)', async () => {
    // The PM branch fails (not assigned to proj-2), and the PM cannot
    // slip through the designer branch either — isDesigner() includes
    // staff, but isOnProjectFs('proj-2') is false for them.
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'projects', 'proj-2', 'bidRequests', 'br-2'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('a PM CAN read a bid request on a project they are assigned to (SKY-003 round 8, Issue 3)', async () => {
    // Positive control: the PM is assigned to proj-1, so the PM branch
    // admits them to br-1.
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    const snap = await getDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-1'));
    expect(snap.exists()).toBe(true);
  });

  // SKY-003 round 10 (e, ChatGPT ninth review): the invitation branch
  // of the bid-request read rule required only isSignedIn() plus a uid
  // or email match on invitedSubIds — so a client, designer, or
  // unassigned PM whose uid happened to be on the list could read the
  // bid request. The branch now requires isSubOnly() (role exactly
  // 'sub' — isSub() also admits staff, so it would NOT exclude an
  // unassigned PM). Each test below isolates that clause: the reader's
  // uid IS on the seeded invitedSubIds, and every other branch fails
  // for them, so the denial must come ONLY from the role check.
  // (br-1's seed carries clientUid + designerUid on purpose; br-pm's
  // seed carries pmUid on purpose.)
  test('a client cannot read a bid request via invitedSubIds (SKY-003 round 10, e)', async () => {
    // The client's uid IS on br-1's invitedSubIds — before round 10
    // the uid branch admitted them. There is no client branch, so the
    // denial now comes only from the role check.
    await signIn(CLIENT_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-1'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('a designer cannot read a bid request via invitedSubIds on an unassigned project (SKY-003 round 10, e)', async () => {
    // The designer's uid IS on br-1's invitedSubIds — before round 10
    // the uid branch admitted them. The designer branch fails (not
    // assigned to proj-1), so the denial comes only from the role check.
    // (Distinct from the round-8 br-2 test, where the designer's email
    // was unverified and the email branch failed on verification.)
    await signIn(DESIGNER_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-1'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('an unassigned PM cannot read a bid request via invitedSubIds (SKY-003 round 10, e)', async () => {
    // The PM's uid IS on br-pm's invitedSubIds (proj-2, where the PM
    // is NOT assigned) — before round 10 the uid branch admitted them.
    // The PM branch fails on assignment and the designer branch fails
    // on isOnProjectFs, so the denial comes only from the role check.
    // This is why the branch uses isSubOnly(), not isSub(): isSub()
    // admits staff (admin/GC/PM), so it would NOT exclude this PM.
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'projects', 'proj-2', 'bidRequests', 'br-pm'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('an invited sub CAN still read a bid request via invitedSubIds (SKY-003 round 10, e)', async () => {
    // Positive control: the test sub's uid is on br-1's
    // trustedInvitedSubIds (round 11, Fix 2: the UID arm trusts ONLY
    // the server-maintained set) and their role is exactly 'sub', so
    // the restricted invitation branch still admits them.
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    const snap = await getDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-1'));
    expect(snap.exists()).toBe(true);
  });

  // SKY-003 round 11 (Fix 2, ChatGPT tenth review): the UID arm of
  // the invitation branch trusted membership in invitedSubIds — but
  // that flat list can carry a uid inherited from a historical
  // untrusted contact link. br-stale's invitedSubIds carries sub2's
  // uid although sub2 was never invited to this request (no vendor
  // row, no contact); the trusted set does NOT carry it, so sub2
  // cannot read the request — by uid OR by email (sub2's email is
  // nowhere on the list). A sub whose uid IS in the trusted set
  // (br-1, above) still reads.
  test('a sub whose uid is on invitedSubIds only through legacy inheritance cannot read the request (SKY-003 round 11, Fix 2)', async () => {
    await signIn(SUB2_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-stale'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  // SKY-003 round 11 (Fix 2): trustedInvitedSubIds is server-
  // maintained (send route + migration, Admin SDK). A client create
  // must not stamp it, and a client update must not touch it — or a
  // staff client could self-authorize a uid onto a request.
  test('a GC cannot stamp trustedInvitedSubIds on a direct bid-request create (SKY-003 round 11, Fix 2)', async () => {
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(collection(db, 'projects', 'proj-1', 'bidRequests'), {
        trade: 'Electrical',
        invitedSubIds: [subUid],
        trustedInvitedSubIds: [subUid],
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('a PM cannot touch trustedInvitedSubIds on a direct bid-request update (SKY-003 round 11, Fix 2)', async () => {
    // The PM IS assigned to proj-1, so the staff branch admits them —
    // the denial must come ONLY from the trusted-set lock.
    // CI run 49081153205 fix: the write must actually CHANGE the field.
    // br-1 is seeded with trustedInvitedSubIds: [subUid], and the old
    // payload wrote that same value back — a no-op. The update rule
    // checks diff(resource.data).affectedKeys(), which lists only keys
    // whose value changed, so an identical write never "touches" the
    // field and was (correctly) allowed: nothing changed. The attack
    // the lock exists to stop is a staff client SELF-AUTHORIZING a uid,
    // so the payload now adds the PM's own uid to the trusted set.
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-1'), {
        trustedInvitedSubIds: [subUid, pmUid],
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    // And the stored trusted set is unchanged (the PM can read br-1 —
    // they are assigned to proj-1).
    const snap = await getDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-1'));
    expect((snap.data() as any)?.trustedInvitedSubIds).toEqual([subUid]);
  });

  // SKY-003 round-8 follow-up (Fix 1, Claude verification): round 8
  // only DETECTED a stale populated subUserId (the migration flagged
  // it) — but the rules still authorized whoever the stored subUserId
  // named, so the wrong sub could read a competitor's pricing and
  // rewrite the bid while staff reconciled it. Apply mode now stamps
  // ownerDisputed: true on the bid, and the sub named in its
  // subUserId cannot read or update it until staff reconciles the
  // owner and a later run clears the marker. GC/admin (and PMs on
  // assigned projects) can still read and fix a disputed bid.
  test('a sub cannot read a bid stamped ownerDisputed, even though its subUserId names them (SKY-003 round-8 follow-up, Fix 1)', async () => {
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'disputed-bid-1', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
      ownerDisputed: { booleanValue: true },
    });
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'bids', 'disputed-bid-1'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
    // GC can still read (and fix) a disputed bid.
    await signIn(GC_EMAIL);
    const snap = await getDoc(doc(db, 'bids', 'disputed-bid-1'));
    expect(snap.exists()).toBe(true);
  });

  test('a sub cannot update a bid stamped ownerDisputed (SKY-003 round-8 follow-up, Fix 1)', async () => {
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'disputed-bid-2', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
      ownerDisputed: { booleanValue: true },
    });
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(updateDoc(doc(db, 'bids', 'disputed-bid-2'), { totalAmount: 1500 })).rejects.toMatchObject({
      code: 'permission-denied',
    });
    // Prove the write did not land by reading as the GC (the sub
    // cannot read a disputed bid either, so a sub-side read proves
    // nothing here).
    await signIn(GC_EMAIL);
    const snap = await getDoc(doc(db, 'bids', 'disputed-bid-2'));
    expect((snap.data() as any)?.totalAmount).toBe(1000);
  });

  test('a bid whose ownerDisputed marker is cleared is readable again (SKY-003 round-8 follow-up, Fix 1)', async () => {
    // Positive control: ownerDisputed: false — what the migration
    // writes when a later run verifies the reconciled subUserId —
    // restores the sub's read. The migration test pins the clearing;
    // this pins the rules side.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'disputed-bid-3', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
      ownerDisputed: { booleanValue: false },
    });
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    const snap = await getDoc(doc(db, 'bids', 'disputed-bid-3'));
    expect(snap.exists()).toBe(true);
  });

  // SKY-003 round 10 (C2, ChatGPT ninth review): the sub read rule
  // also requires ownerDisputed != true, so the portal's My Bids query
  // must carry the explicit ownerDisputed == false filter — a query
  // that cannot satisfy the rule is denied as a whole, and My Bids
  // came back empty. The explicit-false model: writers stamp false
  // on every undisputed bid (API route, manual modal, migration), so
  // the filter matches exactly the bids the sub may see.
  test('sub My Bids query with ownerDisputed == false returns valid bids and excludes disputed bids (SKY-003 round 10, C2)', async () => {
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'mybids-valid-1', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
      ownerDisputed: { booleanValue: false },
    });
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'mybids-disputed-1', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '2000' },
      ownerDisputed: { booleanValue: true },
    });
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    // The portal's exact query shape (SubcontractorPortal.tsx).
    const snap = await getDocs(
      query(collection(db, 'bids'), where('subUserId', '==', subUid), where('ownerDisputed', '==', false)),
    );
    const ids = snap.docs.map(d => d.id);
    expect(ids).toContain('mybids-valid-1');
    expect(ids).not.toContain('mybids-disputed-1');
    // The OLD query (no ownerDisputed filter) is denied as a whole:
    // it could return the disputed bid, so the rule cannot satisfy
    // it. This is the regression the filter fixes.
    await expect(
      getDocs(query(collection(db, 'bids'), where('subUserId', '==', subUid))),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('a sub cannot flip ownerDisputed on their own bid via update (SKY-003 round 10, C2)', async () => {
    // The marker is staff-only: a sub must never be able to clear a
    // dispute to regain access, or set one to hide a bid. The seed
    // bid is undisputed (ownerDisputed: false), so the ONLY failing
    // conjunct is the lock list — the sub disjunct would otherwise
    // admit a content update.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'mybids-lock-1', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
      ownerDisputed: { booleanValue: false },
    });
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'bids', 'mybids-lock-1'), { ownerDisputed: true }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    // The write did not land.
    await signIn(GC_EMAIL);
    const snap = await getDoc(doc(db, 'bids', 'mybids-lock-1'));
    expect((snap.data() as any)?.ownerDisputed).toBe(false);
  });

  test('a PM cannot flip ownerDisputed on an assigned-project bid via update (SKY-003 round 10, C2)', async () => {
    // Same lock, PM branch: the PM is assigned to proj-1, so the
    // ONLY failing conjunct is the lock list.
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'bids', 'mybids-lock-1'), { ownerDisputed: true }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    await signIn(GC_EMAIL);
    const snap = await getDoc(doc(db, 'bids', 'mybids-lock-1'));
    expect((snap.data() as any)?.ownerDisputed).toBe(false);
  });

  test('GC CAN clear ownerDisputed on a disputed bid (SKY-003 round 10, C2)', async () => {
    // Staff reconciliation path: the GC branch has no ownerDisputed
    // lock, so a GC can clear the marker — and the sub can read the
    // bid again afterwards.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'mybids-disputed-2', {
      status: { stringValue: 'received' },
      subUserId: { stringValue: subUid },
      subContactId: { stringValue: subUid },
      projectId: { stringValue: 'proj-1' },
      bidRequestId: { stringValue: 'br-1' },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
      ownerDisputed: { booleanValue: true },
    });
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await updateDoc(doc(db, 'bids', 'mybids-disputed-2'), { ownerDisputed: false });
    await signIn(SUB_EMAIL);
    const snap = await getDoc(doc(db, 'bids', 'mybids-disputed-2'));
    expect(snap.exists()).toBe(true);
  });

  // SKY-003 round-8 follow-up (Fix 2, Claude verification): round 8
  // scoped bid-request READS only; create/update/delete were still
  // isGC() / isAdmin() || isGC(), and isGC() includes PMs — a PM
  // could create, update, or delete a bid request on a project they
  // are not assigned to. Writes are now scoped the same way as reads
  // (GC/admin anywhere, PM only on assigned projects); delete is
  // GC/admin only.
  test('a PM cannot create a bid request on a project they are not assigned to (SKY-003 round-8 follow-up, Fix 2)', async () => {
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      setDoc(doc(db, 'projects', 'proj-2', 'bidRequests', 'br-pm-new'), {
        invitedSubIds: [subUid],
        trade: 'Electrical',
        projectName: 'Other Project',
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('a PM CAN create a bid request on a project they are assigned to (SKY-003 round-8 follow-up, Fix 2)', async () => {
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await setDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-pm-assigned'), {
      invitedSubIds: [subUid],
      trade: 'Electrical',
      projectName: 'Rules Test Project',
    });
    const snap = await getDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-pm-assigned'));
    expect(snap.exists()).toBe(true);
  });

  test('a PM cannot update a bid request on a project they are not assigned to (SKY-003 round-8 follow-up, Fix 2)', async () => {
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'projects', 'proj-2', 'bidRequests', 'br-2'), { notes: 'pm note' }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('a PM CAN update a bid request on a project they are assigned to (SKY-003 round-8 follow-up, Fix 2)', async () => {
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await updateDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-1'), { notes: 'pm note' });
    const snap = await getDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-1'));
    expect((snap.data() as any)?.notes).toBe('pm note');
  });

  test('a PM cannot delete a bid request, even on a project they are assigned to (SKY-003 round-8 follow-up, Fix 2)', async () => {
    // Delete is GC/admin only (same precedent as the bids delete
    // rule) — a PM who needs a request removed asks the GC/admin.
    // br-pm-del is seeded on proj-1, where the PM IS assigned, so
    // assignment is not what denies this.
    await emulatorCreateDoc(FIRESTORE_REST, 'projects/proj-1/bidRequests', 'br-pm-del', {
      invitedSubIds: { arrayValue: { values: [{ stringValue: subUid }] } },
      trade: { stringValue: 'Electrical' },
      projectName: { stringValue: 'Rules Test Project' },
    });
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(deleteDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-pm-del'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
    const snap = await getDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-pm-del'));
    expect(snap.exists()).toBe(true);
  });

  test('a PM cannot delete a bid request on a project they are not assigned to (SKY-003 round-8 follow-up, Fix 2)', async () => {
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(deleteDoc(doc(db, 'projects', 'proj-2', 'bidRequests', 'br-2'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
    // CI run 49081153205 fix: read the survivor back as the GC. The PM
    // is NOT assigned to proj-2, so the bidRequests READ rule denies
    // them too (pmAssignedTo('proj-2') is false; br-2 carries only the
    // designer's email) — the old PM read-back threw permission-denied
    // even though the delete itself was correctly denied.
    await signIn(GC_EMAIL);
    const snap = await getDoc(doc(getTestFirebase().db, 'projects', 'proj-2', 'bidRequests', 'br-2'));
    expect(snap.exists()).toBe(true);
  });

  test('GC CAN create, update, and delete a bid request on any project (SKY-003 round-8 follow-up, Fix 2)', async () => {
    // Positive control: GC/admin keep full write access anywhere —
    // proj-2, where the PM is not assigned.
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await setDoc(doc(db, 'projects', 'proj-2', 'bidRequests', 'br-gc-tmp'), {
      invitedSubIds: [subUid],
      trade: 'Electrical',
      projectName: 'Other Project',
    });
    await updateDoc(doc(db, 'projects', 'proj-2', 'bidRequests', 'br-gc-tmp'), { notes: 'gc note' });
    await deleteDoc(doc(db, 'projects', 'proj-2', 'bidRequests', 'br-gc-tmp'));
    const snap = await getDoc(doc(db, 'projects', 'proj-2', 'bidRequests', 'br-gc-tmp'));
    expect(snap.exists()).toBe(false);
  });

  test('client cannot read a bid even with visibleToClient: true (exposure is latent)', async () => {
    // Seed the bid as the emulator owner (bypasses rules), then read as the client.
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'visible-bid-1', {
      status: { stringValue: 'received' },
      subContactId: { stringValue: subUid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
      visibleToClient: { booleanValue: true },
    });
    await signIn(CLIENT_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'bids', 'visible-bid-1'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
    expect(clientUid).toBeTruthy();
  });

  // ── Facet verify (Dec 18, 2026): subTakeoffs rules ──────────────────
  // ChatGPT's conditional NO-GO asked for targeted proof that a TEST
  // invite cannot expose another project's plans/measurements/
  // takeoffs: (1) authorized create/read succeeds, cross-project and
  // uninvited access fails; (2) identity fields are immutable. Seeds:
  // br-1 (proj-1) trusts subUid via trustedInvitedSubIds; sub2 is
  // invited nowhere on proj-1; the PM is assigned to proj-1 only
  // (proj-2 lists sub2, proj-3 the designer).

  test('invited sub CAN create their own subTakeoff against br-1/proj-1 (facet verify)', async () => {
    // Positive control, TakeoffStudio openSeedPlan shape: the writer
    // is on br-1's trustedInvitedSubIds, so the create must succeed
    // and the owner must be able to read the doc back.
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await setDoc(doc(db, 'subTakeoffs', 'takeoff-invited-create-1'), takeoffPayload());
    const snap = await getDoc(doc(db, 'subTakeoffs', 'takeoff-invited-create-1'));
    expect(snap.exists()).toBe(true);
    expect(snap.data()?.subUserId).toBe(subUid);
    expect(snap.data()?.projectId).toBe('proj-1');
    expect(snap.data()?.bidRequestId).toBe('br-1');
    expect(snap.data()?.measurements).toEqual([]);
  });

  test('uninvited sub cannot create a subTakeoff against br-1/proj-1 (facet verify)', async () => {
    // sub2 is a real sub with a well-formed payload naming themselves,
    // but br-1 never invited them: their uid is not in
    // trustedInvitedSubIds and their email is not in invitedSubIds.
    await signIn(SUB2_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      setDoc(
        doc(db, 'subTakeoffs', 'takeoff-uninvited-create-1'),
        takeoffPayload({ subUserId: sub2Uid, createdBy: sub2Uid, updatedBy: sub2Uid }),
      ),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('invited sub cannot create a subTakeoff claiming a different project (facet verify)', async () => {
    // The invitation is scoped to (proj-1, br-1). Naming proj-2 with
    // br-1 fails because no br-1 exists under proj-2; naming proj-2
    // with br-2 — a request that DOES exist there — still fails
    // because the writer is not trusted/invited on br-2. The second
    // case is the one that proves the check is invitation-scoped,
    // not just existence-scoped.
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      setDoc(doc(db, 'subTakeoffs', 'takeoff-cross-project-1'), takeoffPayload({ projectId: 'proj-2' })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(
      setDoc(
        doc(db, 'subTakeoffs', 'takeoff-cross-project-2'),
        takeoffPayload({ projectId: 'proj-2', bidRequestId: 'br-2' }),
      ),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('invited sub cannot create a subTakeoff with empty or null identifiers (facet verify)', async () => {
    // An empty projectId/bidRequestId names no real invitation, and
    // a null bidRequestId is what TakeoffStudio stamps when no bid
    // context is passed (scope?.bidRequestId || null) — under the
    // new rule that shape must not create an unscoped takeoff.
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      setDoc(doc(db, 'subTakeoffs', 'takeoff-empty-project-1'), takeoffPayload({ projectId: '' })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(
      setDoc(doc(db, 'subTakeoffs', 'takeoff-empty-request-1'), takeoffPayload({ bidRequestId: '' })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    await expect(
      setDoc(doc(db, 'subTakeoffs', 'takeoff-null-request-1'), takeoffPayload({ bidRequestId: null })),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('another sub cannot read the owner subTakeoff (facet verify)', async () => {
    await seedSubTakeoff('takeoff-read-owner-1');
    // Positive control first: the doc exists and its owner reads it,
    // so sub2's denial below is isolation, not a missing doc.
    await signIn(SUB_EMAIL);
    const ownerSnap = await getDoc(doc(getTestFirebase().db, 'subTakeoffs', 'takeoff-read-owner-1'));
    expect(ownerSnap.exists()).toBe(true);
    await signIn(SUB2_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'subTakeoffs', 'takeoff-read-owner-1'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('unassigned PM cannot read a subTakeoff; assigned PM and GC can (facet verify)', async () => {
    // The PM IS assigned to proj-1, so the unassigned case needs a
    // takeoff on proj-2 (seeded via REST admin; its assignedUserIds
    // lists sub2 only). Staff read is project-scoped: assigned PM
    // reads proj-1's takeoff, the same PM is denied proj-2's, and
    // the GC (isGCOnly) reads proj-2's.
    await seedSubTakeoff('takeoff-read-pm-assigned-1');
    await seedSubTakeoff('takeoff-read-pm-unassigned-1', { projectId: 'proj-2', bidRequestId: 'br-2' });
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    const assignedSnap = await getDoc(doc(db, 'subTakeoffs', 'takeoff-read-pm-assigned-1'));
    expect(assignedSnap.exists()).toBe(true);
    await expect(getDoc(doc(db, 'subTakeoffs', 'takeoff-read-pm-unassigned-1'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
    await signIn(GC_EMAIL);
    const gcSnap = await getDoc(doc(getTestFirebase().db, 'subTakeoffs', 'takeoff-read-pm-unassigned-1'));
    expect(gcSnap.exists()).toBe(true);
    expect(gcSnap.data()?.projectId).toBe('proj-2');
  });

  test('owner CAN update subTakeoff measurements (facet verify)', async () => {
    await seedSubTakeoff('takeoff-update-measurements-1');
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    const measurements = [
      {
        id: 'm-1',
        type: 'linear',
        label: 'Kitchen wall',
        pageNumber: 1,
        points: [
          { x: 10, y: 20 },
          { x: 110, y: 20 },
        ],
        value: 12.5,
        unit: 'ft',
      },
    ];
    await updateDoc(doc(db, 'subTakeoffs', 'takeoff-update-measurements-1'), {
      measurements,
      updatedAt: '2026-12-18T01:00:00.000Z',
    });
    const snap = await getDoc(doc(db, 'subTakeoffs', 'takeoff-update-measurements-1'));
    expect(snap.data()?.measurements).toEqual(measurements);
    // Identity untouched by the legitimate update.
    expect(snap.data()?.projectId).toBe('proj-1');
    expect(snap.data()?.bidRequestId).toBe('br-1');
    expect(snap.data()?.subUserId).toBe(subUid);
  });

  test('owner cannot change subTakeoff projectId (facet verify)', async () => {
    // Re-pointing the doc at proj-2 would move the measurements
    // under another project's staff read scope — identity is locked.
    await seedSubTakeoff('takeoff-update-project-1');
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'subTakeoffs', 'takeoff-update-project-1'), { projectId: 'proj-2' }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    const snap = await getDoc(doc(db, 'subTakeoffs', 'takeoff-update-project-1'));
    expect(snap.data()?.projectId).toBe('proj-1');
  });

  test('owner cannot change subTakeoff bidRequestId (facet verify)', async () => {
    await seedSubTakeoff('takeoff-update-request-1');
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'subTakeoffs', 'takeoff-update-request-1'), { bidRequestId: 'br-stale' }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    const snap = await getDoc(doc(db, 'subTakeoffs', 'takeoff-update-request-1'));
    expect(snap.data()?.bidRequestId).toBe('br-1');
  });

  test('owner cannot change subTakeoff subUserId (facet verify)', async () => {
    // Handing the doc to sub2 would expose the measurements to
    // another sub — subUserId is locked to the creator.
    await seedSubTakeoff('takeoff-update-owner-1');
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'subTakeoffs', 'takeoff-update-owner-1'), { subUserId: sub2Uid }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    const snap = await getDoc(doc(db, 'subTakeoffs', 'takeoff-update-owner-1'));
    expect(snap.data()?.subUserId).toBe(subUid);
  });
});

describe('SKY-003 round 4 (P0-1): user profile rules — no self-promotion', () => {
  // The old users rule let ANY signed-in user write ANY field on their
  // own user doc, including `role` — while getUserRole() reads role
  // straight from that doc (ChatGPT third review, Finding 1). A client
  // could promote themselves to gc/admin and every role check would
  // trust it. The rule is now field-level: admins write anything; a
  // user creating their own profile may only set ordinary signup fields
  // with a bounded role; a user updating their own profile may only
  // touch notification prefs / consent stamps / FCM tokens.
  const ADMIN2_EMAIL = 'admin-r4-rules-test@skyelineos.test';
  const CLIENT2_EMAIL = 'client2-r4-rules-test@skyelineos.test';
  const CLIENT3_EMAIL = 'client3-r4-rules-test@skyelineos.test';
  const DESIGNER2_EMAIL = 'designer2-r4-rules-test@skyelineos.test';
  const SUB4_EMAIL = 'sub4-r4-rules-test@skyelineos.test';
  const FRESH1_EMAIL = 'fresh1-r4-rules-test@skyelineos.test';
  const FRESH2_EMAIL = 'fresh2-r4-rules-test@skyelineos.test';
  const FRESH3_EMAIL = 'fresh3-r4-rules-test@skyelineos.test';

  let client2Uid = '';
  let client3Uid = '';
  let designer2Uid = '';
  let sub4Uid = '';

  beforeAll(async () => {
    assertEmulatorSafe(EMULATOR_PROJECT);
    await seedUser(ADMIN2_EMAIL, 'admin');
    client2Uid = await seedUser(CLIENT2_EMAIL, 'client');
    client3Uid = await seedUser(CLIENT3_EMAIL, 'client');
    designer2Uid = await seedUser(DESIGNER2_EMAIL, 'designer');
    sub4Uid = await seedUser(SUB4_EMAIL, 'sub');
    // Contact card whose email matches the fresh1 user — used by the
    // create-with-linkedContactId tests.
    await emulatorCreateDoc(FIRESTORE_REST, 'contacts', 'contact-r4-fresh1', {
      email: { stringValue: FRESH1_EMAIL.toLowerCase() },
      role: { stringValue: 'client' },
    });
    // SKY-003 round 5 (Finding 2): a second email-matched contact for
    // the UNVERIFIED-claim test — fresh6 registers with THIS email
    // (unverified), so the email matches and the ONLY failing conjunct
    // is the verified check. Without a dedicated contact the test would
    // be denied by the email mismatch instead and prove nothing.
    await emulatorCreateDoc(FIRESTORE_REST, 'contacts', 'contact-r4-fresh6', {
      email: { stringValue: 'fresh6-r4-rules-test@skyelineos.test' },
      role: { stringValue: 'client' },
    });
  });

  test('client cannot promote themselves to gc', async () => {
    await signIn(CLIENT2_EMAIL);
    const { db } = getTestFirebase();
    await expect(updateDoc(doc(db, 'users', client2Uid), { role: 'gc' })).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('designer cannot promote themselves to admin', async () => {
    await signIn(DESIGNER2_EMAIL);
    const { db } = getTestFirebase();
    await expect(updateDoc(doc(db, 'users', designer2Uid), { role: 'admin' })).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('sub cannot set compliance fields on their own profile', async () => {
    await signIn(SUB4_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'users', sub4Uid), {
        w9Filed: true,
        insuranceCurrent: true,
        agreementSigned: true,
        contractorLicenseNumber: 'LIC-1',
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('client cannot change their own linkedContactId', async () => {
    await signIn(CLIENT2_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'users', client2Uid), { linkedContactId: 'contact-someone-else' }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('legitimate profile updates still work (notification prefs + FCM token)', async () => {
    await signIn(CLIENT2_EMAIL);
    const { db } = getTestFirebase();
    await updateDoc(doc(db, 'users', client2Uid), {
      notificationPrefs: { email: true },
      fcmTokens: ['tok-1'],
    });
    const snap = await getDoc(doc(db, 'users', client2Uid));
    expect((snap.data() as any)?.notificationPrefs?.email).toBe(true);
  });

  test('self-create with role admin is denied', async () => {
    const uid = await emulatorSignUp(AUTH_REST, FRESH3_EMAIL, PASSWORD);
    await signIn(FRESH3_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      setDoc(doc(db, 'users', uid), { email: FRESH3_EMAIL, name: 'Fresh Three', role: 'admin' }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('self-create with role client is allowed', async () => {
    const uid = await emulatorSignUp(AUTH_REST, FRESH2_EMAIL, PASSWORD);
    await signIn(FRESH2_EMAIL);
    const { db } = getTestFirebase();
    await setDoc(doc(db, 'users', uid), { email: FRESH2_EMAIL, name: 'Fresh Two', role: 'client' });
    const snap = await getDoc(doc(db, 'users', uid));
    expect((snap.data() as any)?.role).toBe('client');
  });

  test('self-create with a linkedContactId matching their VERIFIED email is allowed (SKY-003 round 5, Finding 2)', async () => {
    // Round 5: the link now requires a VERIFIED email. The old version of
    // this test signed up a fresh (unverified) account and expected the
    // link to pass — that is exactly the hole Finding 2 closes (anyone
    // can register with someone else's unregistered email and claim
    // their contact). Verify first; the unverified half is the test
    // directly below.
    const uid = await emulatorSignUp(AUTH_REST, FRESH1_EMAIL, PASSWORD);
    await emulatorVerifyEmail(AUTH_REST, FRESH1_EMAIL, PASSWORD);
    await signIn(FRESH1_EMAIL);
    const { db } = getTestFirebase();
    await setDoc(doc(db, 'users', uid), {
      email: FRESH1_EMAIL,
      name: 'Fresh One',
      role: 'client',
      linkedContactId: 'contact-r4-fresh1',
    });
    const snap = await getDoc(doc(db, 'users', uid));
    expect((snap.data() as any)?.linkedContactId).toBe('contact-r4-fresh1');
  });

  test('self-create with a linkedContactId matching an UNVERIFIED email is denied (SKY-003 round 5, Finding 2)', async () => {
    // The attack Finding 2 closes: register with the victim's
    // unregistered email and claim their contact. The email matches
    // (fresh6 registers with contact-r4-fresh6's exact email), but the
    // token is unverified — the link must fail. Isolation: the email
    // match passes, so the ONLY failing conjunct is the verified check —
    // reverting that clause alone flips this test to allowed.
    const uid = await emulatorSignUp(AUTH_REST, 'fresh6-r4-rules-test@skyelineos.test', PASSWORD);
    await signIn('fresh6-r4-rules-test@skyelineos.test');
    const { db } = getTestFirebase();
    await expect(
      setDoc(doc(db, 'users', uid), {
        email: 'fresh6-r4-rules-test@skyelineos.test',
        name: 'Fresh Six',
        role: 'client',
        linkedContactId: 'contact-r4-fresh6',
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('self-create with a linkedContactId for someone else is denied', async () => {
    // FRESH2's doc already exists from the earlier create test, so use a
    // brand-new auth user whose email does NOT match contact-r4-fresh1.
    const uid = await emulatorSignUp(AUTH_REST, 'fresh4-r4-rules-test@skyelineos.test', PASSWORD);
    await signIn('fresh4-r4-rules-test@skyelineos.test');
    const { db } = getTestFirebase();
    await expect(
      setDoc(doc(db, 'users', uid), {
        email: 'fresh4-r4-rules-test@skyelineos.test',
        name: 'Fresh Four',
        role: 'client',
        linkedContactId: 'contact-r4-fresh1',
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('self-create with linkedContactId null is allowed (SKY-003 round-4 follow-up, P0-1)', async () => {
    // SignIn matches an existing contact by email OR phone OR full name.
    // When the match is by phone or name with a different email, the
    // user-create rule denies a linkedContactId claim — so SignIn now
    // writes linkedContactId: null for that case instead of failing
    // registration. That payload must be allowed, and the contact keeps
    // linkedUserId (stamped by SignIn), so the association is preserved.
    // This test pins the allowed half; the denied half is the test above.
    const uid = await emulatorSignUp(AUTH_REST, 'fresh5-r4-rules-test@skyelineos.test', PASSWORD);
    await signIn('fresh5-r4-rules-test@skyelineos.test');
    const { db } = getTestFirebase();
    await setDoc(doc(db, 'users', uid), {
      email: 'fresh5-r4-rules-test@skyelineos.test',
      name: 'Fresh Five',
      role: 'client',
      linkedContactId: null,
    });
    const snap = await getDoc(doc(db, 'users', uid));
    expect((snap.data() as any)?.role).toBe('client');
    expect((snap.data() as any)?.linkedContactId).toBeNull();
  });

  test('admin CAN change another user role (UserManagement path still works)', async () => {
    // Runs last in this describe: it changes client3's role, so no later
    // test may depend on client3 still being a client.
    await signIn(ADMIN2_EMAIL);
    const { db } = getTestFirebase();
    await updateDoc(doc(db, 'users', client3Uid), { role: 'gc' });
    const snap = await getDoc(doc(db, 'users', client3Uid));
    expect((snap.data() as any)?.role).toBe('gc');
  });
});

describe('SKY-003 round 5 (Findings 1 + 2 + 10): verified-email user-profile creation', () => {
  // Finding 1: a new account must NOT self-create as designer/sub with
  // no linked contact and no invitation — ordinary client
  // self-registration only; designer/sub need a verified-email link to
  // a contact whose role matches. Finding 2: email matching must prove
  // ownership (email_verified), and the contact must not already be
  // linked to another uid. Finding 10: the first-sign-in contact lookup
  // needs a read carve-out that lets a verified user read ONLY their own
  // contact by email — and the auto-link stamp needs linkedVia.
  //
  // Every test uses its own fresh Auth account (emulatorSignUp) so the
  // tests stay independent of each other's order. A verified test signs
  // up, verifies with emulatorVerifyEmail, then signs in — the sign-in
  // token then carries email_verified: true.
  const SUB5A_EMAIL = 'sub5a-r5-rules-test@skyelineos.test';
  const SUB5B_EMAIL = 'sub5b-r5-rules-test@skyelineos.test';
  const SUB5C_EMAIL = 'sub5c-r5-rules-test@skyelineos.test';
  const SUB5D_EMAIL = 'sub5d-r5-rules-test@skyelineos.test';
  const SUB5E_EMAIL = 'sub5e-r5-rules-test@skyelineos.test';
  const DESIGNER5A_EMAIL = 'designer5a-r5-rules-test@skyelineos.test';
  const DESIGNER5B_EMAIL = 'designer5b-r5-rules-test@skyelineos.test';
  const CLIENT5_EMAIL = 'client5-r5-rules-test@skyelineos.test';
  const TEAM5A_EMAIL = 'team5a-r5-rules-test@skyelineos.test';
  const TEAM5B_EMAIL = 'team5b-r5-rules-test@skyelineos.test';
  const AUTOLINK_EMAIL = 'autolink-r5-rules-test@skyelineos.test';
  const AUTOLINK2_EMAIL = 'autolink2-r5-rules-test@skyelineos.test';
  const AUTOLINK_UNVERIFIED_EMAIL = 'autolink-unverified-r5-rules-test@skyelineos.test';
  const READ_UNVERIFIED_EMAIL = 'read-unverified-r5-rules-test@skyelineos.test';

  beforeAll(async () => {
    assertEmulatorSafe(EMULATOR_PROJECT);
    const seedContact = (id: string, email: string, role: string, linkedUserId?: string) =>
      emulatorCreateDoc(FIRESTORE_REST, 'contacts', id, {
        email: { stringValue: email },
        role: { stringValue: role },
        ...(linkedUserId ? { linkedUserId: { stringValue: linkedUserId } } : {}),
      });
    await seedContact('contact-r5-sub-a', SUB5A_EMAIL, 'subcontractor');
    await seedContact('contact-r5-sub-b', SUB5B_EMAIL, 'subcontractor');
    await seedContact('contact-r5-sub-c', SUB5C_EMAIL, 'client');
    await seedContact('contact-r5-sub-d', SUB5D_EMAIL, 'subcontractor', 'some-other-uid');
    await seedContact('contact-r5-designer-a', DESIGNER5A_EMAIL, 'designer');
    await seedContact('contact-r5-client', CLIENT5_EMAIL, 'client');
    await seedContact('contact-r5-autolink', AUTOLINK_EMAIL, 'subcontractor');
    await seedContact('contact-r5-autolink-other', AUTOLINK2_EMAIL, 'subcontractor', 'some-other-uid');
    await seedContact('contact-r5-autolink-unverified', AUTOLINK_UNVERIFIED_EMAIL, 'client');
  });

  test('unverified sub cannot self-create as sub with an email-matching contact', async () => {
    // The email matches the contact, but the token is unverified — the
    // link (and therefore the sub role) must fail.
    const uid = await emulatorSignUp(AUTH_REST, SUB5A_EMAIL, PASSWORD);
    await signIn(SUB5A_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      setDoc(doc(db, 'users', uid), {
        email: SUB5A_EMAIL,
        name: 'Sub Five A',
        role: 'sub',
        linkedContactId: 'contact-r5-sub-a',
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('verified sub CAN self-create as sub with a role-matching contact', async () => {
    // The legitimate path: verified email + contact whose role is a
    // sub-type role. The GC created that contact, so it is the trusted
    // attestation.
    const uid = await emulatorSignUp(AUTH_REST, SUB5B_EMAIL, PASSWORD);
    await emulatorVerifyEmail(AUTH_REST, SUB5B_EMAIL, PASSWORD);
    await signIn(SUB5B_EMAIL);
    const { db } = getTestFirebase();
    await setDoc(doc(db, 'users', uid), {
      email: SUB5B_EMAIL,
      name: 'Sub Five B',
      role: 'sub',
      linkedContactId: 'contact-r5-sub-b',
    });
    const snap = await getDoc(doc(db, 'users', uid));
    expect((snap.data() as any)?.role).toBe('sub');
    expect((snap.data() as any)?.linkedContactId).toBe('contact-r5-sub-b');
  });

  test('verified designer CAN self-create as designer with a role-matching contact', async () => {
    const uid = await emulatorSignUp(AUTH_REST, DESIGNER5A_EMAIL, PASSWORD);
    await emulatorVerifyEmail(AUTH_REST, DESIGNER5A_EMAIL, PASSWORD);
    await signIn(DESIGNER5A_EMAIL);
    const { db } = getTestFirebase();
    await setDoc(doc(db, 'users', uid), {
      email: DESIGNER5A_EMAIL,
      name: 'Designer Five A',
      role: 'designer',
      linkedContactId: 'contact-r5-designer-a',
    });
    const snap = await getDoc(doc(db, 'users', uid));
    expect((snap.data() as any)?.role).toBe('designer');
  });

  test('verified sub cannot self-create as sub with a CLIENT contact (role mismatch)', async () => {
    // The email matches and is verified, but the contact's role is
    // 'client' — a sub role needs a sub-type contact. Isolation: the
    // verified link passes, so the ONLY failing conjunct is the role
    // agreement.
    const uid = await emulatorSignUp(AUTH_REST, SUB5C_EMAIL, PASSWORD);
    await emulatorVerifyEmail(AUTH_REST, SUB5C_EMAIL, PASSWORD);
    await signIn(SUB5C_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      setDoc(doc(db, 'users', uid), {
        email: SUB5C_EMAIL,
        name: 'Sub Five C',
        role: 'sub',
        linkedContactId: 'contact-r5-sub-c',
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('verified sub cannot self-create as sub with a contact linked to someone else', async () => {
    // The email matches and is verified, but the contact already belongs
    // to another uid — no stealing the link.
    const uid = await emulatorSignUp(AUTH_REST, SUB5D_EMAIL, PASSWORD);
    await emulatorVerifyEmail(AUTH_REST, SUB5D_EMAIL, PASSWORD);
    await signIn(SUB5D_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      setDoc(doc(db, 'users', uid), {
        email: SUB5D_EMAIL,
        name: 'Sub Five D',
        role: 'sub',
        linkedContactId: 'contact-r5-sub-d',
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('self-create as sub with NO linked contact is denied', async () => {
    // Finding 1, the core case: no contact, no invitation — a sub role
    // is not self-creatable.
    const uid = await emulatorSignUp(AUTH_REST, SUB5E_EMAIL, PASSWORD);
    await signIn(SUB5E_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      setDoc(doc(db, 'users', uid), {
        email: SUB5E_EMAIL,
        name: 'Sub Five E',
        role: 'sub',
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('self-create as designer with NO linked contact is denied', async () => {
    const uid = await emulatorSignUp(AUTH_REST, DESIGNER5B_EMAIL, PASSWORD);
    await signIn(DESIGNER5B_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      setDoc(doc(db, 'users', uid), {
        email: DESIGNER5B_EMAIL,
        name: 'Designer Five B',
        role: 'designer',
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('pending_team self-create with no link is allowed; with a link is denied', async () => {
    // The inert request states the admin approval flow consumes — they
    // never carry a contact link.
    const uidA = await emulatorSignUp(AUTH_REST, TEAM5A_EMAIL, PASSWORD);
    await signIn(TEAM5A_EMAIL);
    const { db } = getTestFirebase();
    await setDoc(doc(db, 'users', uidA), {
      email: TEAM5A_EMAIL,
      name: 'Team Five A',
      role: 'pending_team',
    });
    const snapA = await getDoc(doc(db, 'users', uidA));
    expect((snapA.data() as any)?.role).toBe('pending_team');

    const uidB = await emulatorSignUp(AUTH_REST, TEAM5B_EMAIL, PASSWORD);
    await emulatorVerifyEmail(AUTH_REST, TEAM5B_EMAIL, PASSWORD);
    await signIn(TEAM5B_EMAIL);
    await expect(
      setDoc(doc(db, 'users', uidB), {
        email: TEAM5B_EMAIL,
        name: 'Team Five B',
        role: 'pending_team',
        linkedContactId: 'contact-r5-client',
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('verified user can read their own contact by email (Finding 10 carve-out)', async () => {
    // The first-sign-in lookup: a verified user queries contacts by
    // their own email and gets exactly their doc — nothing else.
    const uid = await emulatorSignUp(AUTH_REST, CLIENT5_EMAIL, PASSWORD);
    await emulatorVerifyEmail(AUTH_REST, CLIENT5_EMAIL, PASSWORD);
    await signIn(CLIENT5_EMAIL);
    const { db } = getTestFirebase();
    const snap = await getDocs(
      query(collection(db, 'contacts'), where('email', '==', CLIENT5_EMAIL)),
    );
    expect(snap.docs.map(d => d.id)).toEqual(['contact-r5-client']);
    expect(uid).toBeTruthy();
  });

  test('unverified user cannot read contacts by email', async () => {
    await emulatorSignUp(AUTH_REST, READ_UNVERIFIED_EMAIL, PASSWORD);
    await signIn(READ_UNVERIFIED_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      getDocs(query(collection(db, 'contacts'), where('email', '==', READ_UNVERIFIED_EMAIL))),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('verified user cannot read another user contact by email', async () => {
    // The carve-out is per-email: a verified client querying for a
    // sub's contact email is denied — the returned docs would not
    // satisfy the rule.
    await signIn(CLIENT5_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      getDocs(query(collection(db, 'contacts'), where('email', '==', SUB5B_EMAIL))),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('verified user can auto-link their own contact with the linkedVia stamp', async () => {
    const uid = await emulatorSignUp(AUTH_REST, AUTOLINK_EMAIL, PASSWORD);
    await emulatorVerifyEmail(AUTH_REST, AUTOLINK_EMAIL, PASSWORD);
    await signIn(AUTOLINK_EMAIL);
    const { db } = getTestFirebase();
    await updateDoc(doc(db, 'contacts', 'contact-r5-autolink'), {
      linkedUserId: uid,
      linkedAt: new Date('2026-12-09T00:00:00Z'),
      linkedVia: 'verified_email',
    });
    const snap = await getDoc(doc(db, 'contacts', 'contact-r5-autolink'));
    expect((snap.data() as any)?.linkedUserId).toBe(uid);
    expect((snap.data() as any)?.linkedVia).toBe('verified_email');
  });

  test('auto-link without the linkedVia stamp is denied', async () => {
    // The stamp is REQUIRED, not optional — it is the provenance
    // /api/bids/submit trusts.
    //
    // FIXTURE CORRECTION (CI run 49081792731): this test used to write to
    // contact-r5-autolink, which the PREVIOUS test already stamped with
    // linkedVia 'verified_email'. The rule checks the resulting document
    // (request.resource.data.get('linkedVia', '') == 'verified_email'),
    // and the old write re-sent the stored linkedUserId + the identical
    // linkedAt — an empty diff whose post-image still carried the stored
    // stamp. That post-image is identical to the compliant write's, and
    // rules v2 cannot see which fields a client sent, so the write was
    // (correctly) allowed: the stamp was never actually missing.
    //
    // The stamp is now genuinely absent: a dedicated contact carrying a
    // LEGACY link to this caller with NO linkedVia (the unproven
    // manual-claim shape, round 5 Finding 3). The email is verified and
    // matches, the contact is linked to the caller, and the diff touches
    // only linkedUserId/linkedAt — so the ONLY failing conjunct is the
    // missing stamp. The control below proves it.
    await signIn(AUTOLINK_EMAIL);
    const { db } = getTestFirebase();
    const snap0 = await getDoc(doc(db, 'contacts', 'contact-r5-autolink'));
    const uid = (snap0.data() as any)?.linkedUserId as string;
    expect(uid).toBeTruthy();
    await emulatorCreateDoc(FIRESTORE_REST, 'contacts', 'contact-r5-autolink-nostamp', {
      email: { stringValue: AUTOLINK_EMAIL },
      role: { stringValue: 'subcontractor' },
      linkedUserId: { stringValue: uid },
    });
    await expect(
      updateDoc(doc(db, 'contacts', 'contact-r5-autolink-nostamp'), {
        linkedUserId: uid,
        linkedAt: new Date('2026-12-09T00:00:00Z'),
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    // Control: the SAME write plus the stamp is allowed — the denial
    // above is the stamp requirement, not any other conjunct.
    await updateDoc(doc(db, 'contacts', 'contact-r5-autolink-nostamp'), {
      linkedUserId: uid,
      linkedAt: new Date('2026-12-09T00:00:00Z'),
      linkedVia: 'verified_email',
    });
    const snap1 = await getDoc(doc(db, 'contacts', 'contact-r5-autolink-nostamp'));
    expect((snap1.data() as any)?.linkedVia).toBe('verified_email');
  });

  test('unverified user cannot auto-link their own contact', async () => {
    const uid = await emulatorSignUp(AUTH_REST, AUTOLINK_UNVERIFIED_EMAIL, PASSWORD);
    await signIn(AUTOLINK_UNVERIFIED_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'contacts', 'contact-r5-autolink-unverified'), {
        linkedUserId: uid,
        linkedAt: new Date('2026-12-09T00:00:00Z'),
        linkedVia: 'verified_email',
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('verified user cannot auto-link a contact linked to someone else', async () => {
    const uid = await emulatorSignUp(AUTH_REST, AUTOLINK2_EMAIL, PASSWORD);
    await emulatorVerifyEmail(AUTH_REST, AUTOLINK2_EMAIL, PASSWORD);
    await signIn(AUTOLINK2_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      updateDoc(doc(db, 'contacts', 'contact-r5-autolink-other'), {
        linkedUserId: uid,
        linkedAt: new Date('2026-12-09T00:00:00Z'),
        linkedVia: 'verified_email',
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });
});

describe('SKY-003 round 7 (P4): /clients reads are scoped to the linked homeowner + staff', () => {
  // The old rule was `allow read: if isGC() || isSignedIn()` — every
  // authenticated user (clients, subs, designers) could read every
  // client document: names, addresses, emails, phones, budgets. Now a
  // homeowner reads ONLY their own doc (linkedUserId == uid, or the
  // doc's email equals their VERIFIED auth email) and staff read all.
  const CLIENT_A_EMAIL = 'client-a-r7-rules-test@skyelineos.test';
  const CLIENT_B_EMAIL = 'client-b-r7-rules-test@skyelineos.test';
  const CLIENT_C_EMAIL = 'client-c-r7-rules-test@skyelineos.test';
  const CLIENT_D_EMAIL = 'client-d-r7-rules-test@skyelineos.test';
  const GC_R7_EMAIL = 'gc-r7-rules-test@skyelineos.test';

  let clientAUid = '';
  let clientBUid = '';

  beforeAll(async () => {
    assertEmulatorSafe(EMULATOR_PROJECT);
    clientAUid = await seedUser(CLIENT_A_EMAIL, 'client');
    clientBUid = await seedUser(CLIENT_B_EMAIL, 'client');
    await seedUser(GC_R7_EMAIL, 'gc');
    // Client A and B docs are linked by linkedUserId (the stamp SignIn
    // writes when a match is found). Client C's doc has NO linkedUserId
    // — only an email — so it isolates the verified-email arm. Client
    // D's doc likewise, for the unverified negative control.
    await emulatorCreateDoc(FIRESTORE_REST, 'clients', 'client-a', {
      name: { stringValue: 'Client A' },
      email: { stringValue: CLIENT_A_EMAIL },
      phone: { stringValue: '2085550101' },
      linkedUserId: { stringValue: clientAUid },
    });
    await emulatorCreateDoc(FIRESTORE_REST, 'clients', 'client-b', {
      name: { stringValue: 'Client B' },
      email: { stringValue: CLIENT_B_EMAIL },
      phone: { stringValue: '2085550102' },
      linkedUserId: { stringValue: clientBUid },
    });
    await emulatorCreateDoc(FIRESTORE_REST, 'clients', 'client-c', {
      name: { stringValue: 'Client C' },
      email: { stringValue: CLIENT_C_EMAIL },
      phone: { stringValue: '2085550103' },
    });
    await emulatorCreateDoc(FIRESTORE_REST, 'clients', 'client-d', {
      name: { stringValue: 'Client D' },
      email: { stringValue: CLIENT_D_EMAIL },
      phone: { stringValue: '2085550104' },
    });
  });

  test('homeowner A can read their own client doc (linkedUserId)', async () => {
    await signIn(CLIENT_A_EMAIL);
    const { db } = getTestFirebase();
    const snap = await getDoc(doc(db, 'clients', 'client-a'));
    expect((snap.data() as any)?.name).toBe('Client A');
  });

  test('homeowner A cannot read homeowner B client doc', async () => {
    await signIn(CLIENT_A_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'clients', 'client-b'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('homeowner B cannot read homeowner A client doc', async () => {
    await signIn(CLIENT_B_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'clients', 'client-a'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('staff (GC) can read any client doc', async () => {
    await signIn(GC_R7_EMAIL);
    const { db } = getTestFirebase();
    const snapA = await getDoc(doc(db, 'clients', 'client-a'));
    const snapB = await getDoc(doc(db, 'clients', 'client-b'));
    expect((snapA.data() as any)?.name).toBe('Client A');
    expect((snapB.data() as any)?.name).toBe('Client B');
  });

  test('verified homeowner can read their doc by email even without linkedUserId', async () => {
    await emulatorSignUp(AUTH_REST, CLIENT_C_EMAIL, PASSWORD);
    await emulatorVerifyEmail(AUTH_REST, CLIENT_C_EMAIL, PASSWORD);
    await signIn(CLIENT_C_EMAIL);
    const { db } = getTestFirebase();
    const snap = await getDoc(doc(db, 'clients', 'client-c'));
    expect((snap.data() as any)?.name).toBe('Client C');
  });

  test('unverified homeowner cannot read a doc by email alone', async () => {
    // The email matches the doc, but the token is unverified — an
    // unverified email proves nothing (anyone can register with
    // someone else's unregistered address).
    await emulatorSignUp(AUTH_REST, CLIENT_D_EMAIL, PASSWORD);
    await signIn(CLIENT_D_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'clients', 'client-d'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('a sub cannot read any client doc', async () => {
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(getDoc(doc(db, 'clients', 'client-a'))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('while bid writes are suspended, a GC direct bid create and bid-request update are denied — and allowed again once cleared (SKY-003 round 13, Fix 4)', async () => {
    // The flag is flipped through the client SDK as the ADMIN user —
    // the same path the runbook uses (Firebase console / toggle
    // script). try/finally clears the flag even if an assertion
    // above fails: a leftover suspended flag would deny every later
    // bid/bid-request write in this suite. This test runs LAST in the
    // file, so nothing after it can see the flag either way.
    const { db } = getTestFirebase();
    // Only an admin may write the flag doc — a GC write is denied.
    await signIn(GC_EMAIL);
    await expect(
      setDoc(doc(db, 'system', 'maintenance'), { bidsWriteSuspended: true }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
    // Admin flips it on.
    await signIn(ADMIN_EMAIL);
    await setDoc(doc(db, 'system', 'maintenance'), {
      bidsWriteSuspended: true,
      setBy: 'rules-test',
      reason: 'round-13 flag test',
    });
    try {
      // The GC direct create shape that succeeds when the flag is off
      // (see 'GC can create with status pending_review' — inlined
      // here because bidPayload is scoped to that describe block):
      // the vendor's contact id + linked uid, status
      // 'pending_review'. It is denied while suspended.
      await signIn(GC_EMAIL);
      const gcBid = {
        bidRequestId: 'br-1',
        projectId: 'proj-1',
        subContactId: 'contact-1',
        subUserId: 'vendor-uid-1',
        trade: 'Electrical',
        totalAmount: 1000,
        status: 'pending_review',
      };
      await expect(
        addDoc(collection(db, 'bids'), gcBid),
      ).rejects.toMatchObject({ code: 'permission-denied' });
      // Same for a bid-request update: a GC edit to br-1 is denied
      // while suspended. (Expected to be denied, so it never lands —
      // br-1 is unchanged for any test after this one.)
      await expect(
        updateDoc(doc(db, 'projects', 'proj-1', 'bidRequests', 'br-1'), { scope: 'Wire the house (suspension test)' }),
      ).rejects.toMatchObject({ code: 'permission-denied' });
    } finally {
      await signIn(ADMIN_EMAIL);
      await setDoc(doc(db, 'system', 'maintenance'), { bidsWriteSuspended: false });
    }
    // And the same create succeeds once the flag is off.
    await signIn(GC_EMAIL);
    const ref = await addDoc(collection(db, 'bids'), {
      bidRequestId: 'br-1',
      projectId: 'proj-1',
      subContactId: 'contact-1',
      subUserId: 'vendor-uid-1',
      trade: 'Electrical',
      totalAmount: 1000,
      status: 'pending_review',
    });
    const snap = await getDoc(ref);
    // Modular SDK: exists is a METHOD — the bare property is a function,
    // never `true` (CI run 49081153205).
    expect(snap.exists()).toBe(true);
  });
});
