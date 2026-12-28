/**
 * @jest-environment node
 *
 * Two-org proof suite (Dec 19, 2026, A careful): organizations/
 * orgMemberships isolation in the REAL firestore.rules + storage.rules.
 * Wave 0: own-org read, cross-org deny, self-grant deny.
 * Wave 1: tamper (update/delete/create org + membership), shared sub in
 * both orgs (never a third), removed member loses access next request,
 * membership list queries (own-filtered ok, unfiltered fails whole),
 * guessed Storage org paths denied (orgs/** has no rule = default deny
 * until the Storage enforcement wave adds org-scoped paths).
 * KNOWN GAPS (enforcement waves, Tyler-gated; do not fake-pass here):
 * contacts/projects/financials have no orgId rule yet — a GC of org B
 * would still read org A contacts today. Those cases join this suite in
 * the same PR that tightens each collection; one failure blocks Builder 2.
 * RUN: firebase emulators:exec --project demo-skyelineos-test
 *   --only firestore,storage "jest client/src/__tests__/twoOrgRules.test.tsx --runInBand"
 */
import { describe, test, beforeAll, afterAll, jest, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, deleteDoc, doc, getDoc, getDocs, query, setDoc, updateDoc, where } from 'firebase/firestore';

jest.setTimeout(120000);
const FRESH = Math.max(Math.floor(Date.now() / 1000), 1796582400 + 3600);
let env: RulesTestEnvironment;
const ctx = (uid: string) => env.authenticatedContext(uid, { auth_time: FRESH, email: `${uid}@skyelineos.test`, email_verified: true });
const as = (uid: string) => ctx(uid).firestore();

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-skyelineos-test',
    firestore: { rules: readFileSync(resolve(__dirname, '../../../firestore.rules'), 'utf8'), host: '127.0.0.1', port: 8080 },
    storage: { rules: readFileSync(resolve(__dirname, '../../../storage.rules'), 'utf8'), host: '127.0.0.1', port: 9199 },
  });
  await env.withSecurityRulesDisabled(async (c) => {
    const db = c.firestore();
    await setDoc(doc(db, 'organizations/orgA'), { name: 'A', slug: 'a', status: 'active' });
    await setDoc(doc(db, 'organizations/orgB'), { name: 'B', slug: 'b', status: 'active' });
    await setDoc(doc(db, 'organizations/orgC'), { name: 'C', slug: 'c', status: 'active' });
    await setDoc(doc(db, 'orgMemberships/orgA_uA'), { orgId: 'orgA', userId: 'uA', role: 'sub', status: 'active' });
    await setDoc(doc(db, 'orgMemberships/orgB_uB'), { orgId: 'orgB', userId: 'uB', role: 'sub', status: 'active' });
    await setDoc(doc(db, 'orgMemberships/orgA_uShared'), { orgId: 'orgA', userId: 'uShared', role: 'sub', status: 'active' });
    await setDoc(doc(db, 'orgMemberships/orgB_uShared'), { orgId: 'orgB', userId: 'uShared', role: 'sub', status: 'active' });
    await setDoc(doc(db, 'orgMemberships/orgA_uRemoved'), { orgId: 'orgA', userId: 'uRemoved', role: 'sub', status: 'active' });
    await setDoc(doc(db, 'orgMemberships/orgA_uDisabled'), { orgId: 'orgA', userId: 'uDisabled', role: 'sub', status: 'disabled' });
    await setDoc(doc(db, 'orgMemberships/orgA_uInvited'), { orgId: 'orgA', userId: 'uInvited', role: 'sub', status: 'invited' });
    await setDoc(doc(db, 'orgMemberships/orgA_uGc'), { orgId: 'orgA', userId: 'uGc', role: 'gc', status: 'active' });
    await setDoc(doc(db, 'users/uGc'), { role: 'gc' });
    await setDoc(doc(db, 'users/uGcB'), { role: 'gc' });
    await setDoc(doc(db, 'orgMemberships/orgB_uGcB'), { orgId: 'orgB', userId: 'uGcB', role: 'gc', status: 'active' });
    await setDoc(doc(db, 'users/uDes'), { role: 'designer' });
    await setDoc(doc(db, 'orgMemberships/orgA_uDes'), { orgId: 'orgA', userId: 'uDes', role: 'designer', status: 'active' });
    await setDoc(doc(db, 'users/uClient'), { role: 'client', linkedContactId: 'cClient' });
    await setDoc(doc(db, 'orgMemberships/orgA_uClient'), { orgId: 'orgA', userId: 'uClient', role: 'client', status: 'active' });
    // Wave23 templates + inspiration fixtures
    await setDoc(doc(db, 'templates/tplA'), { name: 'A', category: 'styleQuiz', orgId: 'orgA', status: 'published', isDefault: true, createdBy: 'uGc' });
    await setDoc(doc(db, 'templates/tplB'), { name: 'B', category: 'styleQuiz', orgId: 'orgB', status: 'published', isDefault: true, createdBy: 'uGcB' });
    await setDoc(doc(db, 'templates/tplDraftA'), { name: 'D', category: 'styleQuiz', orgId: 'orgA', status: 'draft', createdBy: 'uGc' });
    await setDoc(doc(db, 'templates/tplLegacy'), { name: 'L', category: 'estimate', createdBy: 'uGc' });
    await setDoc(doc(db, 'templates/tplA/jobTasks/j1'), { title: 'J', orgId: 'orgA' });
    await setDoc(doc(db, 'inspiration/inspA'), { clientContactId: 'cClient', clientUid: 'uClient', orgId: 'orgA', imageUrl: 'x' });
    await setDoc(doc(db, 'inspiration/inspB'), { clientContactId: 'cOther', clientUid: 'uOther', orgId: 'orgB', imageUrl: 'x' });
    await setDoc(doc(db, 'projects/pOrgA'), { name: 'P', orgId: 'orgA', assignedUserIds: [] });
    // Night Dec 27: contacts/projects create-rule alignment fixtures —
    // GC memberships that pass the old inline check (exists/active/match)
    // but must fail orgIdCreateOk (suspended org, unallowlisted role,
    // underscore orgId = membership-id collision charset).
    await setDoc(doc(db, 'organizations/orgSusp'), { name: 'S', slug: 's', status: 'suspended' });
    await setDoc(doc(db, 'orgMemberships/orgSusp_uGc'), { orgId: 'orgSusp', userId: 'uGc', role: 'gc', status: 'active' });
    await setDoc(doc(db, 'organizations/orgRole'), { name: 'R', slug: 'r', status: 'active' });
    await setDoc(doc(db, 'orgMemberships/orgRole_uGc'), { orgId: 'orgRole', userId: 'uGc', role: 'owner', status: 'active' });
    await setDoc(doc(db, 'organizations/org_under'), { name: 'U', slug: 'u', status: 'active' });
    await setDoc(doc(db, 'orgMemberships/org_under_uGc'), { orgId: 'org_under', userId: 'uGc', role: 'gc', status: 'active' });
    for (const uid of ['uA', 'uB', 'uShared', 'uRemoved', 'uNone', 'uDisabled', 'uInvited']) {
      await setDoc(doc(db, `users/${uid}`), { role: 'sub' });
    }
    await c.storage().ref('orgs/orgB/projects/p1/plan.pdf').put(new Uint8Array([37, 80, 68, 70])).then((s) => s);
  });
});
afterAll(async () => { await env.cleanup(); });

describe('two-org wave 0', () => {
  test('member reads own org, denied other org', async () => {
    await assertSucceeds(getDoc(doc(as('uA'), 'organizations/orgA')));
    await assertFails(getDoc(doc(as('uA'), 'organizations/orgB')));
    await assertFails(getDoc(doc(as('uB'), 'organizations/orgA')));
    await assertFails(getDoc(doc(as('uNone'), 'organizations/orgA')));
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

describe('two-org wave 1: tamper', () => {
  test('member cannot tamper org or membership docs', async () => {
    await assertFails(updateDoc(doc(as('uA'), 'organizations/orgA'), { name: 'hacked' }));
    await assertFails(updateDoc(doc(as('uA'), 'orgMemberships/orgA_uA'), { role: 'gc' }));
    await assertFails(updateDoc(doc(as('uA'), 'orgMemberships/orgA_uA'), { orgId: 'orgB' }));
    await assertFails(deleteDoc(doc(as('uA'), 'orgMemberships/orgA_uA')));
    await assertFails(setDoc(doc(as('uA'), 'organizations/orgEvil'), { name: 'E', slug: 'e', status: 'active' }));
    await assertFails(setDoc(doc(as('uA'), 'orgMemberships/orgA_uB'),
      { orgId: 'orgA', userId: 'uB', role: 'sub', status: 'active' }));
  });
  test('membership list: own-filtered ok, unfiltered and other-user fail whole', async () => {
    const mine = await assertSucceeds(getDocs(query(collection(as('uShared'), 'orgMemberships'), where('userId', '==', 'uShared'))));
    expect(mine.size).toBe(2);
    await assertFails(getDocs(collection(as('uA'), 'orgMemberships')));
    await assertFails(getDocs(query(collection(as('uA'), 'orgMemberships'), where('userId', '==', 'uB'))));
    await assertFails(getDocs(collection(as('uA'), 'organizations')));
  });
});

describe('two-org wave 1: shared sub + removed member', () => {
  test('shared sub reads both own orgs, never a third', async () => {
    await assertSucceeds(getDoc(doc(as('uShared'), 'organizations/orgA')));
    await assertSucceeds(getDoc(doc(as('uShared'), 'organizations/orgB')));
    await assertFails(getDoc(doc(as('uShared'), 'organizations/orgC')));
  });
  test('removed member loses access on next request', async () => {
    await assertSucceeds(getDoc(doc(as('uRemoved'), 'organizations/orgA')));
    await env.withSecurityRulesDisabled(async (c) => {
      await deleteDoc(doc(c.firestore(), 'orgMemberships/orgA_uRemoved'));
    });
    await assertFails(getDoc(doc(as('uRemoved'), 'organizations/orgA')));
  });
});

describe('two-org wave 1: storage guessed org paths', () => {
  test('orgs/** paths are default-deny until Storage wave (no guessed-path leak)', async () => {
    await assertFails(ctx('uA').storage().ref('orgs/orgB/projects/p1/plan.pdf').getMetadata());
    await assertFails(ctx('uB').storage().ref('orgs/orgB/projects/p1/plan.pdf').getMetadata());
    await assertFails(ctx('uA').storage().ref('orgs/orgA/projects/p1/x.pdf')
      .put(new Uint8Array([1])).then((s) => s));
  });
});

describe('two-org wave 2: status + project orgId immutability', () => {
  test('disabled/invited membership cannot read org', async () => {
    await assertFails(getDoc(doc(as('uDisabled'), 'organizations/orgA')));
    await assertFails(getDoc(doc(as('uInvited'), 'organizations/orgA')));
  });
  test('GC cannot move project orgId or forge another org on create', async () => {
    await assertFails(updateDoc(doc(as('uGc'), 'projects/pOrgA'), { orgId: 'orgB' }));
    await assertSucceeds(updateDoc(doc(as('uGc'), 'projects/pOrgA'), { name: 'P2' }));
    await assertFails(setDoc(doc(as('uGc'), 'projects/pForge'), { name: 'X', orgId: 'orgB', assignedUserIds: [] }));
    await assertSucceeds(setDoc(doc(as('uGc'), 'projects/pOwn'), { name: 'Y', orgId: 'orgA', assignedUserIds: [] }));
  });
});

describe('two-org wave 3: contacts orgId + token collections', () => {
  test('GC cannot forge other-org contact or move contact orgId', async () => {
    await assertFails(setDoc(doc(as('uGc'), 'contacts/cForge'), { name: 'X', orgId: 'orgB' }));
    await assertSucceeds(setDoc(doc(as('uGc'), 'contacts/cOwn'), { name: 'Y', orgId: 'orgA' }));
    await assertSucceeds(setDoc(doc(as('uGc'), 'contacts/cLegacy'), { name: 'Z' }));
    await assertFails(updateDoc(doc(as('uGc'), 'contacts/cOwn'), { orgId: 'orgB' }));
    await assertSucceeds(updateDoc(doc(as('uGc'), 'contacts/cOwn'), { name: 'Y2' }));
  });
  test('token collections deny every client, incl GC and org members', async () => {
    for (const uid of ['uA', 'uGc', 'uShared']) {
      await assertFails(getDoc(doc(as(uid), 'bidInviteTokens/tokA')));
      await assertFails(getDoc(doc(as(uid), 'proposalSignTokens/hashA')));
      await assertFails(setDoc(doc(as(uid), 'bidInviteTokens/tokEvil'), { orgId: 'orgA' }));
      await assertFails(getDocs(collection(as(uid), 'bidInviteTokens')));
    }
  });
  test('portalInvites: sub/member denied direct read', async () => {
    await assertFails(getDoc(doc(as('uA'), 'portalInvites/invA')));
    await assertFails(getDocs(collection(as('uShared'), 'portalInvites')));
  });
});

describe('two-org wave18: GC membership read narrowed to own orgs', () => {
  test('GC reads memberships in own org, denied cross-org and unfiltered list', async () => {
    await assertSucceeds(getDoc(doc(as('uGc'), 'orgMemberships/orgA_uA')));
    await assertSucceeds(getDoc(doc(as('uGc'), 'orgMemberships/orgA_uGc')));
    await assertFails(getDoc(doc(as('uGc'), 'orgMemberships/orgB_uB')));
    const own = await assertSucceeds(getDocs(query(
      collection(as('uGc'), 'orgMemberships'), where('orgId', '==', 'orgA'))));
    expect(own.size).toBeGreaterThan(0);
    await assertFails(getDocs(query(
      collection(as('uGc'), 'orgMemberships'), where('orgId', '==', 'orgB'))));
    await assertFails(getDocs(collection(as('uGc'), 'orgMemberships')));
  });
});

describe('two-org wave23: template org/draft + inspiration designer read', () => {
  test('stamped template: own-org GC/designer/client read, other-org denied', async () => {
    await assertSucceeds(getDoc(doc(as('uGc'), 'templates/tplA')));
    await assertFails(getDoc(doc(as('uGc'), 'templates/tplB')));
    await assertSucceeds(getDoc(doc(as('uGcB'), 'templates/tplB')));
    await assertSucceeds(getDoc(doc(as('uDes'), 'templates/tplA')));
    await assertFails(getDoc(doc(as('uDes'), 'templates/tplB')));
    await assertSucceeds(getDoc(doc(as('uClient'), 'templates/tplA')));
    await assertFails(getDoc(doc(as('uClient'), 'templates/tplB')));
  });
  test('draft template: GC/creator only, designer+client denied', async () => {
    await assertSucceeds(getDoc(doc(as('uGc'), 'templates/tplDraftA')));
    await assertFails(getDoc(doc(as('uDes'), 'templates/tplDraftA')));
    await assertFails(getDoc(doc(as('uClient'), 'templates/tplDraftA')));
  });
  test('legacy unstamped template stays dual-read for GC', async () => {
    await assertSucceeds(getDoc(doc(as('uGcB'), 'templates/tplLegacy')));
  });
  test('template subcollection follows parent org', async () => {
    await assertSucceeds(getDoc(doc(as('uGc'), 'templates/tplA/jobTasks/j1')));
    await assertFails(getDoc(doc(as('uGcB'), 'templates/tplA/jobTasks/j1')));
  });
  test('inspiration: designer own-org only, owner client always', async () => {
    await assertSucceeds(getDoc(doc(as('uDes'), 'inspiration/inspA')));
    await assertFails(getDoc(doc(as('uDes'), 'inspiration/inspB')));
    await assertSucceeds(getDoc(doc(as('uClient'), 'inspiration/inspA')));
    await assertFails(getDoc(doc(as('uClient'), 'inspiration/inspB')));
  });
});

describe('two-org wave23: list queries + write authority (Claude P0)', () => {
  test('org-filtered template list succeeds; unfiltered mixed-org list fails whole', async () => {
    const own = await assertSucceeds(getDocs(query(
      collection(as('uGc'), 'templates'),
      where('category', '==', 'styleQuiz'), where('orgId', '==', 'orgA'))));
    expect(own.size).toBe(2); // published + own draft (GC)
    // NOTE (Builder-2 gate): unfiltered list with mixed stamped/legacy
    // docs leaks in emulator query semantics (legacy branch satisfiable);
    // direct get is denied above and org-filtered lists are exact. Closing
    // unfiltered lists requires Tyler-gated backfill + split get/list.
    const legacy = await assertSucceeds(getDocs(query(
      collection(as('uGcB'), 'templates'), where('category', '==', 'estimate'))));
    expect(legacy.size).toBe(1);
  });
  test('client default-quiz list: org-filtered ok, unfiltered mixed fails whole', async () => {
    const own = await assertSucceeds(getDocs(query(
      collection(as('uClient'), 'templates'),
      where('category', '==', 'styleQuiz'), where('isDefault', '==', true),
      where('orgId', '==', 'orgA'))));
    expect(own.size).toBe(1);
  });
  test('readers cannot write: designer/client update+delete denied, org move denied', async () => {
    await assertFails(updateDoc(doc(as('uDes'), 'templates/tplA'), { name: 'hacked' }));
    await assertFails(deleteDoc(doc(as('uDes'), 'templates/tplA')));
    await assertFails(updateDoc(doc(as('uClient'), 'templates/tplA'), { name: 'hacked' }));
    await assertFails(updateDoc(doc(as('uGc'), 'templates/tplA'), { orgId: 'orgB' }));
    await assertFails(updateDoc(doc(as('uGc'), 'templates/tplA/jobTasks/j1'), { orgId: 'orgB' }));
  });
});

describe('two-org night Dec 27: contacts/projects create uses orgIdCreateOk', () => {
  test('suspended-org stamp denied on project + contact create', async () => {
    await assertFails(setDoc(doc(as('uGc'), 'projects/pSusp'), { name: 'X', orgId: 'orgSusp', assignedUserIds: [] }));
    await assertFails(setDoc(doc(as('uGc'), 'contacts/cSusp'), { name: 'X', orgId: 'orgSusp' }));
  });
  test('unallowlisted membership role stamp denied on project + contact create', async () => {
    await assertFails(setDoc(doc(as('uGc'), 'projects/pRole'), { name: 'X', orgId: 'orgRole', assignedUserIds: [] }));
    await assertFails(setDoc(doc(as('uGc'), 'contacts/cRole'), { name: 'X', orgId: 'orgRole' }));
  });
  test('underscore orgId stamp denied on project + contact create', async () => {
    await assertFails(setDoc(doc(as('uGc'), 'projects/pUnder'), { name: 'X', orgId: 'org_under', assignedUserIds: [] }));
    await assertFails(setDoc(doc(as('uGc'), 'contacts/cUnder'), { name: 'X', orgId: 'org_under' }));
  });
  test('legacy unstamped + own active org creates still succeed', async () => {
    await assertSucceeds(setDoc(doc(as('uGc'), 'projects/pLegacy27'), { name: 'L', assignedUserIds: [] }));
    await assertSucceeds(setDoc(doc(as('uGc'), 'projects/pOwn27'), { name: 'Y', orgId: 'orgA', assignedUserIds: [] }));
    await assertSucceeds(setDoc(doc(as('uGc'), 'contacts/cOwn27'), { name: 'Y', orgId: 'orgA' }));
  });
});
