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
 *     path itself is not closed, only the client-visibility smuggle. That
 *     remaining path is a SKY-006 item (the direct-Firestore fallback in
 *     SubBidSubmissionForm still uses it).
 *  3. A sub updating their own bid to set visibleToClient: true is DENIED.
 *  4. A GC direct create with visibleToClient: true is DENIED (the create
 *     guard applies to all roles).
 *  5. A client CANNOT read a bid even with visibleToClient: true — there
 *     is no client read carve-out for bids on main. The exposure the guard
 *     closes is LATENT: it becomes live only when PR #127's client Bids
 *     tab ships.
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

  beforeAll(async () => {
    // Fail fast: never run this suite against a real project or host.
    assertEmulatorSafe(EMULATOR_PROJECT);
    subUid = await seedUser(SUB_EMAIL, 'sub');
    await seedUser(GC_EMAIL, 'gc');
    clientUid = await seedUser(CLIENT_EMAIL, 'client');
  });

  test('sub direct create with visibleToClient: true is denied', async () => {
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(collection(db, 'bids'), {
        status: 'received',
        subContactId: subUid,
        trade: 'Electrical',
        totalAmount: 1000,
        visibleToClient: true,
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
  });

  test('sub direct create without the flag is still allowed (direct path stays open)', async () => {
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    const ref = await addDoc(collection(db, 'bids'), {
      status: 'received',
      subContactId: subUid,
      trade: 'Electrical',
      totalAmount: 1000,
    });
    expect(ref.id).toBeTruthy();
  });

  test('sub direct create with visibleToClient: false explicitly is allowed (portal fallback shape)', async () => {
    // SKY-003 round 2: the .get('visibleToClient', false) default must not
    // break the exact payload the portal fallback writes (it sets the flag
    // to false explicitly). This and the no-flag test above are the two
    // shapes that must keep working.
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    const ref = await addDoc(collection(db, 'bids'), {
      status: 'received',
      subContactId: subUid,
      trade: 'Electrical',
      totalAmount: 1000,
      visibleToClient: false,
    });
    expect(ref.id).toBeTruthy();
  });

  test('sub cannot flip their own bid client-visible with an update', async () => {
    await signIn(SUB_EMAIL);
    const { db } = getTestFirebase();
    const ref = await addDoc(collection(db, 'bids'), {
      status: 'received',
      subContactId: subUid,
      trade: 'Electrical',
      totalAmount: 1000,
    });
    await expect(updateDoc(doc(db, 'bids', ref.id), { visibleToClient: true })).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  test('GC direct create with visibleToClient: true is denied', async () => {
    await signIn(GC_EMAIL);
    const { db } = getTestFirebase();
    await expect(
      addDoc(collection(db, 'bids'), {
        status: 'received',
        subContactId: subUid,
        trade: 'Electrical',
        totalAmount: 1000,
        visibleToClient: true,
      }),
    ).rejects.toMatchObject({ code: 'permission-denied' });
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
