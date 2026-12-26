/**
 * @jest-environment node
 *
 * Dashboard permission regression (Dec 20, 2026 E2E PAGEERR):
 * 1. settings/{key} get on a MISSING doc must return not-exists for
 *    GC/admin (orgReadOk(resource.data) errored on null resource and
 *    denied every dashboard settings read before any doc existed).
 * 2. collectionGroup('bidRequests'|'selections'|'draws') reads for
 *    GC/admin (Action Center / AR-AP cards) — previously denied
 *    wholesale for lack of a recursive-wildcard match. PM/sub/client
 *    stay denied on the collectionGroup shape.
 * RUN: firebase emulators:exec --project demo-skyelineos-test
 *   --only firestore "jest client/src/__tests__/dashboardRules.test.tsx --runInBand"
 */
import { describe, test, beforeAll, afterAll, jest, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collectionGroup, doc, getDoc, getDocs, query, setDoc, where } from 'firebase/firestore';

jest.setTimeout(120000);
const FRESH = Math.max(Math.floor(Date.now() / 1000), 1796582400 + 3600);
let env: RulesTestEnvironment;
const ctx = (uid: string) => env.authenticatedContext(uid, { auth_time: FRESH, email: `${uid}@skyelineos.test`, email_verified: true });
const as = (uid: string) => ctx(uid).firestore();

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-skyelineos-test',
    firestore: { rules: readFileSync(resolve(__dirname, '../../../firestore.rules'), 'utf8'), host: '127.0.0.1', port: 8080 },
  });
  await env.withSecurityRulesDisabled(async (c) => {
    const db = c.firestore();
    await setDoc(doc(db, 'users/uAdmin'), { role: 'admin', active: true });
    await setDoc(doc(db, 'users/uGc'), { role: 'gc', active: true });
    await setDoc(doc(db, 'users/uPm'), { role: 'projectManager', active: true });
    await setDoc(doc(db, 'users/uSub'), { role: 'sub', active: true });
    await setDoc(doc(db, 'projects/p1'), { name: 'P1', assignedUserIds: ['uPm'] });
    await setDoc(doc(db, 'projects/p1/bidRequests/br1'), { status: 'open', projectId: 'p1' });
    await setDoc(doc(db, 'projects/p1/selections/s1'), { lifecycle: 'Client-Reviewing', projectId: 'p1' });
    await setDoc(doc(db, 'projects/p1/draws/d1'), { status: 'pending', projectId: 'p1', amount: 100 });
    // NOTE: no settings/* docs seeded — missing-doc get is the case.
  });
});
afterAll(async () => { await env.cleanup(); });

describe('dashboard settings missing-doc get', () => {
  test('admin/gc get missing settings doc returns not-exists, not denied', async () => {
    const snap = await assertSucceeds(getDoc(doc(as('uAdmin'), 'settings/google')));
    expect(snap.exists()).toBe(false);
    await assertSucceeds(getDoc(doc(as('uAdmin'), 'settings/financialPosition')));
    await assertSucceeds(getDoc(doc(as('uGc'), 'settings/overhead')));
  });
  test('sub cannot probe non-allowlisted settings doc', async () => {
    await assertFails(getDoc(doc(as('uSub'), 'settings/google')));
    await assertFails(getDoc(doc(as('uSub'), 'settings/financialPosition')));
  });
});

describe('dashboard collectionGroup reads', () => {
  test('admin/gc collectionGroup bidRequests/selections/draws succeed', async () => {
    for (const uid of ['uAdmin', 'uGc']) {
      const db = as(uid);
      await assertSucceeds(getDocs(query(collectionGroup(db, 'bidRequests'), where('status', '==', 'open'))));
      await assertSucceeds(getDocs(query(collectionGroup(db, 'selections'), where('lifecycle', '==', 'Client-Reviewing'))));
      await assertSucceeds(getDocs(query(collectionGroup(db, 'draws'), where('status', 'in', ['pending', 'requested']))));
    }
  });
  test('pm/sub collectionGroup reads stay denied', async () => {
    for (const uid of ['uPm', 'uSub']) {
      const db = as(uid);
      await assertFails(getDocs(query(collectionGroup(db, 'bidRequests'), where('status', '==', 'open'))));
      await assertFails(getDocs(query(collectionGroup(db, 'selections'), where('lifecycle', '==', 'Client-Reviewing'))));
      await assertFails(getDocs(query(collectionGroup(db, 'draws'), where('status', 'in', ['pending', 'requested']))));
    }
  });
});
