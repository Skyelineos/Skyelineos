/**
 * @jest-environment node
 *
 * Wave24 emulator proof: wave22 rules (notifications allowlist, tasks
 * creator/signoff immutability, stylePreferences client no-delete),
 * selectionProposals+audit server-only (no client rule = deny), and
 * batch atomicity across orgs. RUN via npm run test:wave24-rules.
 */
import { describe, test, beforeAll, afterAll, jest, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collectionGroup, doc, getDoc, getDocs, query, serverTimestamp, setDoc, updateDoc, writeBatch, deleteDoc } from 'firebase/firestore';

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
    await setDoc(doc(db, 'users/client1'), { role: 'client', linkedContactId: 'c1' });
    await setDoc(doc(db, 'users/sub1'), { role: 'sub' });
    await setDoc(doc(db, 'users/pm1'), { role: 'projectManager' });
    await setDoc(doc(db, 'projects/p1/draws/d1'), { amount: 100 });
    await setDoc(doc(db, 'projects/p1'), { name: 'P1', clientContactId: 'c1', clientIds: ['c1'], assignedUserIds: [] });
    await setDoc(doc(db, 'projects/p1/stylePreferences/answers'), { answers: {} });
    await setDoc(doc(db, 'projects/p1/selectionProposals/prop1'), { status: 'pending', signerUid: 'client1' });
    await setDoc(doc(db, 'projects/p1/selectionProposals/prop1/audit/a1'), { action: 'created' });
    await setDoc(doc(db, 'tasks/t1'), { projectId: 'p1', title: 'T', status: 'todo', createdBy: 'gc1', assignedSubId: 'sub1' });
    await setDoc(doc(db, 'notifications/n1'), { userId: 'gc1', kind: 'message', title: 'hi', read: false, fromUserId: 'client1' });
    await setDoc(doc(db, 'organizations/orgA'), { name: 'A', status: 'active' });
    await setDoc(doc(db, 'organizations/orgB'), { name: 'B', status: 'active' });
    await setDoc(doc(db, 'orgMemberships/orgA_gc1'), { orgId: 'orgA', userId: 'gc1', role: 'gc', status: 'active' });
    await setDoc(doc(db, 'templates/tplA'), { name: 'A', category: 'x', orgId: 'orgA', status: 'published' });
    await setDoc(doc(db, 'templates/tplB'), { name: 'B', category: 'x', orgId: 'orgB', status: 'published' });
  });
});
afterAll(async () => { await env.cleanup(); });

describe('wave24 notifications allowlist', () => {
  test('mention create ok; channels/forceSms/email override denied', async () => {
    await assertSucceeds(setDoc(doc(as('client1'), 'notifications/n2'),
      { userId: 'gc1', kind: 'message_mention', title: 'hey', read: false, fromUserId: 'client1', createdAt: serverTimestamp() }));
    await assertFails(setDoc(doc(as('client1'), 'notifications/n3'),
      { userId: 'gc1', kind: 'message', title: 'hey', read: false, fromUserId: 'client1', channels: ['sms'], forceSms: true }));
    await assertFails(setDoc(doc(as('client1'), 'notifications/n4'),
      { userId: 'gc1', kind: 'message', title: 'hey', read: false, fromUserId: 'someoneElse' }));
  });
  test('recipient read-flag only', async () => {
    await assertSucceeds(updateDoc(doc(as('gc1'), 'notifications/n1'), { read: true }));
    await assertFails(updateDoc(doc(as('gc1'), 'notifications/n1'), { title: 'rewritten' }));
    await assertFails(getDoc(doc(as('client1'), 'notifications/n1')));
  });
});

describe('wave24 tasks creator/signoff', () => {
  test('staff cannot forge creator, enter signoff, or mark sub task done', async () => {
    await assertFails(setDoc(doc(as('gc1'), 'tasks/t2'), { projectId: 'p1', title: 'x', status: 'todo', createdBy: 'other' }));
    await assertFails(updateDoc(doc(as('gc1'), 'tasks/t1'), { status: 'awaiting_signoff' }));
    await assertFails(updateDoc(doc(as('gc1'), 'tasks/t1'), { status: 'done' }));
    await assertFails(updateDoc(doc(as('gc1'), 'tasks/t1'), { createdBy: 'other' }));
    await assertFails(updateDoc(doc(as('gc1'), 'tasks/t1'), { signedOffBy: 'gc1' }));
    await assertSucceeds(updateDoc(doc(as('gc1'), 'tasks/t1'), { title: 'renamed' }));
  });
});

describe('wave24 stylePreferences + selectionProposals', () => {
  test('client cannot delete style preferences', async () => {
    await assertFails(deleteDoc(doc(as('client1'), 'projects/p1/stylePreferences/answers')));
  });
  test('selectionProposals + audit are server-only for every client role', async () => {
    for (const uid of ['gc1', 'client1', 'sub1']) {
      await assertFails(getDoc(doc(as(uid), 'projects/p1/selectionProposals/prop1')));
      await assertFails(getDoc(doc(as(uid), 'projects/p1/selectionProposals/prop1/audit/a1')));
      await assertFails(updateDoc(doc(as(uid), 'projects/p1/selectionProposals/prop1'), { status: 'signed' }));
    }
    await assertFails(getDocs(query(collectionGroup(as('gc1'), 'selectionProposals'))));
  });
});

describe('wave24 batch atomicity', () => {
  test('batch mixing own-org + other-org template write fails whole', async () => {
    const db = as('gc1');
    await assertSucceeds(updateDoc(doc(db, 'templates/tplA'), { name: 'A' })); // positive control
    const batch = writeBatch(db);
    batch.update(doc(db, 'templates/tplA'), { name: 'A2' });
    batch.update(doc(db, 'templates/tplB'), { name: 'B2' });
    await assertFails(batch.commit());
    const snap = await assertSucceeds(getDoc(doc(as('gc1'), 'templates/tplA')));
    expect(snap.data()?.name).toBe('A');
  });
});

describe('wave24 spoof pins + PM financial write', () => {
  test('reminder owner pin', async () => {
    await assertSucceeds(setDoc(doc(as('gc1'), 'reminders/r1'), { ownerUid: 'gc1', kind: 'x', status: 'pending' }));
    await assertFails(setDoc(doc(as('client1'), 'reminders/r2'), { ownerUid: 'gc1', kind: 'x', status: 'pending' }));
  });
  test('review must start pending/unshared', async () => {
    await assertSucceeds(setDoc(doc(as('client1'), 'projectReviews/rev1'), { clientUid: 'client1', projectId: 'p1', status: 'pending', shared: false }));
    await assertFails(setDoc(doc(as('client1'), 'projectReviews/rev2'), { clientUid: 'client1', projectId: 'p1', status: 'approved', shared: true }));
  });
  test('pendingTrade uid/status pin', async () => {
    await assertSucceeds(setDoc(doc(as('sub1'), 'pendingTrades/pt1'), { tradeName: 'X', requestedByUid: 'sub1', status: 'pending' }));
    await assertFails(setDoc(doc(as('sub1'), 'pendingTrades/pt2'), { tradeName: 'X', requestedByUid: 'gc1', status: 'approved' }));
  });
  test('PM cannot write/delete draws or budgetItems blind', async () => {
    await assertFails(updateDoc(doc(as('pm1'), 'projects/p1/draws/d1'), { amount: 1 }));
    await assertFails(deleteDoc(doc(as('pm1'), 'projects/p1/draws/d1')));
    await assertFails(setDoc(doc(as('pm1'), 'projects/p1/budgetItems/b1'), { amount: 1 }));
    await assertSucceeds(updateDoc(doc(as('gc1'), 'projects/p1/draws/d1'), { amount: 200 }));
  });
});
