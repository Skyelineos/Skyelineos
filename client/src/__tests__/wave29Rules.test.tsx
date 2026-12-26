/**
 * @jest-environment node
 *
 * Wave29 emulator proof: Import Center's three new collections
 * (materialTakeoffs / equipmentLog / warrantyClaims) are GC/admin-only
 * with orgId create/immutable guards, and an imported scope template
 * (category document, status draft) is not client/designer readable.
 * RUN via npm run test:wave29-rules.
 */
import { describe, test, beforeAll, afterAll, jest, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc, deleteDoc } from 'firebase/firestore';

jest.setTimeout(120000);
const FRESH = Math.max(Math.floor(Date.now() / 1000), 1796582400 + 3600);
let env: RulesTestEnvironment;
const as = (uid: string) => env.authenticatedContext(uid, { auth_time: FRESH, email: `${uid}@skyelineos.test`, email_verified: true }).firestore();

const COLLECTIONS = ['materialTakeoffs', 'equipmentLog', 'warrantyClaims'] as const;
const sample = (collection: string, extra: any = {}) => ({
  projectName: 'Miller Ranch Home',
  ...(collection === 'materialTakeoffs' ? { item: '2x6 studs', qty: 420, unit: 'ea', unitCost: 8.75, amount: 3675 } : {}),
  ...(collection === 'equipmentLog' ? { name: 'CAT 259D', status: 'on-site' } : {}),
  ...(collection === 'warrantyClaims' ? { issue: 'Drywall crack', status: 'open', cost: null } : {}),
  source: 'import-center',
  ...extra,
});

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-skyelineos-test',
    firestore: { rules: readFileSync(resolve(__dirname, '../../../firestore.rules'), 'utf8'), host: '127.0.0.1', port: 8080 },
  });
  await env.withSecurityRulesDisabled(async (c) => {
    const db = c.firestore();
    await setDoc(doc(db, 'users/gc1'), { role: 'gc' });
    await setDoc(doc(db, 'users/admin1'), { role: 'admin' });
    await setDoc(doc(db, 'users/pm1'), { role: 'projectManager' });
    await setDoc(doc(db, 'users/designer1'), { role: 'designer' });
    await setDoc(doc(db, 'users/client1'), { role: 'client', linkedContactId: 'c1' });
    await setDoc(doc(db, 'users/sub1'), { role: 'sub' });
    for (const collection of COLLECTIONS) {
      await setDoc(doc(db, `${collection}/seeded`), sample(collection));
      await setDoc(doc(db, `${collection}/stamped`), sample(collection, { orgId: 'orgA' }));
      await setDoc(doc(db, `${collection}/toDelete`), sample(collection));
    }
  });
});
afterAll(async () => { await env.cleanup(); });

describe.each(COLLECTIONS)('wave29 %s rules', (collection) => {
  test('gc/admin create (no orgId — legacy dual-read shape) and read', async () => {
    await assertSucceeds(setDoc(doc(as('gc1'), `${collection}/gcNew`), sample(collection)));
    await assertSucceeds(setDoc(doc(as('admin1'), `${collection}/adminNew`), sample(collection)));
    const snap = await assertSucceeds(getDoc(doc(as('gc1'), `${collection}/seeded`)));
    expect(snap.exists()).toBe(true);
    await assertSucceeds(getDoc(doc(as('admin1'), `${collection}/seeded`)));
  });

  test('client/sub/PM/designer cannot read or create', async () => {
    for (const uid of ['client1', 'sub1', 'pm1', 'designer1']) {
      await assertFails(getDoc(doc(as(uid), `${collection}/seeded`)));
      await assertFails(setDoc(doc(as(uid), `${collection}/forged-${uid}`), sample(collection)));
      await assertFails(updateDoc(doc(as(uid), `${collection}/seeded`), { notes: 'hacked' }));
      await assertFails(deleteDoc(doc(as(uid), `${collection}/seeded`)));
    }
  });

  test('gc update/delete ok; forged orgId create denied; orgId immutable', async () => {
    await assertSucceeds(updateDoc(doc(as('gc1'), `${collection}/seeded`), { notes: 'reviewed' }));
    // Forged stamp: gc1 has no orgMemberships doc for orgA.
    await assertFails(setDoc(doc(as('gc1'), `${collection}/forgedOrg`), sample(collection, { orgId: 'orgA' })));
    // Stamped doc: ordinary update fine, moving/removing orgId denied.
    await assertSucceeds(updateDoc(doc(as('gc1'), `${collection}/stamped`), { notes: 'still orgA' }));
    await assertFails(updateDoc(doc(as('gc1'), `${collection}/stamped`), { orgId: 'orgB' }));
    await assertSucceeds(deleteDoc(doc(as('gc1'), `${collection}/toDelete`)));
  });
});

describe('wave29 imported scope template stays draft/GC-only', () => {
  test('gc creates draft document template; client/designer cannot read it', async () => {
    await assertSucceeds(setDoc(doc(as('gc1'), 'templates/scopeImport1'), {
      name: 'Framing — Standard Scope', category: 'document', trade: 'Framing',
      description: 'Framing', content: 'Frame all walls per plan.', notes: '',
      status: 'draft', isDraft: true, isDefault: false, source: 'import-center',
    }));
    await assertSucceeds(getDoc(doc(as('gc1'), 'templates/scopeImport1')));
    await assertFails(getDoc(doc(as('client1'), 'templates/scopeImport1')));
    await assertFails(getDoc(doc(as('designer1'), 'templates/scopeImport1')));
    await assertFails(getDoc(doc(as('sub1'), 'templates/scopeImport1')));
  });
});
