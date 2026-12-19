/**
 * @jest-environment node
 *
 * Two-org proof suite, wave 0 (Dec 19, 2026): organizations/orgMemberships
 * isolation in the REAL firestore.rules. Later waves add collection-by-
 * collection orgId enforcement; one failure blocks Builder 2 onboarding.
 * RUN: firebase emulators:exec --project demo-skyelineos-test --only firestore
 *   "jest client/src/__tests__/twoOrgRules.test.tsx --runInBand"
 */
import { describe, test, beforeAll, afterAll, jest, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc } from 'firebase/firestore';

jest.setTimeout(120000);
const FRESH = Math.max(Math.floor(Date.now() / 1000), 1796582400 + 3600);
let env: RulesTestEnvironment;
const as = (uid: string) => env.authenticatedContext(uid, { auth_time: FRESH, email: `${uid}@skyelineos.test`, email_verified: true }).firestore();

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-skyelineos-test',
    firestore: { rules: readFileSync(resolve(__dirname, '../../../firestore.rules'), 'utf8'), host: '127.0.0.1', port: 8080 },
  });
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'organizations/orgA'), { name: 'A', slug: 'a', status: 'active' });
    await setDoc(doc(db, 'organizations/orgB'), { name: 'B', slug: 'b', status: 'active' });
    await setDoc(doc(db, 'orgMemberships/orgA_uA'), { orgId: 'orgA', userId: 'uA', role: 'gc', status: 'active' });
    await setDoc(doc(db, 'orgMemberships/orgB_uB'), { orgId: 'orgB', userId: 'uB', role: 'gc', status: 'active' });
    await setDoc(doc(db, 'users/uA'), { role: 'sub' });
    await setDoc(doc(db, 'users/uB'), { role: 'sub' });
  });
});
afterAll(async () => { await env.cleanup(); });

describe('two-org wave 0', () => {
  test('member reads own org, denied other org', async () => {
    await assertSucceeds(getDoc(doc(as('uA'), 'organizations/orgA')));
    await assertFails(getDoc(doc(as('uA'), 'organizations/orgB')));
    await assertFails(getDoc(doc(as('uB'), 'organizations/orgA')));
  });
  test('member reads own membership, denied other', async () => {
    await assertSucceeds(getDoc(doc(as('uA'), 'orgMemberships/orgA_uA')));
    await assertFails(getDoc(doc(as('uA'), 'orgMemberships/orgB_uB')));
  });
  test('self-grant membership denied (writes GC/server only)', async () => {
    await assertFails(setDoc(doc(as('uA'), 'orgMemberships/orgB_uA'),
      { orgId: 'orgB', userId: 'uA', role: 'gc', status: 'active' }));
    expect(true).toBe(true);
  });
});
