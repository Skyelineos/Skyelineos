/**
 * Session-cutoff regression tests (SKY-003 round 5, Finding 5, item 5).
 *
 * The emergency cutoff (firestore.rules:18) lives inside isSignedIn():
 * only sessions whose token auth_time is AFTER 1796582400 may read or
 * write. Finding 5 found four self-service writes that did NOT go
 * through isSignedIn() — self-create user profile, self-update user
 * profile, manual contact claiming, automatic contact linking — so a
 * pre-cutoff session could still perform them. (Manual claiming is
 * moot: its clause was removed in round 5 item 2.)
 *
 * The Auth emulator cannot mint a backdated auth_time, so these tests
 * use @firebase/rules-unit-testing: authenticatedContext(uid, {auth_time})
 * builds a token with the exact auth_time the rules see. The boundary
 * is sharp: auth_time == 1796582400 is DENIED (the rule requires `>`),
 * auth_time == 1796582401 is ALLOWED.
 *
 * RUN: `npm run test:session-cutoff`
 * (firebase emulators:exec --project demo-skyelineos-test --only
 * firestore,auth,storage "npx jest
 * client/src/components/bidding/__tests__/sessionCutoff.test.tsx
 * --runInBand" — do NOT run plain `jest` on this file; without the
 * emulators initializeTestEnvironment cannot connect.)
 *
 * NOTE: this file must be .test.tsx, not .test.ts — the root jest
 * config's testMatch only picks up test files under __tests__ folders
 * whose names end in .test.tsx. (Do not write a glob pattern here:
 * a star-slash inside this block comment would close it early.)
 */
import { describe, test, expect, jest, beforeAll, afterAll, beforeEach } from '@jest/globals';
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} from '@firebase/rules-unit-testing';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, setDoc, updateDoc } from 'firebase/firestore';

jest.setTimeout(60000);

// The emergency cutoff in firestore.rules (isSignedIn): auth_time must
// be strictly greater than this value.
const CUTOFF = 1796582400;

const UID = 'cutoff-uid';
const EMAIL = 'cutoff@test.local';

// A users/{uid} payload that satisfies the self-create rule on every
// conjunct except the cutoff: allowed keys only, role client, empty
// permissions, email matching the token.
const validUserDoc = {
  email: EMAIL,
  name: 'Cutoff User',
  role: 'client',
  permissions: [],
  createdAt: '2026-12-09T00:00:00Z',
};

let testEnv: RulesTestEnvironment;

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: 'demo-skyelineos-test',
    firestore: { host: '127.0.0.1', port: 8080 },
  });
});

afterAll(async () => {
  await testEnv.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

function preCutoffCtx() {
  // Token issued AT the cutoff: the rule requires auth_time > CUTOFF,
  // so this session is cut off.
  return testEnv.authenticatedContext(UID, {
    email: EMAIL,
    email_verified: true,
    auth_time: CUTOFF,
  });
}

function postCutoffCtx() {
  // Token issued one second after the cutoff: a fresh session.
  return testEnv.authenticatedContext(UID, {
    email: EMAIL,
    email_verified: true,
    auth_time: CUTOFF + 1,
  });
}

describe('emergency session cutoff on self-service writes (SKY-003 round 5, Finding 5)', () => {
  test('pre-cutoff token CANNOT self-create a user profile', async () => {
    const db = preCutoffCtx().firestore();
    await assertFails(setDoc(doc(db, 'users', UID), validUserDoc));
  });

  test('post-cutoff token CAN self-create a user profile (control — the payload is valid)', async () => {
    const db = postCutoffCtx().firestore();
    await assertSucceeds(setDoc(doc(db, 'users', UID), validUserDoc));
  });

  test('pre-cutoff token CANNOT self-update a user profile', async () => {
    // Seed the user doc with rules disabled, then attempt the update
    // the self-update clause governs (notificationPrefs only).
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'users', UID), validUserDoc);
    });
    const db = preCutoffCtx().firestore();
    await assertFails(
      updateDoc(doc(db, 'users', UID), { notificationPrefs: { email: true } }),
    );
  });

  test('post-cutoff token CAN self-update a user profile (control)', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'users', UID), validUserDoc);
    });
    const db = postCutoffCtx().firestore();
    await assertSucceeds(
      updateDoc(doc(db, 'users', UID), { notificationPrefs: { email: true } }),
    );
  });

  test('pre-cutoff token CANNOT auto-link a contact', async () => {
    // Seed a contact whose email matches the token, unlinked.
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'contacts', 'contact-cutoff'), {
        email: EMAIL,
        linkedUserId: '',
      });
    });
    const db = preCutoffCtx().firestore();
    await assertFails(
      updateDoc(doc(db, 'contacts', 'contact-cutoff'), {
        linkedUserId: UID,
        linkedAt: '2026-12-09T00:00:00Z',
        linkedVia: 'verified_email',
      }),
    );
  });

  test('post-cutoff token CAN auto-link a contact (control)', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'contacts', 'contact-cutoff'), {
        email: EMAIL,
        linkedUserId: '',
      });
    });
    const db = postCutoffCtx().firestore();
    await assertSucceeds(
      updateDoc(doc(db, 'contacts', 'contact-cutoff'), {
        linkedUserId: UID,
        linkedAt: '2026-12-09T00:00:00Z',
        linkedVia: 'verified_email',
      }),
    );
  });
});
