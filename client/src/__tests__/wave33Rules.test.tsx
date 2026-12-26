/**
 * @jest-environment node
 *
 * Wave33 emulator proof: settings allowlist, catalogs/contentDrafts/
 * template-delete narrowings, timesheet owner restrictions.
 * RUN via npm run test:wave33-rules.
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

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-skyelineos-test',
    firestore: { rules: readFileSync(resolve(__dirname, '../../../firestore.rules'), 'utf8'), host: '127.0.0.1', port: 8080 },
  });
  await env.withSecurityRulesDisabled(async (c) => {
    const db = c.firestore();
    await setDoc(doc(db, 'users/gc1'), { role: 'gc' });
    await setDoc(doc(db, 'users/pm1'), { role: 'projectManager' });
    await setDoc(doc(db, 'users/designer1'), { role: 'designer' });
    await setDoc(doc(db, 'users/client1'), { role: 'client' });
    await setDoc(doc(db, 'users/sub1'), { role: 'sub' });
    await setDoc(doc(db, 'users/worker1'), { role: 'projectManager' });
    await setDoc(doc(db, 'projects/p1'), { name: 'P1', assignedUserIds: ['pm1', 'worker1'] });
    await setDoc(doc(db, 'settings/pipeline'), { stages: ['lead'] });
    await setDoc(doc(db, 'timesheets/tsPm'), { userId: 'pm1', projectId: 'p1', hours: 8, status: 'submitted', date: '2026-12-20' });
    await setDoc(doc(db, 'settings/companyInfo'), { gcName: 'Tyler' });
    await setDoc(doc(db, 'settings/financialPosition'), { cash: 1 });
    await setDoc(doc(db, 'settings/futureSecret'), { key: 'x' });
    await setDoc(doc(db, 'catalogs/item1'), { name: 'Tile', unitCost: 5 });
    await setDoc(doc(db, 'contentDrafts/d1'), { title: 'Draft' });
    await setDoc(doc(db, 'templates/t1'), { name: 'T', category: 'document', status: 'published' });
    await setDoc(doc(db, 'timesheets/ts1'), { userId: 'worker1', projectId: 'p1', hours: 8, status: 'draft', date: '2026-12-20' });
    await setDoc(doc(db, 'timesheets/tsApproved'), { userId: 'worker1', projectId: 'p1', hours: 8, status: 'approved', date: '2026-12-19' });
  });
});
afterAll(async () => { await env.cleanup(); });

describe('wave33 settings allowlist', () => {
  test('portal roles read allowlisted only; staff read all', async () => {
    await assertSucceeds(getDoc(doc(as('sub1'), 'settings/companyInfo')));
    await assertFails(getDoc(doc(as('sub1'), 'settings/financialPosition')));
    await assertFails(getDoc(doc(as('client1'), 'settings/futureSecret')));
    await assertFails(getDoc(doc(as('designer1'), 'settings/futureSecret')));
    await assertFails(getDoc(doc(as('pm1'), 'settings/futureSecret')));
    await assertFails(getDoc(doc(as('pm1'), 'settings/financialPosition')));
    await assertSucceeds(getDoc(doc(as('gc1'), 'settings/financialPosition')));
    await assertFails(getDoc(doc(as('sub1'), 'settings/pipeline')));
    await assertSucceeds(getDoc(doc(as('pm1'), 'settings/pipeline')));
  });
});

describe('wave33 catalogs/contentDrafts/templates', () => {
  test('designer/PM cannot reprice catalog or delete template/draft', async () => {
    await assertSucceeds(getDoc(doc(as('designer1'), 'catalogs/item1')));
    await assertFails(updateDoc(doc(as('designer1'), 'catalogs/item1'), { unitCost: 1 }));
    await assertFails(updateDoc(doc(as('pm1'), 'catalogs/item1'), { unitCost: 1 }));
    await assertSucceeds(updateDoc(doc(as('gc1'), 'catalogs/item1'), { unitCost: 6 }));
    await assertFails(getDoc(doc(as('designer1'), 'contentDrafts/d1')));
    await assertFails(deleteDoc(doc(as('pm1'), 'contentDrafts/d1')));
    await assertFails(deleteDoc(doc(as('pm1'), 'templates/t1')));
  });
});

describe('wave33 timesheets owner', () => {
  test('owner cannot self-approve or edit approved; self-create works', async () => {
    await assertSucceeds(setDoc(doc(as('worker1'), 'timesheets/tsNew'),
      { userId: 'worker1', projectId: 'p1', hours: 4, status: 'draft', date: '2026-12-20' }));
    await assertFails(setDoc(doc(as('worker1'), 'timesheets/tsForged'),
      { userId: 'worker1', projectId: 'p1', hours: 4, status: 'approved', date: '2026-12-20' }));
    await assertFails(updateDoc(doc(as('worker1'), 'timesheets/ts1'), { status: 'approved' }));
    await assertSucceeds(updateDoc(doc(as('worker1'), 'timesheets/ts1'), { status: 'submitted', hours: 9 }));
    await assertFails(updateDoc(doc(as('worker1'), 'timesheets/tsApproved'), { hours: 40 }));
    await assertFails(updateDoc(doc(as('worker1'), 'timesheets/ts1'), { userId: 'someoneElse' }));
    expect(true).toBe(true);
  });

  test('Wave35: assigned PM cannot self-approve; can approve others; sub cannot create', async () => {
    await assertFails(setDoc(doc(as('pm1'), 'timesheets/tsPmApproved'),
      { userId: 'pm1', projectId: 'p1', hours: 4, status: 'approved', date: '2026-12-20' }));
    await assertFails(updateDoc(doc(as('pm1'), 'timesheets/tsPm'), { status: 'approved' }));
    await assertSucceeds(updateDoc(doc(as('pm1'), 'timesheets/ts1'), { status: 'approved' }));
    await assertFails(setDoc(doc(as('sub1'), 'timesheets/tsSub'),
      { userId: 'sub1', projectId: 'p1', hours: 4, status: 'draft', date: '2026-12-20' }));
    // Wave36: reassigning an approved sheet to self is self-approval.
    await assertFails(updateDoc(doc(as('pm1'), 'timesheets/ts1'), { userId: 'pm1' }));
    // Hours range enforced server-side (rules), not just UI.
    await assertFails(setDoc(doc(as('pm1'), 'timesheets/tsNeg'),
      { userId: 'pm1', projectId: 'p1', hours: -4, status: 'draft', date: '2026-12-20' }));
    await assertFails(setDoc(doc(as('pm1'), 'timesheets/tsBig'),
      { userId: 'pm1', projectId: 'p1', hours: 100, status: 'draft', date: '2026-12-20' }));
    // Wave37: approved sheets frozen; GC status-only un-approve works.
    await assertFails(updateDoc(doc(as('pm1'), 'timesheets/ts1'), { hours: 20 }));
    await assertFails(updateDoc(doc(as('pm1'), 'timesheets/ts1'), { status: 'submitted' }));
    await assertSucceeds(updateDoc(doc(as('gc1'), 'timesheets/ts1'), { status: 'submitted' }));
  });
});
