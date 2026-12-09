/**
 * SignoffQueueCard read-budget regression test (SKY-004 root cause, SKY-003).
 *
 * Mounts the REAL SignoffQueueCard with the REAL useAuth/useRoleAccess hooks
 * against the Firestore + Auth emulators, seeds 120 awaiting-signoff tasks
 * (plus 5 with another status), and asserts:
 *
 *   1. READ BUDGET — the total documents delivered to the card's listener
 *      stays <= 100 (the limit(100) bound on the query). The card renders
 *      8 rows + a "+ 92 more" count, which independently proves 100 docs
 *      arrived. Without limit(100) it would deliver all 120.
 *   2. NO RESUBSCRIBE LOOP — the card's onSnapshot listener is attached
 *      EXACTLY ONCE over a 5-second settle window. The Dec 4–7 loop
 *      re-attached ~once/sec, re-reading the full result set each time
 *      (~70k reads/min). One attach + a bounded delivery is the loop-free
 *      signature; a regression re-attaches and blows the budget within
 *      seconds.
 *   3. FILTER — tasks with another status are never delivered/rendered.
 *
 * RUN: `npm run test:listener-budget`
 * (firebase emulators:exec --only firestore,auth — do NOT run plain `jest`
 * on this file; without the emulators the seed/sign-in calls fail.)
 *
 * What is mocked, and why it does not weaken the test:
 * - `@/auth/AuthContext` is stubbed with a stable fake GC user (same
 *   fixture as the identity test). The bug lived in the hooks' derivation,
 *   and both hooks under test are the real ones.
 * - `@/lib/firebase` is replaced with a test Firebase app pointed at the
 *   emulators (project `demo-skyelineos-test`). Everything else — the card,
 *   the hooks, the real `onSnapshot`/`query` from firebase/firestore, the
 *   real `firestore.rules` loaded by the emulator — is real. In particular
 *   the test signs in a REAL GC user through the Auth emulator, so the
 *   rules path (isGC() + the Dec 6 emergency cutoff) is exercised for real.
 * - `firebase/firestore` is wrapped only to COUNT onSnapshot attaches and
 *   documents delivered; every call delegates to the real SDK.
 *
 * Seeding uses the emulator REST APIs with `Authorization: Bearer owner`
 * (the documented emulator bypass for test seeding) so it does not depend
 * on the rules being writable by the test user.
 */
import { describe, test, expect, jest, beforeAll } from '@jest/globals';
import React from 'react';
import { render, screen } from '@testing-library/react';
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth';
import { SignoffQueueCard } from '@/components/dashboard/SignoffQueueCard';
import { AdminViewProvider } from '@/contexts/AdminViewContext';

jest.setTimeout(60000);

// Stated budget: the card's query is limit(100); the test seeds MORE than
// that (120) so a missing limit fails the budget.
const SEEDED_AWAITING = 120;
const READ_BUDGET = 100;
const SETTLE_MS = 5000;
const EMULATOR_PROJECT = 'demo-skyelineos-test';
const GC_EMAIL = 'gc-budget-test@skyelineos.test';
const GC_PASSWORD = 'budget-test-password-1';

// --- Module mocks (hoisted; factories must use require(), not imports) ---

const mockAuthValue = {
  user: {
    id: 0,
    email: GC_EMAIL,
    role: 'gc',
    name: 'Budget Test GC',
    permissions: ['all'],
    firebaseUid: 'gc-budget-uid',
  },
  firebaseUser: null,
  loading: false,
  authLoading: false,
  logout: jest.fn(async () => {}),
  logoutAllDevices: jest.fn(async () => ({ revokedTokens: 0, revokedSessions: 0 })),
  refreshUserData: jest.fn(async () => {}),
  getIdToken: jest.fn(async () => null),
  getUserSessions: jest.fn(async () => []),
  revokeSession: jest.fn(async () => false),
  hasPermission: jest.fn(() => true),
  hasRole: jest.fn(() => true),
  isAuthenticated: true,
  refreshTokens: jest.fn(async () => false),
};
jest.mock('@/auth/AuthContext', () => ({ useAuth: () => mockAuthValue }));

jest.mock('@/lib/firebase', () => {
  const { initializeApp } = require('firebase/app');
  const { getAuth, connectAuthEmulator } = require('firebase/auth');
  const { getFirestore, connectFirestoreEmulator } = require('firebase/firestore');
  // NOTE: the project id is inlined as a literal ON PURPOSE. jest.mock
  // factories are hoisted above the module body, so referencing the
  // module-level EMULATOR_PROJECT const here throws
  // "ReferenceError: Cannot access 'EMULATOR_PROJECT' before initialization"
  // (proven Dec 8, 2026 — SKY-003 fixes round). Keep this literal identical
  // to EMULATOR_PROJECT below.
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

// Count listener attaches + docs delivered, delegating to the real SDK.
jest.mock('firebase/firestore', () => {
  const actual = jest.requireActual('firebase/firestore');
  const spy = ((globalThis as any).__skyelineosListenerSpy = {
    attachCount: 0,
    deliveredDocs: 0,
    snapshotCount: 0,
  });
  return {
    ...actual,
    onSnapshot: (...args: any[]) => {
      spy.attachCount += 1;
      const target = args[0];
      const onNext = args[1];
      const onError = args[2];
      const wrappedNext = (snap: any) => {
        spy.deliveredDocs += snap.size;
        spy.snapshotCount += 1;
        if (typeof onNext === 'function') onNext(snap);
        else if (onNext && typeof onNext.next === 'function') onNext.next(snap);
      };
      const wrappedError = (err: any) => {
        if (typeof onError === 'function') onError(err);
        else if (onNext && typeof onNext.error === 'function') onNext.error(err);
      };
      return (actual as any).onSnapshot(target, wrappedNext, wrappedError);
    },
  };
});

function getSpy() {
  return (globalThis as any).__skyelineosListenerSpy as {
    attachCount: number;
    deliveredDocs: number;
    snapshotCount: number;
  };
}

// --- Emulator seeding helpers (REST + Bearer owner) ---

const FIRESTORE_REST = `http://127.0.0.1:8080/v1/projects/${EMULATOR_PROJECT}/databases/(default)/documents`;
const AUTH_REST = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1';

async function createDoc(collectionPath: string, docId: string, fields: Record<string, unknown>) {
  const res = await fetch(`${FIRESTORE_REST}/${collectionPath}?documentId=${docId}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) {
    throw new Error(`seed ${collectionPath}/${docId} failed: ${res.status} ${await res.text()}`);
  }
}

async function signUpTestUser(email: string, password: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`${AUTH_REST}/accounts:signUp?key=fake-api-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    });
  } catch (e) {
    throw new Error(
      'Emulators not reachable at 127.0.0.1:8080/9099 — run this test via `npm run test:listener-budget` ' +
        `(firebase emulators:exec --only firestore,auth). Original error: ${(e as Error).message}`,
    );
  }
  if (!res.ok) {
    throw new Error(`Auth emulator signUp failed: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { localId: string };
  return data.localId;
}

describe('SKY-004 read-budget regression: SignoffQueueCard vs emulator', () => {
  beforeAll(async () => {
    // 1. Create the GC user in the Auth emulator, then its profile doc
    //    (role 'gc') — the tasks read rule requires isGC().
    const uid = await signUpTestUser(GC_EMAIL, GC_PASSWORD);
    await createDoc('users', uid, {
      email: { stringValue: GC_EMAIL },
      name: { stringValue: 'Budget Test GC' },
      role: { stringValue: 'gc' },
    });

    // 2. Seed 120 awaiting-signoff tasks + 5 with another status.
    const stamp = (i: number) => ({
      timestampValue: `2026-12-08T0${i % 10}:00:00Z`,
    });
    const writes: Promise<void>[] = [];
    for (let i = 0; i < SEEDED_AWAITING; i++) {
      writes.push(
        createDoc('tasks', `awaiting-${String(i).padStart(3, '0')}`, {
          title: { stringValue: `Awaiting task ${i}` },
          status: { stringValue: 'awaiting_signoff' },
          projectId: { stringValue: 'proj-budget-test' },
          projectName: { stringValue: 'Budget Test Project' },
          assignedToName: { stringValue: 'Test Sub' },
          submittedForSignoffAt: stamp(i),
        }),
      );
    }
    for (let i = 0; i < 5; i++) {
      writes.push(
        createDoc('tasks', `todo-${i}`, {
          title: { stringValue: `Todo task ${i}` },
          status: { stringValue: 'todo' },
          projectId: { stringValue: 'proj-budget-test' },
          projectName: { stringValue: 'Budget Test Project' },
        }),
      );
    }
    await Promise.all(writes);

    // 3. Sign in for real, so Firestore requests carry an ID token that
    //    satisfies the rules (isGC() + the Dec 6 emergency cutoff, which
    //    requires auth_time > 1796582400 — a fresh emulator sign-in does).
    const { auth } = (globalThis as any).__skyelineosTestFirebase as {
      auth: ReturnType<typeof getAuth>;
    };
    await signInWithEmailAndPassword(auth, GC_EMAIL, GC_PASSWORD);
  });

  test('delivers at most 100 docs with exactly one listener attach', async () => {
    const spy = getSpy();
    spy.attachCount = 0;
    spy.deliveredDocs = 0;
    spy.snapshotCount = 0;

    render(
      <AdminViewProvider>
        <SignoffQueueCard />
      </AdminViewProvider>,
    );

    // The card renders 8 rows + "+ 92 more" once 100 docs arrive. (The
    // exact text is "+ 92 more — open the Tasks board to see all.")
    await screen.findByText(/\+ 92 more/, {}, { timeout: 15000 });

    // Settle: if the resubscribe loop were back, each re-attach would
    // deliver another 100 docs within seconds.
    await new Promise((r) => setTimeout(r, SETTLE_MS));

    // Load-bearing assertions.
    expect(spy.attachCount).toBe(1);
    expect(spy.deliveredDocs).toBeLessThanOrEqual(READ_BUDGET);
    expect(spy.snapshotCount).toBeGreaterThanOrEqual(1);

    // The where filter held: non-matching tasks never rendered.
    expect(screen.queryByText('Todo task 0')).toBeNull();
  });
});
