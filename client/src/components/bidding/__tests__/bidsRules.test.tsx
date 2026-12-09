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
 *  2. A direct create WITHOUT the flag is still ALLOWED — the direct-write
 *     path itself is narrowed, not closed (SKY-003 round 2): the writer
 *     must be staff or the bid's own sub (subUserId == uid), the payload
 *     must carry bidRequestId/projectId/subContactId/totalAmount with the
 *     right types and a non-award status, and no security metadata may be
 *     smuggled. That remaining path is a SKY-006 item (the direct-Firestore
 *     fallback in SubBidSubmissionForm still uses it).
 *  3. A sub updating their own bid to set visibleToClient: true is DENIED.
 *  4. A GC direct create with visibleToClient: true is DENIED (the create
 *     guard applies to all roles).
 *  5. A client CANNOT read a bid even with visibleToClient: true — there
 *     is no client read carve-out for bids on main. The exposure the guard
 *     closes is LATENT: it becomes live only when PR #127's client Bids
 *     tab ships.
 *  6. (SKY-003 round 2) The .get('visibleToClient', false) default: a
 *     create with the flag set to false explicitly is allowed — the portal
 *     fallback's exact shape.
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
import { describe, test, expect, jest, beforeAll } from '@jest/globals';
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth';
import { addDoc, collection, doc, getDoc, updateDoc } from 'firebase/firestore';
import {
  assertEmulatorSafe,
  emulatorSignUp,
  emulatorCreateDoc,
} from '@/testUtils/emulatorHttp';

jest.setTimeout(60000);

const EMULATOR_PROJECT = 'demo-skyelineos-test';
const SUB_EMAIL = 'sub-rules-test@skyelineos.test';
const GC_EMAIL = 'gc-rules-test@skyelineos.test';
const PM_EMAIL = 'pm-rules-test@skyelineos.test';
const CLIENT_EMAIL = 'client-rules-test@skyelineos.test';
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

describe('SKY-003 bid rules: direct Firestore writes vs the real rules', () => {
  let subUid = '';
  let clientUid = '';

  // The portal fallback's exact payload shape (SubBidSubmissionForm): the
  // writer is the bid's own sub, so subUserId == the caller's uid.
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

  beforeAll(async () => {
    // Fail fast: never run this suite against a real project or host.
    assertEmulatorSafe(EMULATOR_PROJECT);
    subUid = await seedUser(SUB_EMAIL, 'sub');
    await seedUser(GC_EMAIL, 'gc');
    await seedUser(PM_EMAIL, 'projectManager');
    clientUid = await seedUser(CLIENT_EMAIL, 'client');
  });

  test('sub direct create with visibleToClient: true is denied', async () => {
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(addDoc(collection(db, 'bids'), bidPayload({ visibleToClient: true }))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('sub direct create without the flag is still allowed (direct path stays open)', async () => {
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    const ref = await addDoc(collection(db, 'bids'), bidPayload());
    expect(ref.id).toBeTruthy();
  });

  test('sub direct create with visibleToClient: false explicitly is allowed (portal fallback shape)', async () => {
    // SKY-003 round 2: the .get('visibleToClient', false) default must not
    // break the exact payload the portal fallback writes (it sets the flag
    // to false explicitly). This and the no-flag test above are the two
    // shapes that must keep working.
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    const ref = await addDoc(collection(db, 'bids'), bidPayload({ visibleToClient: false }));
    expect(ref.id).toBeTruthy();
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
    // The manual modal's shape: staff writer, vendor's subUserId (not the
    // writer's uid), status 'pending_review' until the attachment upload
    // finalizes it to 'received'.
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    const ref = await addDoc(
      collection(db, 'bids'),
      bidPayload({ status: 'pending_review', subUserId: 'vendor-uid-1' }),
    );
    expect(ref.id).toBeTruthy();
  });

  test('GC cannot create with status awarded (SKY-003 round 2)', async () => {
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await expect(addDoc(collection(db, 'bids'), bidPayload({ status: 'awarded' }))).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('sub cannot flip their own bid client-visible with an update', async () => {
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    const ref = await addDoc(collection(db, 'bids'), bidPayload());
    await expect(updateDoc(doc(db, 'bids', ref.id), { visibleToClient: true })).rejects.toMatchObject({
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
    await emulatorCreateDoc(FIRESTORE_REST, 'bids', 'received-bid-2', {
      status: { stringValue: 'received' },
      subContactId: { stringValue: subUid },
      trade: { stringValue: 'Electrical' },
      totalAmount: { integerValue: '1000' },
    });
    await signIn(PM_EMAIL);
    const { db } = getTestFirebase();
    await expect(updateDoc(doc(db, 'bids', 'received-bid-2'), { visibleToClient: true })).rejects.toMatchObject({
      code: 'permission-denied',
    });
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
});
