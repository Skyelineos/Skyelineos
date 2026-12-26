/**
 * SignoffQueueCard listener-lifecycle regression test (SKY-004 root cause,
 * SKY-003).
 *
 * Mounts the REAL SignoffQueueCard with the REAL useAuth/useRoleAccess hooks
 * against the Firestore + Auth emulators, seeds 120 awaiting-signoff tasks
 * (plus 5 with another status), and asserts what this test actually proves:
 *
 *   1. DELIVERY BOUND — the total documents delivered to the card's listener
 *      stays <= 100 (the limit(100) bound on the query). The card renders
 *      8 rows + a "+ 92 more" count, which independently proves 100 docs
 *      arrived. Without limit(100) it would deliver all 120.
 *   2. NO RESUBSCRIBE LOOP — the card's onSnapshot listener is attached
 *      EXACTLY ONCE over a 5-second settle window. The Dec 4–7 loop
 *      re-attached ~once/sec, re-reading the full result set each time.
 *      One attach + a bounded delivery is the loop-free signature.
 *   3. FILTER — every document delivered to the listener has
 *      status === 'awaiting_signoff' (the query's where clause held), and
 *      tasks with another status are never rendered. The 5 'todo' docs are
 *      seeded to be delivered FIRST if the where is removed (seeded first,
 *      ids sort first, oldest timestamps so they also render in the top 8)
 *      — otherwise the filter-mutation check (remove the where, watch the
 *      test fail) would not be deterministic, because the card's query has
 *      no server-side orderBy and the delivered 100 would be arbitrary.
 *
 * What this test does NOT prove (do not claim otherwise): it counts
 * documents delivered to the listener, NOT billable Firestore reads. A
 * single-doc update on a 100-doc snapshot re-delivers 100 docs and counts
 * as 100 here while billing differently; rule lookups and reconnects are
 * uncounted. It is a listener-lifecycle / query-bound test, not a billing
 * meter. Whether it would have caught the specific Dec 2026 incident
 * (~142M reads, production data volume and sessions) is plausible but not
 * demonstrated — the incident's exact conditions are not replicated here.
 *
 * RUN: `npm run test:listener-lifecycle`
 * (firebase emulators:exec --project demo-skyelineos-test --only
 * firestore,auth — do NOT run plain `jest` on this file; without the
 * emulators the seed/sign-in calls fail.)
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
 * on the rules being writable by the test user. REST calls go through
 * `node:http` (see testUtils/emulatorHttp): fetch() is undefined under
 * jsdom (proven Dec 8, 2026 — SKY-003 fixes round).
 */
import { describe, test, expect, jest, beforeAll, afterAll } from '@jest/globals';
import React from 'react';
import http from 'node:http';
import { render, screen, type RenderResult } from '@testing-library/react';
import { deleteApp, type FirebaseApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword, signOut, type Auth } from 'firebase/auth';
import { terminate, type Firestore } from 'firebase/firestore';
import { SignoffQueueCard } from '@/components/dashboard/SignoffQueueCard';
import { AdminViewProvider } from '@/contexts/AdminViewContext';
import {
  assertEmulatorSafe,
  emulatorSignUp,
  emulatorCreateDoc,
} from '@/testUtils/emulatorHttp';

jest.setTimeout(60000);

// Stated bound: the card's query is limit(100); the test seeds MORE than
// that (120) so a missing limit fails the delivery bound.
const SEEDED_AWAITING = 120;
const DELIVERY_BOUND = 100;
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
// deliveredStatuses records every delivered doc's status so the test can
// prove the query's where filter held (not just that the card rendered
// 8 rows — the card only shows 8 rows of a 100-doc delivery, so a missing
// filter would still render 8 awaiting rows and pass a render-only check).
jest.mock('firebase/firestore', () => {
  // SKY-003 round 3 (Claude D2): jest.requireActual defaults to unknown,
  // so spreading it is TS2698 and the root tsc step fails. The mock only
  // re-exports the real SDK plus a wrapped onSnapshot — `any` is exact
  // enough here, and ts-jest with isolatedModules never typechecks this
  // file, which is why the /tmp proofs never caught it.
  const actual: any = jest.requireActual('firebase/firestore');
  const spy = ((globalThis as any).__skyelineosListenerSpy = {
    attachCount: 0,
    deliveredDocs: 0,
    deliveredStatuses: [] as string[],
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
        for (const d of snap.docs) spy.deliveredStatuses.push(d.data()?.status);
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
    deliveredStatuses: string[];
    snapshotCount: number;
  };
}

// --- Emulator seeding (REST + Bearer owner; node:http, not fetch) ---

const FIRESTORE_REST = `http://127.0.0.1:8080/v1/projects/${EMULATOR_PROJECT}/databases/(default)/documents`;
const AUTH_REST = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1';

describe('SKY-004 listener-lifecycle regression: SignoffQueueCard vs emulator', () => {
  // Kept so afterAll can unmount explicitly (see the teardown comment).
  let rendered: RenderResult | null = null;

  beforeAll(async () => {
    // Fail fast: never run this suite against a real project or host.
    assertEmulatorSafe(EMULATOR_PROJECT);

    // 1. Create the GC user in the Auth emulator, then its profile doc
    //    (role 'gc') — the tasks read rule requires isGC().
    const uid = await emulatorSignUp(AUTH_REST, GC_EMAIL, GC_PASSWORD);
    await emulatorCreateDoc(FIRESTORE_REST, 'users', uid, {
      email: { stringValue: GC_EMAIL },
      name: { stringValue: 'Budget Test GC' },
      role: { stringValue: 'gc' },
    });

    // 2. Seed 5 "todo" tasks FIRST, then 120 awaiting-signoff tasks.
    //
    // SKY-003 round 2 (ChatGPT review): the filter-mutation check — remove
    // where(status == 'awaiting_signoff') and the test must fail — was not
    // deterministic. The card's query has NO server-side orderBy (it sorts
    // oldest-first client-side), so without the where the delivered 100 are
    // whichever 100 the emulator returns first, and the 5 todo docs might
    // not be among them. (ChatGPT's orderBy-existence argument does not
    // apply to this query; the hole is real, the mechanism was wrong.)
    // Three things make delivery of a todo doc deterministic when the
    // where is removed:
    //  (a) the todo docs are seeded in their own awaited batch BEFORE the
    //      awaiting docs, so they are first in insertion order;
    //  (b) their ids ('00-todo-*') sort before 'awaiting-*', so they are
    //      first under document-id order too;
    //  (c) they carry submittedForSignoffAt OLDER than every awaiting doc
    //      (Dec 1 vs Dec 8), so the card's oldest-first client sort puts a
    //      delivered todo doc in the top 8 rendered rows.
    // With the where intact none of this matters — the where excludes them.
    const todoWrites: Promise<void>[] = [];
    for (let i = 0; i < 5; i++) {
      todoWrites.push(
        emulatorCreateDoc(FIRESTORE_REST, 'tasks', `00-todo-${i}`, {
          title: { stringValue: `Todo task ${i}` },
          status: { stringValue: 'todo' },
          projectId: { stringValue: 'proj-budget-test' },
          projectName: { stringValue: 'Budget Test Project' },
          // Older than every awaiting doc (Dec 8 00:00–09:00): a delivered
          // todo doc sorts first client-side and renders in the top 8.
          submittedForSignoffAt: { timestampValue: `2026-12-01T00:0${i}:00Z` },
        }),
      );
    }
    await Promise.all(todoWrites);

    const stamp = (i: number) => ({
      timestampValue: `2026-12-08T0${i % 10}:00:00Z`,
    });
    const writes: Promise<void>[] = [];
    for (let i = 0; i < SEEDED_AWAITING; i++) {
      writes.push(
        emulatorCreateDoc(FIRESTORE_REST, 'tasks', `awaiting-${String(i).padStart(3, '0')}`, {
          title: { stringValue: `Awaiting task ${i}` },
          status: { stringValue: 'awaiting_signoff' },
          projectId: { stringValue: 'proj-budget-test' },
          projectName: { stringValue: 'Budget Test Project' },
          assignedToName: { stringValue: 'Test Sub' },
          submittedForSignoffAt: stamp(i),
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

  // TEARDOWN — CI run 49079433048 (draft PR #129): this suite passed, then
  // Jest printed "Jest did not exit one second after the test run has
  // completed" and hung ~14 min until the step timed out. Nothing in the
  // suite released the Firebase SDK's live Node handles:
  //  - the Firestore client's gRPC (@grpc/grpc-js, HTTP/2) channel to the
  //    emulator at 127.0.0.1:8080, plus the watch stream the card's
  //    onSnapshot opened. Unsubscribing only removes the query target; the
  //    channel lives until the Firestore instance is terminated;
  //  - Auth's proactive token-refresh timer. Firestore subscribes to Auth
  //    token changes, so after the real sign-in Auth schedules a refresh
  //    setTimeout for ~5 min before the 1-hour ID-token expiry (~55 min out).
  //    That timer alone outlives a 15-minute CI step.
  // Each step runs even if an earlier one throws. Errors are collected and
  // rethrown at the end, so a broken teardown fails loudly instead of
  // hanging. No assertion depends on any of this.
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

    // 1. Unmount the card so its useEffect cleanup calls unsub() on the
    //    onSnapshot listener. Don't rely on RTL's auto-cleanup ordering
    //    relative to the terminate() below.
    await step(() => {
      rendered?.unmount();
      rendered = null;
    });
    if (fb) {
      // 2. Terminate Firestore. This closes the watch stream and the gRPC
      //    channel to the emulator.
      await step(() => terminate(fb.db));
      // 3. Sign out. This clears the current user and stops Auth's
      //    proactive-refresh timer.
      await step(() => signOut(fb.auth));
      // 4. Delete the app. This tears down every registered component
      //    (Auth's internal listeners/timers, any remaining Firestore
      //    state).
      await step(() => deleteApp(fb.app));
    }
    // 5. Defensive: drop pooled keep-alive sockets from the emulator REST
    //    seeding (testUtils/emulatorHttp uses node:http's global agent,
    //    which is keep-alive by default on Node 19+). Idle pooled sockets
    //    are normally unref'd, so this is belt-and-braces, not the fix.
    await step(() => http.globalAgent.destroy());

    if (errors.length > 0) {
      throw new Error(
        `listener-lifecycle teardown failed (${errors.length}): ` +
          errors.map((e) => (e instanceof Error ? e.message : String(e))).join(' | '),
      );
    }
  });

  test('delivers at most 100 docs with exactly one listener attach, all awaiting_signoff', async () => {
    const spy = getSpy();
    spy.attachCount = 0;
    spy.deliveredDocs = 0;
    spy.deliveredStatuses = [];
    spy.snapshotCount = 0;

    rendered = render(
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

    // Load-bearing assertions: what this test actually proves.
    expect(spy.attachCount).toBe(1);
    expect(spy.deliveredDocs).toBeLessThanOrEqual(DELIVERY_BOUND);
    expect(spy.snapshotCount).toBeGreaterThanOrEqual(1);

    // The where filter held: every delivered doc is awaiting_signoff.
    // (Render-only checks cannot prove this — the card shows just 8 rows.)
    expect(spy.deliveredStatuses.length).toBeGreaterThan(0);
    expect(spy.deliveredStatuses.every((s) => s === 'awaiting_signoff')).toBe(true);

    // The where filter held at render level too: non-matching tasks never rendered.
    expect(screen.queryByText('Todo task 0')).toBeNull();
  });
});
