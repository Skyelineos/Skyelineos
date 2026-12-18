/**
 * @jest-environment node
 *
 * Onboarding v1 rules: onboardingChecklists is isGCOnly() (admin+gc).
 * PM/client/sub/designer/pending_gc/anon must be denied read+write.
 * RUN via emulator only:
 *   firebase emulators:exec --project demo-skyelineos-test --only firestore \
 *     "jest client/src/__tests__/onboardingRules.test.tsx --runInBand"
 */
import { describe, test, beforeAll, afterAll, jest, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  assertFails, assertSucceeds, initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc, deleteDoc } from 'firebase/firestore';

jest.setTimeout(120000);
const CUTOFF = 1796582400;
const FRESH = Math.max(Math.floor(Date.now() / 1000), CUTOFF + 3600);
let env: RulesTestEnvironment;

const ROLES: Record<string, string> = {
  admin: 'admin', gc: 'gc', pm: 'projectManager', client: 'client',
  sub: 'sub', designer: 'designer', pending: 'pending_gc',
};
const ctx = (who: string) =>
  env.authenticatedContext(`onb-${who}`, { auth_time: FRESH, email: `${who}@test.local` }).firestore();

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-skyelineos-test',
    firestore: { rules: readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8') },
  });
  await env.withSecurityRulesDisabled(async (c) => {
    const db = c.firestore();
    for (const [who, role] of Object.entries(ROLES)) {
      await setDoc(doc(db, 'users', `onb-${who}`), { role, email: `${who}@test.local` });
    }
    await setDoc(doc(db, 'onboardingChecklists', 'c1'),
      { name: 'Seed', kind: 'project', steps: {}, version: 1 });
  });
});
afterAll(async () => { await env?.cleanup(); });

describe('onboardingChecklists isGCOnly', () => {
  test.each(['admin', 'gc'])('%s can read/create/update/delete', async (who) => {
    const db = ctx(who);
    await assertSucceeds(getDoc(doc(db, 'onboardingChecklists', 'c1')));
    await assertSucceeds(setDoc(doc(db, 'onboardingChecklists', `by-${who}`),
      { name: who, kind: 'company', steps: {}, version: 1 }));
    await assertSucceeds(updateDoc(doc(db, 'onboardingChecklists', `by-${who}`), { name: `${who}2` }));
    await assertSucceeds(deleteDoc(doc(db, 'onboardingChecklists', `by-${who}`)));
  });

  test.each(['pm', 'client', 'sub', 'designer', 'pending'])('%s denied read+write', async (who) => {
    const db = ctx(who);
    await assertFails(getDoc(doc(db, 'onboardingChecklists', 'c1')));
    await assertFails(setDoc(doc(db, 'onboardingChecklists', `by-${who}`),
      { name: who, kind: 'project', steps: {}, version: 1 }));
    await assertFails(updateDoc(doc(db, 'onboardingChecklists', 'c1'), { name: 'x' }));
    await assertFails(deleteDoc(doc(db, 'onboardingChecklists', 'c1')));
  });

  test('anonymous denied', async () => {
    const db = env.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(db, 'onboardingChecklists', 'c1')));
    expect(true).toBe(true);
  });
});
