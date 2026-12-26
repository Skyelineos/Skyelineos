/**
 * @jest-environment node
 *
 * Isolation-round rules tests (Dec 14 2026 — launch-blocking P0s).
 *
 * Runs the REAL firestore.rules + storage.rules in the Firestore + Storage
 * emulators through @firebase/rules-unit-testing (mock ID tokens — no Auth
 * emulator sign-in needed; every token carries an auth_time AFTER the
 * emergency session cutoff so isSignedIn() is satisfied, and one test
 * proves a PRE-cutoff token is still denied — the cutoff is not weakened).
 *
 * Identities (two projects, A and B):
 *   admin, gc            — company-wide
 *   pmA / pmB            — projectManager assigned to A / B only
 *   clientA              — homeowner of A (users.linkedContactId == A's clientIds[0])
 *   designerA            — designer assigned to A
 *   subA / subB          — subs assigned to A / B (subB also bids on A)
 *
 * RUN: npm run test:isolation-rules
 *   (firebase emulators:exec --only firestore,storage …). Do NOT run plain
 *   jest on this file — without the emulators every call fails.
 */
import { describe, test, beforeAll, afterAll, jest, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
  type RulesTestContext,
} from '@firebase/rules-unit-testing';

jest.setTimeout(120000);

const PROJECT_ID = 'demo-skyelineos-test';
// Emergency session cutoff in firestore.rules isSignedIn(): auth_time must
// be > 1796582400. Use whichever is later: now, or one hour past the cutoff.
const CUTOFF = 1796582400;
const FRESH_AUTH_TIME = Math.max(Math.floor(Date.now() / 1000), CUTOFF + 3600);

const UID = {
  admin: 'iso-admin',
  gc: 'iso-gc',
  pmA: 'iso-pm-a',
  pmB: 'iso-pm-b',
  clientA: 'iso-client-a',
  clientB: 'iso-client-b',
  designerA: 'iso-designer-a',
  subA: 'iso-sub-a',
  subB: 'iso-sub-b',
} as const;
type Who = keyof typeof UID;

const ROLE: Record<Who, string> = {
  admin: 'admin',
  gc: 'gc',
  pmA: 'projectManager',
  pmB: 'projectManager',
  clientA: 'client',
  clientB: 'client',
  designerA: 'designer',
  subA: 'sub',
  subB: 'sub',
};

let env: RulesTestEnvironment;

function as(who: Who, authTime = FRESH_AUTH_TIME): RulesTestContext {
  return env.authenticatedContext(UID[who], {
    auth_time: authTime,
    email: `${UID[who]}@skyelineos.test`,
    email_verified: true,
  });
}
const fs = (who: Who) => as(who).firestore();
const st = (who: Who) => as(who).storage();
const BYTES = new Uint8Array([37, 80, 68, 70]); // "%PDF"

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8'),
      host: '127.0.0.1',
      port: 8080,
    },
    storage: {
      rules: readFileSync(resolve(process.cwd(), 'storage.rules'), 'utf8'),
      host: '127.0.0.1',
      port: 9199,
    },
  });
  await env.clearFirestore();
  await env.clearStorage();

  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    for (const who of Object.keys(UID) as Who[]) {
      const data: Record<string, unknown> = { role: ROLE[who], email: `${UID[who]}@skyelineos.test` };
      if (who === 'clientA') data.linkedContactId = 'contact-client-a';
      if (who === 'clientB') data.linkedContactId = 'contact-client-b';
      await db.doc(`users/${UID[who]}`).set(data);
    }
    await db.doc('projects/projA').set({
      name: 'Project A',
      assignedUserIds: [UID.pmA, UID.designerA, UID.subA],
      clientIds: ['contact-client-a'],
      salesClientId: 'clientDocA',
    });
    await db.doc('projects/projB').set({
      name: 'Project B',
      assignedUserIds: [UID.pmB, UID.subB],
      clientIds: ['contact-client-b'],
    });
    await db.doc('tasks/taskA').set({ projectId: 'projA', title: 'A task', status: 'todo', visibleToClient: true, assigneeRole: 'designer' });
    await db.doc('tasks/taskB').set({ projectId: 'projB', title: 'B task', status: 'todo', visibleToClient: true, assigneeRole: 'designer' });
    await db.doc('tasks/taskSubA').set({ projectId: 'projA', title: 'Sub A task', status: 'todo', assignedSubId: UID.subA });
    await db.doc('projects/projA/draws/drawA').set({ amount: 1000 });
    await db.doc('projects/projB/draws/drawB').set({ amount: 2000 });
    await db.doc('projects/projA/rfis/rfiA').set({ title: 'RFI A', createdByUid: UID.subA });
    await db.doc('projects/projB/rfis/rfiB').set({ title: 'RFI B', createdByUid: UID.subB });
    await db.doc('projects/projA/rooms/roomA').set({ name: 'Kitchen A' });
    await db.doc('projects/projB/rooms/roomB').set({ name: 'Kitchen B' });
    await db.doc('projects/projA/bidPackages/pkgA').set({ trade: 'framing' });
    await db.doc('clients/clientDocA').set({ name: 'Homeowner A', email: `${UID.clientA}@skyelineos.test`, linkedUserId: UID.clientA, budget: 2700000 });
    await db.doc('clients/clientDocB').set({ name: 'Homeowner B', email: 'someone-else@skyelineos.test', linkedUserId: UID.clientB });
    await db.doc('siteLogs/logA').set({ projectId: 'projA', createdBy: UID.clientA, title: 'log A' });
    await db.doc('changeOrders/coA').set({ projectId: 'projA', title: 'CO A', amount: 5000 });
    await db.doc('schedules/projA').set({ tasks: [] });
    await db.doc('documents/docB').set({ projectId: 'projB', name: 'B doc', visibleToClient: true });
    await db.doc('safetyForms/sfA').set({ projectId: 'projA', formType: 'jha' });
    await db.doc('permits/permitA').set({ projectId: 'projA', type: 'building' });
    await db.doc('projectTasks/ptA').set({ projectId: 'projA', clientVisible: true, subcontractorVisible: true, designerVisible: true });
    await db.doc('communications/thread1').set({ memberUids: [UID.clientA], visibility: 'client' });
    await db.doc('linkReviewQueue/lrq1').set({ subUid: UID.subA, contactId: 'c1', status: 'pending' });
    // Designer-of-record ONLY (not in assignedUserIds)
    await db.doc('projects/projC').set({ name: 'Project C', assignedUserIds: [UID.pmA], assignedDesignerId: UID.designerA });
    await db.doc('tasks/taskC').set({ projectId: 'projC', title: 'C task', status: 'todo', assigneeRole: 'designer' });
    await db.doc('documents/docC').set({ projectId: 'projC', name: 'C doc', category: 'design' });

    const bucket = ctx.storage();
    for (const path of [
      `bids/projA/${UID.subA}/quote-1-a.pdf`,
      `bids/projA/${UID.subB}/quote-1-b.pdf`,
      'projects/projA/plans/plan-a.pdf',
      'projects/projB/plans/plan-b.pdf',
      'projects/projA/bid-submissions/bid-1.pdf',
      'bills/2026-12/bill-1.pdf',
      'communications/thread1/file-1.pdf',
      'site-logs/projA/logA/entry1.jpg',
    ]) {
      await bucket.ref(path).put(BYTES);
    }
  });
});

afterAll(async () => {
  if (env) await env.cleanup();
});

// ── Session cutoff (must stay intact) ─────────────────────────────────────
describe('session cutoff is not weakened', () => {
  test('a GC token issued BEFORE the cutoff is denied', async () => {
    await assertFails(as('gc', CUTOFF - 60).firestore().doc('tasks/taskA').get());
  });
  test('the same GC with a fresh token is allowed', async () => {
    await assertSucceeds(fs('gc').doc('tasks/taskA').get());
  });
});

// ── P0 #2: PM project scoping ─────────────────────────────────────────────
describe('PM project scoping', () => {
  test('admin and GC read both projects\' tasks', async () => {
    await assertSucceeds(fs('admin').doc('tasks/taskB').get());
    await assertSucceeds(fs('gc').doc('tasks/taskA').get());
    await assertSucceeds(fs('gc').doc('tasks/taskB').get());
  });
  test('PM-A reads Project A tasks; PM-B cannot', async () => {
    await assertSucceeds(fs('pmA').doc('tasks/taskA').get());
    await assertFails(fs('pmB').doc('tasks/taskA').get());
    await assertSucceeds(fs('pmB').doc('tasks/taskB').get());
  });
  test('PM-B list query on Project A tasks is denied; PM-A per-project query works', async () => {
    await assertFails(fs('pmB').collection('tasks').where('projectId', '==', 'projA').get());
    await assertSucceeds(fs('pmA').collection('tasks').where('projectId', '==', 'projA').get());
  });
  test('an unfiltered company-wide tasks list is denied to a PM (rules are not filters)', async () => {
    await assertFails(fs('pmA').collection('tasks').get());
  });
  test('PM-B cannot create, update, or delete Project A tasks; PM-A can update', async () => {
    await assertFails(fs('pmB').collection('tasks').add({ projectId: 'projA', title: 'x' }));
    await assertFails(fs('pmB').doc('tasks/taskA').update({ title: 'hijack' }));
    await assertFails(fs('pmB').doc('tasks/taskA').delete());
    await assertSucceeds(fs('pmA').doc('tasks/taskA').update({ title: 'A task (edited)' }));
  });
  test('PM-A cannot move a Project A task onto Project B', async () => {
    await assertFails(fs('pmA').doc('tasks/taskA').update({ projectId: 'projB' }));
  });
  test('no PM reads draws (D-001) — the old isDesigner() backdoor is closed', async () => {
    await assertFails(fs('pmA').doc('projects/projA/draws/drawA').get());
    await assertFails(fs('pmB').doc('projects/projA/draws/drawA').get());
    await assertSucceeds(fs('gc').doc('projects/projA/draws/drawA').get());
  });
  test('PM-B cannot read Project A subcollections or project-keyed docs', async () => {
    await assertFails(fs('pmB').doc('projects/projA/rfis/rfiA').get());
    await assertFails(fs('pmB').doc('projects/projA/rooms/roomA').get());
    await assertFails(fs('pmB').doc('projects/projA/bidPackages/pkgA').get());
    await assertFails(fs('pmB').doc('siteLogs/logA').get());
    await assertFails(fs('pmB').doc('changeOrders/coA').get());
    await assertFails(fs('pmB').doc('schedules/projA').get());
    await assertFails(fs('pmB').doc('safetyForms/sfA').get());
    await assertFails(fs('pmB').doc('permits/permitA').get());
    await assertFails(fs('pmB').doc('projectTasks/ptA').get());
  });
  test('PM-A reads the same Project A docs', async () => {
    await assertSucceeds(fs('pmA').doc('projects/projA/rfis/rfiA').get());
    await assertSucceeds(fs('pmA').doc('projects/projA/rooms/roomA').get());
    await assertSucceeds(fs('pmA').doc('siteLogs/logA').get());
    await assertSucceeds(fs('pmA').doc('changeOrders/coA').get());
    await assertSucceeds(fs('pmA').doc('schedules/projA').get());
  });
});

// ── P0 #1: clients ────────────────────────────────────────────────────────
describe('clients collection', () => {
  test('GC/admin read any client doc and the list', async () => {
    await assertSucceeds(fs('gc').doc('clients/clientDocA').get());
    await assertSucceeds(fs('admin').collection('clients').get());
  });
  test('no PM reads clients — not even the client of an assigned project', async () => {
    await assertFails(fs('pmA').doc('clients/clientDocA').get());
    await assertFails(fs('pmB').doc('clients/clientDocA').get());
    await assertFails(fs('pmB').collection('clients').get());
  });
  test('Client A reads only their own linked doc', async () => {
    await assertSucceeds(fs('clientA').doc('clients/clientDocA').get());
    await assertFails(fs('clientA').doc('clients/clientDocB').get());
    await assertFails(fs('clientA').collection('clients').get());
  });
  test('designer and sub read no client docs', async () => {
    await assertFails(fs('designerA').doc('clients/clientDocA').get());
    await assertFails(fs('subA').doc('clients/clientDocA').get());
  });
});

// ── Client / designer / sub scoping ──────────────────────────────────────
describe('client, designer, and sub scoping', () => {
  test('Client A reads their project + client-visible task, not Project B', async () => {
    await assertSucceeds(fs('clientA').doc('projects/projA').get());
    await assertFails(fs('clientA').doc('projects/projB').get());
    await assertSucceeds(fs('clientA').doc('tasks/taskA').get());
    await assertFails(fs('clientA').doc('tasks/taskB').get());
    await assertSucceeds(fs('clientA').doc('projects/projA/draws/drawA').get());
    await assertFails(fs('clientA').doc('projects/projB/draws/drawB').get());
    await assertFails(fs('clientA').doc('documents/docB').get());
    await assertFails(fs('clientA').doc('schedules/projB').get());
  });
  test('Designer-A is scoped to Project A', async () => {
    await assertSucceeds(fs('designerA').doc('projects/projA/rooms/roomA').get());
    await assertFails(fs('designerA').doc('projects/projB/rooms/roomB').get());
    await assertSucceeds(fs('designerA').doc('tasks/taskA').get());
    await assertFails(fs('designerA').doc('tasks/taskB').get());
    await assertFails(fs('designerA').doc('projects/projB/draws/drawB').get());
    await assertFails(fs('designerA').collection('tasks').where('assigneeRole', '==', 'designer').get());
    await assertSucceeds(
      fs('designerA').collection('tasks').where('projectId', '==', 'projA').where('assigneeRole', '==', 'designer').get(),
    );
  });
  test('Sub-A is scoped to Project A and their own work', async () => {
    await assertSucceeds(fs('subA').doc('projects/projA/rfis/rfiA').get());
    await assertFails(fs('subA').doc('projects/projB/rfis/rfiB').get());
    await assertFails(fs('subA').doc('tasks/taskB').get());
    await assertSucceeds(fs('subA').doc('tasks/taskSubA').get());
    await assertFails(fs('subB').doc('schedules/projA').get());
    await assertFails(fs('subB').doc('projects/projA/bidPackages/pkgA').get());
    await assertFails(fs('subB').collection('safetyForms').add({ projectId: 'projA', formType: 'jha' }));
  });
});

// ── P0 #5: Storage ────────────────────────────────────────────────────────
describe('storage isolation', () => {
  const read = (who: Who, path: string) => st(who).ref(path).getMetadata();
  // UploadTask is thenable but not a Promise — .then() yields a real one.
  const write = (who: Who, path: string) => st(who).ref(path).put(BYTES).then((snap) => snap);

  test('bids: owning sub + project staff only', async () => {
    await assertSucceeds(read('subA', `bids/projA/${UID.subA}/quote-1-a.pdf`));
    await assertFails(read('subA', `bids/projA/${UID.subB}/quote-1-b.pdf`));
    await assertFails(read('clientA', `bids/projA/${UID.subA}/quote-1-a.pdf`));
    await assertFails(read('designerA', `bids/projA/${UID.subA}/quote-1-a.pdf`));
    await assertFails(read('pmB', `bids/projA/${UID.subA}/quote-1-a.pdf`));
    await assertSucceeds(read('pmA', `bids/projA/${UID.subA}/quote-1-a.pdf`));
    await assertSucceeds(read('gc', `bids/projA/${UID.subB}/quote-1-b.pdf`));
  });
  test('bids: a sub writes only under their own uid', async () => {
    await assertSucceeds(write('subA', `bids/projA/${UID.subA}/quote-2-a.pdf`));
    await assertFails(write('subA', `bids/projA/${UID.subB}/quote-2-b.pdf`));
    await assertFails(write('clientA', `bids/projA/${UID.clientA}/x.pdf`));
  });
  test('project files: homeowner reads own project only, never bid pricing', async () => {
    await assertSucceeds(read('clientA', 'projects/projA/plans/plan-a.pdf'));
    await assertFails(read('clientA', 'projects/projB/plans/plan-b.pdf'));
    await assertFails(read('clientA', 'projects/projA/bid-submissions/bid-1.pdf'));
    await assertFails(write('clientA', 'projects/projA/plans/client-upload.pdf'));
    await assertSucceeds(write('clientA', 'projects/projA/recommendationPhotos/rec-1.jpg'));
  });
  test('project files: subs/designers scoped to assigned projects; sensitive folders staff-only', async () => {
    await assertSucceeds(read('subA', 'projects/projA/plans/plan-a.pdf'));
    await assertFails(read('subA', 'projects/projB/plans/plan-b.pdf'));
    await assertFails(read('subA', 'projects/projA/bid-submissions/bid-1.pdf'));
    await assertSucceeds(read('designerA', 'projects/projA/plans/plan-a.pdf'));
    await assertFails(write('subA', 'projects/projA/plans/sub-upload.pdf'));
    await assertSucceeds(write('subA', 'projects/projA/rfis/rfi-photo.jpg'));
  });
  test('project files: PM scoped to assigned projects', async () => {
    await assertSucceeds(read('pmA', 'projects/projA/plans/plan-a.pdf'));
    await assertFails(read('pmB', 'projects/projA/plans/plan-a.pdf'));
    await assertFails(write('pmB', 'projects/projA/plans/pm-b.pdf'));
  });
  test('legacy fallbacks are closed', async () => {
    await assertFails(read('subA', 'bills/2026-12/bill-1.pdf'));
    await assertFails(read('pmA', 'bills/2026-12/bill-1.pdf'));
    await assertSucceeds(read('gc', 'bills/2026-12/bill-1.pdf'));
    await assertFails(read('subB', 'communications/thread1/file-1.pdf'));
    await assertSucceeds(read('clientA', 'communications/thread1/file-1.pdf'));
    await assertFails(read('subB', 'site-logs/projA/logA/entry1.jpg'));
    await assertSucceeds(read('clientA', 'site-logs/projA/logA/entry1.jpg'));
  });

  // ── P0 round 2 / P1 ────────────────────────────────────────────────────
  const writeMeta = (who: Who, path: string, uploaderUid: string, authTime = FRESH_AUTH_TIME) =>
    as(who, authTime).storage().ref(path)
      .put(BYTES, { customMetadata: { uploaderUid } })
      .then((snap) => snap);

  test('P1: session cutoff applies to storage (pre-cutoff session denied)', async () => {
    const stale = as('gc', CUTOFF - 60).storage();
    await assertFails(stale.ref('projects/projA/plans/plan-a.pdf').getMetadata());
    await assertFails(stale.ref('projects/projA/plans/stale.pdf').put(BYTES).then((s) => s));
    await assertSucceeds(read('gc', 'projects/projA/plans/plan-a.pdf'));
  });
  test('P1: uploaderUid must equal the writer (no spoofing)', async () => {
    await assertSucceeds(writeMeta('subA', 'projects/projA/compliance/contact-sub-a/coi-1.pdf', UID.subA));
    await assertFails(writeMeta('subA', 'projects/projA/compliance/contact-sub-a/coi-2.pdf', UID.subB));
    await assertFails(writeMeta('subA', 'projects/projA/sub-invoices/inv-1.pdf', UID.gc));
    await assertFails(writeMeta('gc', 'projects/projA/plans/staff-spoof.pdf', UID.subA));
    await assertFails(writeMeta('subA', `subTakeoffs/t1/plan.pdf`, UID.subB));
    await assertSucceeds(writeMeta('subA', `subTakeoffs/t2/plan.pdf`, UID.subA));
  });
  test('P1: pre-cutoff session is denied even with a correct uploaderUid', async () => {
    const stale = CUTOFF - 60;
    await assertFails(writeMeta('subA', 'projects/projA/compliance/contact-sub-a/coi-stale.pdf', UID.subA, stale));
    await assertFails(writeMeta('subA', `bids/projA/${UID.subA}/quote-stale.pdf`, UID.subA, stale));
    await assertFails(writeMeta('gc', 'bills/2026-12/bill-stale.pdf', UID.gc, stale));
    await assertFails(as('subA', stale).storage().ref(`bids/projA/${UID.subA}/quote-1-a.pdf`).getMetadata());
    // same writes with a fresh session pass
    await assertSucceeds(writeMeta('subA', 'projects/projA/compliance/contact-sub-a/coi-fresh.pdf', UID.subA));
    await assertSucceeds(writeMeta('gc', 'bills/2026-12/bill-fresh.pdf', UID.gc));
  });
  test('P1: uploaderUid bound on bids / bills / site-logs / project staff paths', async () => {
    // own uid → allowed
    await assertSucceeds(writeMeta('subA', `bids/projA/${UID.subA}/quote-own.pdf`, UID.subA));
    await assertSucceeds(writeMeta('gc', 'projects/projA/plans/staff-own.pdf', UID.gc));
    await assertSucceeds(writeMeta('pmA', 'projects/projA/plans/pm-own.pdf', UID.pmA));
    await assertSucceeds(writeMeta('clientA', 'site-logs/projA/logA/client-own.jpg', UID.clientA));
    // someone else's uid → denied, even on a path the writer may otherwise write
    await assertFails(writeMeta('subA', `bids/projA/${UID.subA}/quote-spoof.pdf`, UID.gc));
    await assertFails(writeMeta('gc', 'bills/2026-12/bill-spoof.pdf', UID.admin));
    await assertFails(writeMeta('pmA', 'projects/projA/plans/pm-spoof.pdf', UID.pmB));
    await assertFails(writeMeta('clientA', 'site-logs/projA/logA/client-spoof.jpg', UID.subA));
    await assertFails(writeMeta('designerA', 'projects/projA/rfis/des-spoof.jpg', UID.subA));
    await assertSucceeds(writeMeta('designerA', 'projects/projA/rfis/des-own.jpg', UID.designerA));
  });
});

// ── P0-1 (round 2): PM project-root update allowlist ─────────────────────
// Uses its own project doc (projP) so membership/financial edits here can't
// disturb the projA/projB fixtures above. Field list mirrors
// PM_PROJECT_UPDATE_FIELDS (functions/src/middleware/projectScope.ts);
// parity is pinned by functions/src/__tests__/p0Routes.test.ts.
describe('P0-1 projects update — PM field allowlist', () => {
  const P = 'projects/projP';
  const MEMBERS = [UID.pmA, UID.designerA, UID.subA];
  beforeAll(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await ctx.firestore().doc(P).set({
        name: 'Project P',
        status: 'planning',
        assignedUserIds: MEMBERS,
        assignedDesignerId: UID.designerA,
        clientIds: ['contact-client-a'],
        salesClientId: 'clientDocA',
        designerContactId: 'c-designer-p',
        estimatedBudget: 900000,
        contractAmount: 950000,
        createdBy: UID.gc,
      });
    });
  });

  test('PM-A (assigned) may change operational fields', async () => {
    await assertSucceeds(fs('pmA').doc(P).update({ name: 'Project P (PM edit)', status: 'active', progress: 10 }));
    await assertSucceeds(fs('pmA').doc(P).update({ currentPhase: 'framing', scheduleSignedOff: true, updatedBy: UID.pmA }));
  });

  const DENIED: Record<string, unknown> = {
    // membership
    assignedUserIds: [...MEMBERS, UID.pmB],
    team: [UID.pmB],
    assignedProjectManager: UID.pmB,
    projectManagerId: UID.pmB,
    assignedDesignerId: 'iso-other-designer',
    // client linkage
    clientIds: ['contact-client-b'],
    clientId: 'contact-client-b',
    clientUid: UID.clientB,
    salesClientId: 'clientDocB',
    // designer of record
    designerChoice: 'other',
    designerContactId: 'c-designer-x',
    // financial
    estimatedBudget: 1,
    contractAmount: 1,
    budget: 1,
    actualCost: 1,
    allowances: [],
    // ownership
    createdBy: UID.pmA,
  };
  test.each(Object.keys(DENIED))('PM-A cannot change %s', async (field) => {
    await assertFails(fs('pmA').doc(P).update({ [field]: DENIED[field] }));
    // bundling it with an allowed field doesn't help
    await assertFails(fs('pmA').doc(P).update({ name: 'bundle', [field]: DENIED[field] }));
  });

  test('PM-A echoing UNCHANGED GC-only fields passes (diff().affectedKeys)', async () => {
    await assertSucceeds(fs('pmA').doc(P).update({
      name: 'Project P (echo)',
      assignedUserIds: MEMBERS,
      clientIds: ['contact-client-a'],
      estimatedBudget: 900000,
    }));
  });

  test('PM-B (not assigned) cannot change even an allowed field', async () => {
    await assertFails(fs('pmB').doc(P).update({ name: 'hijack' }));
  });

  test('client / designer / sub cannot change allowed or denied fields', async () => {
    for (const who of ['clientA', 'designerA', 'subA'] as Who[]) {
      await assertFails(fs(who).doc(P).update({ name: `by ${who}` }));
      await assertFails(fs(who).doc(P).update({ assignedUserIds: [...MEMBERS, UID[who]] }));
    }
  });

  test('admin / GC may change membership, client, designer, and financial fields', async () => {
    await assertSucceeds(fs('gc').doc(P).update({ estimatedBudget: 910000, contractAmount: 960000 }));
    await assertSucceeds(fs('admin').doc(P).update({ designerContactId: 'c-designer-p2', salesClientId: 'clientDocA' }));
    // keeps PM-A assigned so test order doesn't matter
    await assertSucceeds(fs('gc').doc(P).update({ assignedUserIds: [...MEMBERS, UID.pmB] }));
  });
});

// ── P0 round 2 / P1: residual staff-global collections — PM write scope ──
describe('P1 residual collections', () => {
  beforeAll(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc('decisions/decB').set({ projectId: 'projB', title: 'B', createdBy: UID.gc, visibility: 'internal' });
      await db.doc('actionItems/aiB').set({ projectId: 'projB', title: 'B', createdBy: UID.gc, status: 'open' });
      await db.doc('actionItems/aiLead').set({ clientId: 'lead-1', title: 'lead', createdBy: UID.gc, status: 'open' });
      await db.doc('timesheets/tsB').set({ projectId: 'projB', userId: 'someone-else', hours: 4 });
      await db.doc('timesheets/tsOwnB').set({ projectId: 'projB', userId: UID.pmA, hours: 2 });
      await db.doc('projectReviews/revB').set({ projectId: 'projB', clientUid: UID.clientB, status: 'pending' });
    });
  });

  test('PM creates decisions/action items only on assigned projects (round 3: never unscoped)', async () => {
    await assertSucceeds(fs('pmA').collection('decisions').add({ projectId: 'projA', title: 'ok', createdBy: UID.pmA }));
    await assertFails(fs('pmA').collection('decisions').add({ projectId: 'projB', title: 'x', createdBy: UID.pmA }));
    // P0 round 3 (Blocker 2): a PM may no longer write an unscoped (lead/client-keyed) doc
    await assertFails(fs('pmA').collection('actionItems').add({ clientId: 'lead-1', title: 'lead', createdBy: UID.pmA }));
    await assertFails(fs('pmA').collection('actionItems').add({ projectId: 'projB', title: 'x', createdBy: UID.pmA }));
    await assertSucceeds(fs('gc').collection('decisions').add({ projectId: 'projB', title: 'gc', createdBy: UID.gc }));
    await assertSucceeds(fs('gc').collection('actionItems').add({ clientId: 'lead-1', title: 'gc lead', createdBy: UID.gc }));
  });
  test('PM updates only on assigned projects; reads are scoped too (round 3)', async () => {
    await assertFails(fs('pmA').doc('actionItems/aiB').update({ status: 'done' }));
    await assertFails(fs('pmA').doc('actionItems/aiLead').update({ status: 'done' }));
    await assertFails(fs('pmA').doc('decisions/decB').update({ title: 'y' }));
    await assertFails(fs('pmA').doc('decisions/decB').get());
    await assertFails(fs('pmA').doc('projectReviews/revB').update({ status: 'approved' }));
    await assertSucceeds(fs('gc').doc('projectReviews/revB').update({ status: 'approved' }));
  });
  test('timesheets: PM reads others only on assigned projects; own always', async () => {
    await assertFails(fs('pmA').doc('timesheets/tsB').get());
    await assertSucceeds(fs('pmA').doc('timesheets/tsOwnB').get());
    await assertSucceeds(fs('pmA').collection('timesheets').where('userId', '==', UID.pmA).get());
    await assertSucceeds(fs('gc').doc('timesheets/tsB').get());
  });
});

// ── P0 round 3 ────────────────────────────────────────────────────────────
// Blocker 1: no direct PM read of the project root doc (financials, client
// contact info, membership internals live there; rules cannot field-filter).
// PMs get the operational allowlist via the API (functions route tests:
// functions/src/__tests__/p0Round3Routes.test.ts).
// Blocker 2: communications (+messages, extractions), actionItems,
// decisions, projectReviews, clientActivity, commsLog are PM-scoped to
// assigned projects for read AND write; unscoped docs are GC/admin only;
// lots are GC/admin only.
describe('P0 round 3 — PM project root + comms collections', () => {
  beforeAll(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc('projects/projA').update({ estimatedBudget: 2700000, clientEmail: 'a@private.test' });
      const thread = (extra: Record<string, unknown>) => ({ visibility: 'internal', memberUids: [], createdBy: UID.gc, ...extra });
      await db.doc('communications/r3ProjA').set(thread({ subjectRef: { type: 'project', id: 'projA' } }));
      await db.doc('communications/r3ProjB').set(thread({ subjectRef: { type: 'project', id: 'projB' } }));
      await db.doc('communications/r3Field').set(thread({ projectId: 'projA', subjectRef: { type: 'client', id: 'c-1' } }));
      // unscoped lead thread that even LISTS PM-A as a member
      await db.doc('communications/r3Lead').set(thread({ subjectRef: { type: 'lead', id: 'lead-1' }, memberUids: [UID.pmA], visibility: 'restricted' }));
      for (const t of ['r3ProjA', 'r3ProjB', 'r3Lead']) {
        await db.doc(`communications/${t}/messages/m1`).set({ authorUid: UID.gc, text: 'hi', source: 'human' });
        await db.doc(`communications/${t}/extractions/x1`).set({ status: 'pending' });
      }
      await db.doc('communications/thread1/messages/m1').set({ authorUid: UID.clientA, text: 'hello', source: 'human' });
      await db.doc('actionItems/r3A').set({ projectId: 'projA', title: 'A', createdBy: UID.gc, status: 'open' });
      await db.doc('actionItems/r3B').set({ projectId: 'projB', title: 'B', createdBy: UID.gc, status: 'open' });
      await db.doc('actionItems/r3None').set({ clientId: 'lead-1', title: 'lead', createdBy: UID.gc, status: 'open' });
      await db.doc('decisions/r3A').set({ projectId: 'projA', title: 'A', visibility: 'internal', createdBy: UID.gc });
      await db.doc('decisions/r3B').set({ projectId: 'projB', title: 'B', visibility: 'internal', createdBy: UID.gc });
      await db.doc('decisions/r3None').set({ title: 'none', visibility: 'internal', createdBy: UID.gc });
      await db.doc('projectReviews/r3A').set({ projectId: 'projA', clientUid: UID.clientA, status: 'pending' });
      await db.doc('projectReviews/r3B').set({ projectId: 'projB', clientUid: UID.clientB, status: 'pending' });
      await db.doc('projectReviews/r3None').set({ clientUid: UID.clientB, status: 'pending' });
      await db.doc('clientActivity/r3None').set({ uid: UID.clientA, type: 'view' });
      await db.doc('clientActivity/r3A').set({ uid: UID.clientA, type: 'view', projectId: 'projA' });
      await db.doc('commsLog/r3A').set({ projectId: 'projA', summary: 'A call' });
      await db.doc('commsLog/r3B').set({ projectId: 'projB', summary: 'B call' });
      await db.doc('commsLog/r3None').set({ summary: 'lead call' });
      await db.doc('lots/r3Lot').set({ name: 'Lot 7', askingPrice: 400000 });
    });
  });

  // Blocker 1
  test('PM-A / PM-B cannot read the project root doc directly (single get or list)', async () => {
    await assertFails(fs('pmA').doc('projects/projA').get());
    await assertFails(fs('pmB').doc('projects/projB').get());
    await assertFails(fs('pmB').doc('projects/projA').get());
    await assertFails(fs('pmA').collection('projects').where('assignedUserIds', 'array-contains', UID.pmA).get());
  });
  test('admin/GC and assigned client/designer/sub reads are unchanged (not widened)', async () => {
    await assertSucceeds(fs('gc').doc('projects/projA').get());
    await assertSucceeds(fs('admin').collection('projects').get());
    await assertSucceeds(fs('clientA').doc('projects/projA').get());
    await assertSucceeds(fs('designerA').doc('projects/projA').get());
    await assertSucceeds(fs('subA').doc('projects/projA').get());
    await assertFails(fs('subA').doc('projects/projB').get());
    await assertFails(fs('designerA').doc('projects/projB').get());
  });
  test('PM-A keeps project subcollections and the operational update allowlist', async () => {
    await assertSucceeds(fs('pmA').doc('projects/projA/rooms/roomA').get());
    await assertSucceeds(fs('pmA').doc('projects/projA').update({ notes: 'PM note (round 3)' }));
    await assertFails(fs('pmA').doc('projects/projA').update({ estimatedBudget: 1 }));
  });

  // Blocker 2 — communications
  test('comm threads: PM-A reads only assigned-project threads; unscoped threads GC-only', async () => {
    await assertSucceeds(fs('pmA').doc('communications/r3ProjA').get());
    await assertSucceeds(fs('pmA').doc('communications/r3Field').get());
    await assertFails(fs('pmA').doc('communications/r3ProjB').get());
    await assertFails(fs('pmA').doc('communications/r3Lead').get()); // member, but unscoped
    await assertFails(fs('pmA').doc('communications/thread1').get());
    await assertFails(fs('pmB').doc('communications/r3ProjA').get());
    await assertFails(fs('pmA').collection('communications').get()); // unfiltered inbox
    for (const t of ['r3ProjA', 'r3ProjB', 'r3Lead', 'thread1']) {
      await assertSucceeds(fs('gc').doc(`communications/${t}`).get());
    }
    await assertSucceeds(fs('gc').collection('communications').get());
  });
  test('comm threads: portal member access preserved', async () => {
    await assertSucceeds(fs('clientA').doc('communications/thread1').get());
    await assertSucceeds(fs('clientA').doc('communications/thread1/messages/m1').get());
    await assertSucceeds(fs('clientA').collection('communications/thread1/messages').add({
      authorUid: UID.clientA, text: 'still works', source: 'human',
    }));
    await assertFails(fs('clientA').doc('communications/r3ProjA').get());
    await assertFails(fs('subB').doc('communications/thread1').get());
  });
  test('comm messages + extractions: PM scoped to assigned projects', async () => {
    await assertSucceeds(fs('pmA').doc('communications/r3ProjA/messages/m1').get());
    await assertFails(fs('pmA').doc('communications/r3ProjB/messages/m1').get());
    await assertFails(fs('pmA').doc('communications/r3Lead/messages/m1').get());
    await assertSucceeds(fs('pmA').collection('communications/r3ProjA/messages').add({ authorUid: UID.pmA, text: 'ok', source: 'human' }));
    await assertFails(fs('pmA').collection('communications/r3ProjB/messages').add({ authorUid: UID.pmA, text: 'x', source: 'human' }));
    await assertFails(fs('pmA').collection('communications/r3Lead/messages').add({ authorUid: UID.pmA, text: 'x', source: 'human' }));
    await assertFails(fs('pmA').doc('communications/r3ProjB/messages/m1').update({ text: 'edit' }));
    await assertSucceeds(fs('pmA').doc('communications/r3ProjA/extractions/x1').get());
    await assertFails(fs('pmA').doc('communications/r3ProjB/extractions/x1').get());
    await assertFails(fs('pmA').doc('communications/r3Lead/extractions/x1').get());
    await assertFails(fs('pmA').doc('communications/r3ProjB/extractions/x1').update({ status: 'dismissed' }));
    await assertSucceeds(fs('gc').doc('communications/r3Lead/extractions/x1').get());
  });
  test('comm threads: PM create/update only on assigned projects; cannot move a thread', async () => {
    const mk = (who: Who, subjectRef: Record<string, string>, visibility = 'internal') =>
      fs(who).collection('communications').add({ subjectRef, visibility, memberUids: [UID[who]], createdBy: UID[who] });
    await assertSucceeds(mk('pmA', { type: 'project', id: 'projA' }));
    await assertFails(mk('pmA', { type: 'project', id: 'projB' }));
    await assertFails(mk('pmA', { type: 'lead', id: 'lead-9' }));
    await assertFails(mk('pmA', { type: 'lead', id: 'lead-9' }, 'client')); // no member-branch backdoor
    await assertSucceeds(mk('gc', { type: 'lead', id: 'lead-9' }));
    await assertSucceeds(fs('pmA').doc('communications/r3ProjA').update({ title: 'renamed' }));
    await assertFails(fs('pmA').doc('communications/r3ProjB').update({ title: 'hijack' }));
    await assertFails(fs('pmA').doc('communications/r3Lead').update({ lastMessageText: 'x' }));
    await assertFails(fs('pmA').doc('communications/r3ProjA').update({ subjectRef: { type: 'project', id: 'projB' } }));
  });

  // Blocker 2 — projectId-keyed staff collections
  test('actionItems / decisions / projectReviews: PM read scoped, unscoped GC-only', async () => {
    for (const coll of ['actionItems', 'decisions', 'projectReviews']) {
      await assertSucceeds(fs('pmA').doc(`${coll}/r3A`).get());
      await assertFails(fs('pmA').doc(`${coll}/r3B`).get());
      await assertFails(fs('pmA').doc(`${coll}/r3None`).get());
      await assertFails(fs('pmB').doc(`${coll}/r3A`).get());
      await assertFails(fs('pmA').collection(coll).get());
      await assertSucceeds(fs('pmA').collection(coll).where('projectId', '==', 'projA').get());
      for (const id of ['r3A', 'r3B', 'r3None']) await assertSucceeds(fs('gc').doc(`${coll}/${id}`).get());
    }
    // the submitting homeowner still reads their own review
    await assertSucceeds(fs('clientA').doc('projectReviews/r3A').get());
  });
  test('actionItems / decisions / projectReviews: PM writes scoped, never unscoped or cross-project', async () => {
    await assertSucceeds(fs('pmA').doc('actionItems/r3A').update({ status: 'done' }));
    await assertFails(fs('pmA').doc('actionItems/r3None').update({ status: 'done' }));
    await assertFails(fs('pmA').doc('actionItems/r3A').update({ projectId: 'projB' }));
    await assertFails(fs('pmA').doc('actionItems/r3A').update({ projectId: '' }));
    await assertFails(fs('pmA').collection('actionItems').add({ projectId: '', title: 'x', createdBy: UID.pmA }));
    await assertFails(fs('pmA').collection('actionItems').add({ projectId: null, title: 'x', createdBy: UID.pmA }));
    await assertFails(fs('pmA').collection('decisions').add({ title: 'x', createdBy: UID.pmA }));
    await assertFails(fs('pmA').doc('decisions/r3None').update({ title: 'y' }));
    await assertFails(fs('pmA').doc('projectReviews/r3None').update({ status: 'approved' }));
    await assertSucceeds(fs('pmA').doc('projectReviews/r3A').update({ status: 'approved' }));
    await assertSucceeds(fs('gc').doc('actionItems/r3None').update({ status: 'done' }));
  });
  test('clientActivity: unscoped events GC-only; PM only with an assigned projectId', async () => {
    await assertFails(fs('pmA').doc('clientActivity/r3None').get());
    await assertFails(fs('pmB').doc('clientActivity/r3A').get());
    await assertSucceeds(fs('pmA').doc('clientActivity/r3A').get());
    await assertSucceeds(fs('gc').doc('clientActivity/r3None').get());
    await assertFails(fs('pmA').collection('clientActivity').where('uid', '==', UID.clientA).get());
  });
  test('commsLog: PM read/write scoped; unscoped + unfiltered list GC-only', async () => {
    await assertSucceeds(fs('pmA').doc('commsLog/r3A').get());
    await assertFails(fs('pmA').doc('commsLog/r3B').get());
    await assertFails(fs('pmA').doc('commsLog/r3None').get());
    await assertFails(fs('pmA').collection('commsLog').get());
    await assertSucceeds(fs('pmA').collection('commsLog').add({ projectId: 'projA', summary: 'ok' }));
    await assertFails(fs('pmA').collection('commsLog').add({ projectId: 'projB', summary: 'x' }));
    await assertFails(fs('pmA').collection('commsLog').add({ summary: 'unscoped' }));
    await assertFails(fs('pmA').doc('commsLog/r3A').update({ projectId: 'projB' }));
    await assertFails(fs('pmA').doc('commsLog/r3None').delete());
    await assertSucceeds(fs('gc').collection('commsLog').get());
    await assertSucceeds(fs('gc').collection('commsLog').add({ summary: 'gc unscoped' }));
  });
  test('lots: GC/admin only — no PM, client, designer or sub', async () => {
    for (const who of ['pmA', 'pmB', 'clientA', 'designerA', 'subA'] as Who[]) {
      await assertFails(fs(who).doc('lots/r3Lot').get());
      await assertFails(fs(who).collection('lots').add({ name: `by ${who}` }));
      await assertFails(fs(who).doc('lots/r3Lot').update({ askingPrice: 1 }));
    }
    await assertSucceeds(fs('gc').doc('lots/r3Lot').get());
    await assertSucceeds(fs('admin').doc('lots/r3Lot').update({ askingPrice: 410000 }));
    await assertSucceeds(fs('gc').collection('lots').add({ name: 'Lot 8' }));
  });
  test('session cutoff still applies to the new branches', async () => {
    await assertFails(as('gc', CUTOFF - 60).firestore().doc('lots/r3Lot').get());
    await assertFails(as('pmA', CUTOFF - 60).firestore().doc('commsLog/r3A').get());
  });
});

// ── P0 round 4 (ChatGPT round-3 HOLD blockers A + C + commProjectId) ──────
describe('P0 round 4', () => {
  const INVITEE_EMAIL = `${UID.subA}@skyelineos.test`; // matches as('subA') token email

  beforeAll(async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      // Blocker A — an outstanding invite naming subA's email
      await db.doc('portalInvites/r4Inv').set({
        token: 'r4tok000000000000000001', contactId: 'c-r4', email: INVITEE_EMAIL,
        role: 'sub', status: 'pending', expiresAt: '2099-01-01T00:00:00.000Z',
      });
      // commProjectId agreement
      const thread = (extra: Record<string, unknown>) => ({ visibility: 'internal', memberUids: [], createdBy: UID.gc, ...extra });
      await db.doc('communications/r4Match').set(thread({ projectId: 'projA', subjectRef: { type: 'project', id: 'projA' } }));
      await db.doc('communications/r4Mismatch').set(thread({ projectId: 'projA', subjectRef: { type: 'project', id: 'projB' } }));
      await db.doc('communications/r4BadPid').set(thread({ projectId: 42, subjectRef: { type: 'project', id: 'projA' } }));
      // Round 5 — a selection awaiting the homeowner on projA
      await db.doc('projects/projA/selections/selR5').set({
        room: 'Kitchen', area: 'Backsplash', category: 'Tile',
        allowanceAmount: 1000, locked: false, clientApprovalStatus: 'Checking w/ Client',
        items: [{ id: 'i1', status: 'proposed', totalCost: 2500 }],
      });
      // Internal split (Dec 16 2026): vendor money in internal/data only;
      // the main doc is inSsot (a sub used to read it whole).
      await db.doc('projects/projA/selections/selInternal').set({
        room: 'Bath', category: 'Vanity', allowanceAmount: 3000,
        locked: false, inSsot: true,
      });
      await db.doc('projects/projA/selections/selInternal/internal/data').set({
        bids: [{ vendorName: 'VendorCo', vendorEmail: 'v@example.com', amount: 4200 }],
        actualCost: 4200, costSignoff: { by: UID.gc },
      });
      await db.doc('projects/projA/selections/selPurchase').set({
        room: 'Kitchen', category: 'Tile', locked: false, vendor: 'TileCo',
        selectedAmount: 1000, pipelineStatus: 'approved',
        purchaseAuthorization: 'not_authorized',
      });
      await db.doc('projects/projA/selections/selAuthorized').set({
        room: 'Kitchen', category: 'Paint', locked: false, vendor: 'PaintCo',
        selectedAmount: 500, pipelineStatus: 'approved',
        purchaseAuthorization: 'authorized', purchaseAuthorizedBy: 'server',
        purchaseAuthorizedAt: '2026-12-20T00:00:00Z',
      });
      await db.doc('projects/projA/selections/selLocked').set({
        room: 'Kitchen', category: 'Cabinets', locked: true,
      });
      await db.doc('projects/projA/selections/selLocked/internal/data').set({
        bids: [], costSignoff: { by: UID.gc },
      });
      for (const t of ['r4Match', 'r4Mismatch', 'r4BadPid']) {
        await db.doc(`communications/${t}/messages/m1`).set({ authorUid: UID.gc, text: 'hi', source: 'human' });
      }
    });
  });

  // Blocker A — portalInvites is no longer world-readable
  test('portalInvites: anonymous get AND list are denied', async () => {
    const anon = env.unauthenticatedContext().firestore();
    await assertFails(anon.doc('portalInvites/r4Inv').get());
    await assertFails(anon.collection('portalInvites').get());
    await assertFails(anon.collection('portalInvites').where('token', '==', 'r4tok000000000000000001').get());
  });
  test('portalInvites: signed-in non-GC (client, sub — even the invitee — designer, PM) cannot get or list', async () => {
    for (const who of ['clientA', 'subA', 'subB', 'designerA', 'pmA', 'pmB'] as Who[]) {
      await assertFails(fs(who).doc('portalInvites/r4Inv').get());
      await assertFails(fs(who).collection('portalInvites').get());
      await assertFails(fs(who).collection('portalInvites').where('token', '==', 'r4tok000000000000000001').get());
    }
  });
  test('portalInvites: GC/admin read + manage; the invitee self-consume branch is gone', async () => {
    await assertSucceeds(fs('gc').doc('portalInvites/r4Inv').get());
    await assertSucceeds(fs('admin').collection('portalInvites').get());
    // invitee (email matches) can no longer flip their own invite to 'used'
    await assertFails(fs('subA').doc('portalInvites/r4Inv').update({ status: 'used', claimedByUid: UID.subA }));
    await assertFails(fs('clientA').collection('portalInvites').add({ token: 'x', email: 'x@y.z', status: 'pending' }));
    await assertSucceeds(fs('gc').collection('portalInvites').add({ token: 'r4tok-gc-created-000001', email: 'n@y.z', status: 'pending' }));
    await assertSucceeds(fs('gc').doc('portalInvites/r4Inv').update({ status: 'revoked' }));
  });

  // Blocker C (round 5) — direct client CO creation is DENIED entirely;
  // the server approve route is the only homeowner path to a CO.
  const validCo = (over: Record<string, unknown> = {}) => ({
    projectId: 'projA',
    title: 'Selection Overage — Kitchen',
    description: 'over allowance',
    amount: 1500,
    status: 'pending',
    sourceSelectionId: 'selA',
    initiatedBy: 'contact-client-a',
    clientId: 'contact-client-a',
    ...over,
  });
  test('changeOrders: owning client CANNOT create even the old selection-overage shape', async () => {
    await assertFails(fs('clientA').collection('changeOrders').add(validCo()));
    await assertFails(fs('clientA').collection('changeOrders').add(validCo({ amount: 10000000 })));
    await assertFails(fs('clientA').collection('changeOrders').add(validCo({ origin: 'server' })));
    await assertFails(fs('clientB').collection('changeOrders').add(validCo({ projectId: 'projB' })));
  });
  test('changeOrders: sub / designer / PM cannot create; GC/admin unchanged', async () => {
    for (const who of ['subA', 'designerA', 'pmA'] as Who[]) {
      await assertFails(fs(who).collection('changeOrders').add(validCo()));
    }
    await assertSucceeds(fs('gc').collection('changeOrders').add({ projectId: 'projB', title: 'GC CO', amount: 10, status: 'pending', origin: 'gc' }));
    await assertSucceeds(fs('admin').collection('changeOrders').add({ projectId: 'projA', title: 'Admin CO', amount: 10, status: 'pending', origin: 'gc' }));
  });
  // Round 6 — GC decisions only via server endpoint; direct status/amount
  // updates denied even for GC/admin, non-decision edits still allowed.
  test('changeOrders: GC cannot direct-update status/amount/origin; title edit ok', async () => {
    const co = () => fs('gc').doc('changeOrders/coA');
    await assertFails(co().update({ status: 'approved' }));
    await assertFails(co().update({ status: 'voided' }));
    await assertFails(co().update({ amount: 1 }));
    await assertFails(co().update({ origin: 'server' }));
    await assertFails(co().update({ decidedBy: UID.gc }));
    await assertFails(fs('admin').doc('changeOrders/coA').update({ status: 'declined' }));
    // Round 7: contractAmountApplied is server-only
    await assertFails(co().update({ contractAmountApplied: true }));
    await assertFails(fs('gc').collection('changeOrders').add(
      { projectId: 'projA', title: 'Spoofed marker', amount: 10, status: 'pending', origin: 'gc', contractAmountApplied: true }));
    await assertFails(fs('gc').collection('changeOrders').add(
      { projectId: 'projA', title: 'Spoofed source', amount: 10, status: 'pending', origin: 'gc', sourceSelectionId: 'selR5' }));
    await assertSucceeds(co().update({ title: 'CO A renamed' }));
  });
  // Round 5 — direct client selection updates are field-restricted
  test('selections: client cannot approve / change allowance / lock / items directly', async () => {
    const sel = () => fs('clientA').doc('projects/projA/selections/selR5');
    await assertFails(sel().update({ clientApprovalStatus: 'Approved' }));
    await assertFails(sel().update({ allowanceAmount: 999999 }));
    await assertFails(sel().update({ locked: true }));
    await assertFails(sel().update({ items: [] }));
    await assertFails(sel().update({ status: 'approved' }));
    await assertFails(sel().update({ clientPreference: { optionId: 'x' }, allowanceAmount: 5 }));
    await assertFails(sel().update({ lifecycle: 'GC-Approved' }));
  });
  test('selections: client preference + needs-more-time still work; other client denied', async () => {
    await assertSucceeds(fs('clientA').doc('projects/projA/selections/selR5')
      .update({ clientPreference: { optionId: null, note: 'love it' }, lifecycle: 'Client-Reviewing' }));
    await assertSucceeds(fs('clientA').doc('projects/projA/selections/selR5')
      .update({ clientNeedsMoreTime: true }));
    await assertFails(fs('clientB').doc('projects/projA/selections/selR5')
      .update({ clientNeedsMoreTime: true }));
  });
  // Internal split: vendor money is staff/designer-only; subs lose direct reads
  test('selections internal: client + sub cannot read/write internal/data; staff + assigned designer can', async () => {
    const internal = (who: Who) =>
      fs(who).doc('projects/projA/selections/selInternal/internal/data');
    for (const who of ['clientA', 'clientB', 'subA', 'subB', 'pmB'] as Who[]) {
      await assertFails(internal(who).get());
      await assertFails(internal(who).set({ bids: [] }, { merge: true }));
    }
    for (const who of ['admin', 'gc', 'pmA', 'designerA'] as Who[]) {
      await assertSucceeds(internal(who).get());
    }
    await assertSucceeds(internal('gc').set({ actualCost: 4300 }, { merge: true }));
    // Designer: bid-request fields on unlocked selection OK; sign-off
    // integrity fields never; nothing on a locked selection.
    await assertSucceeds(internal('designerA').set(
      { bids: [{ vendorName: 'NewCo', amount: 0 }] }, { merge: true }));
    await assertFails(internal('designerA').set(
      { costSignoff: { by: UID.designerA } }, { merge: true }));
    await assertFails(internal('designerA').set(
      { acceptedBidId: 'b1' }, { merge: true }));
    await assertFails(fs('designerA')
      .doc('projects/projA/selections/selLocked/internal/data')
      .set({ bids: [{ vendorName: 'LateCo', amount: 0 }] }, { merge: true }));
  });
  test('selections: assigned sub has NO direct read even for inSsot rows; owning client reads main doc only', async () => {
    await assertFails(fs('subA').doc('projects/projA/selections/selInternal').get());
    await assertFails(fs('subA').collection('projects/projA/selections')
      .where('inSsot', '==', true).get());
    const snap = await fs('clientA').doc('projects/projA/selections/selInternal').get();
    expect(snap.exists).toBe(true);
    expect(snap.data()).not.toHaveProperty('bids');
    expect(snap.data()).not.toHaveProperty('actualCost');
  });

  test('selections purchase: staff cannot stamp authorized or order unauthenticated; authorized freeze holds', async () => {
    const selP = () => fs('gc').doc('projects/projA/selections/selPurchase');
    await assertFails(selP().update({ purchaseAuthorization: 'authorized' }));
    await assertFails(selP().update({ purchaseAuthorizedBy: UID.gc }));
    await assertFails(selP().update({ pipelineStatus: 'ordered' }));
    await assertFails(fs('gc').collection('projects/projA/selections')
      .add({ room: 'X', purchaseAuthorization: 'authorized' }));
    // Normal staff edit + clearing still work.
    await assertSucceeds(selP().update({ notes: 'waiting on vendor' }));
    const selA = () => fs('gc').doc('projects/projA/selections/selAuthorized');
    await assertFails(selA().update({ vendor: 'SneakyCo' }));
    await assertFails(selA().update({ selectedAmount: 9999 }));
    await assertSucceeds(selA().update({ pipelineStatus: 'ordered' }));
    // Claude NO-GO: clear + reprice + order in ONE write must fail.
    await assertFails(selA().update({
      pipelineStatus: 'ordered', purchaseAuthorization: 'not_authorized',
      purchaseAuthorizedBy: null, purchaseAuthorizedByName: null,
      purchaseAuthorizedAt: null, vendor: 'SneakyCo', selectedAmount: 1,
    }));
    await assertFails(fs('gc').collection('projects/projA/selections')
      .add({ room: 'X', pipelineStatus: 'ordered' }));
    await assertFails(selP().update({ purchaseAuthorizedByName: 'Forged Name' }));
    // Reopen clears authorization and lifts the freeze in one write.
    await assertSucceeds(selA().update({
      pipelineStatus: 'proposed', purchaseAuthorization: 'not_authorized',
      purchaseAuthorizedBy: null, purchaseAuthorizedByName: null,
      purchaseAuthorizedAt: null, vendor: 'NewCo',
    }));
    // Legacy doc with no purchaseAuthorization field: staff edits work.
    await assertSucceeds(fs('gc').doc('projects/projA/selections/selInternal')
      .update({ notes: 'legacy edit' }));
    await assertSucceeds(fs('gc').collection('projects/projA/selections')
      .add({ room: 'Legacy', category: 'Tile' }));
  });

  // commProjectId — projectId and subjectRef.id must agree
  test('comm thread with MATCHING projectId + subjectRef: assigned PM allowed', async () => {
    await assertSucceeds(fs('pmA').doc('communications/r4Match').get());
    await assertSucceeds(fs('pmA').doc('communications/r4Match/messages/m1').get());
    await assertSucceeds(fs('pmA').collection('communications/r4Match/messages').add({ authorUid: UID.pmA, text: 'ok', source: 'human' }));
    await assertFails(fs('pmB').doc('communications/r4Match').get());
  });
  test('comm thread with MISMATCHED projectId vs subjectRef: fails closed for BOTH PMs; GC only', async () => {
    for (const who of ['pmA', 'pmB'] as Who[]) {
      await assertFails(fs(who).doc('communications/r4Mismatch').get());
      await assertFails(fs(who).doc('communications/r4Mismatch/messages/m1').get());
      await assertFails(fs(who).collection('communications/r4Mismatch/messages').add({ authorUid: UID[who], text: 'x', source: 'human' }));
      await assertFails(fs(who).doc('communications/r4Mismatch').update({ title: 'x' }));
    }
    await assertSucceeds(fs('gc').doc('communications/r4Mismatch').get());
  });
  test('comm thread with a non-string projectId is unscoped (GC only)', async () => {
    await assertFails(fs('pmA').doc('communications/r4BadPid').get());
    await assertSucceeds(fs('gc').doc('communications/r4BadPid').get());
  });
  test('PM cannot CREATE a mismatched thread, nor make a matching one mismatched', async () => {
    await assertFails(fs('pmA').collection('communications').add({
      projectId: 'projA', subjectRef: { type: 'project', id: 'projB' },
      visibility: 'internal', memberUids: [UID.pmA], createdBy: UID.pmA,
    }));
    await assertSucceeds(fs('pmA').collection('communications').add({
      projectId: 'projA', subjectRef: { type: 'project', id: 'projA' },
      visibility: 'internal', memberUids: [UID.pmA], createdBy: UID.pmA,
    }));
    await assertFails(fs('pmA').doc('communications/r4Match').update({ subjectRef: { type: 'project', id: 'projB' } }));
  });
  test('session cutoff still applies to the round-4 branches', async () => {
    await assertFails(as('gc', CUTOFF - 60).firestore().doc('portalInvites/r4Inv').get());
    await assertFails(as('clientA', CUTOFF - 60).firestore().collection('changeOrders').add(validCo()));
  });

  // Wave4 facet scope
  test('wave4 channels: outsider cannot create, member cannot add members/rewrite author', async () => {
    await assertFails(fs('clientB').collection('projects/projA/channels').add({name:'x',kind:'custom',memberUids:[UID.clientB],createdBy:UID.clientB}));
    const ref=await fs('gc').collection('projects/projA/channels').add({name:'w4',kind:'custom',memberUids:[UID.clientA],createdBy:UID.gc});
    await assertFails(fs('clientA').doc(`projects/projA/channels/${ref.id}`).update({memberUids:[UID.clientA,UID.clientB]}));
    await assertSucceeds(fs('clientA').doc(`projects/projA/channels/${ref.id}`).update({lastMessageText:'hi'}));
    const m=await fs('clientA').collection(`projects/projA/channels/${ref.id}/messages`).add({authorUid:UID.clientA,text:'hi'});
    await assertFails(fs('clientA').doc(`projects/projA/channels/${ref.id}/messages/${m.id}`).update({authorUid:UID.gc}));
    await assertSucceeds(fs('clientA').doc(`projects/projA/channels/${ref.id}/messages/${m.id}`).update({text:'edited'}));
  });
  test('wave4 comm: portal create only own project solo, internal member cannot post', async () => {
    await assertFails(fs('clientB').collection('communications').add({subjectRef:{type:'project',id:'projA'},visibility:'client',memberUids:[UID.clientB],createdBy:UID.clientB}));
    await assertFails(fs('clientA').collection('communications').add({subjectRef:{type:'project',id:'projA'},visibility:'client',memberUids:[UID.clientA,UID.gc],createdBy:UID.clientA}));
    await assertSucceeds(fs('clientA').collection('communications').add({subjectRef:{type:'project',id:'projA'},visibility:'client',memberUids:[UID.clientA],createdBy:UID.clientA}));
    const t=await fs('gc').collection('communications').add({subjectRef:{type:'project',id:'projA'},visibility:'internal',memberUids:[UID.clientA],createdBy:UID.gc});
    await assertFails(fs('clientA').collection(`communications/${t.id}/messages`).add({authorUid:UID.clientA,text:'x',source:'human'}));
  });
  test('wave4 documents/contacts/sales: designer assigned, PM protected denied', async () => {
    const d=await fs('designerA').collection('documents').add({projectId:'projA',name:'design doc'});
    await assertSucceeds(fs('designerA').doc(`documents/${d.id}`).get());
    await assertFails(fs('designerA').collection('documents').add({projectId:'projB',name:'x'}));
    await assertFails(fs('pmA').doc(`documents/${d.id}`).update({visibleToClient:true}));
    // Wave21: create-time flags cannot bypass GC promotion/publish gates.
    await assertFails(fs('pmA').collection('documents').add({projectId:'projA',name:'ssot inject',inSsot:true}));
    await assertFails(fs('gc').collection('documents').add({projectId:'projA',name:'ssot inject',inSsot:true}));
    await assertFails(fs('pmA').collection('documents').add({projectId:'projA',name:'client inject',visibleToClient:true}));
    await assertFails(fs('designerA').collection('documents').add({projectId:'projA',name:'client inject',visibleToClient:true}));
    await assertFails(fs('pmA').collection('documents').add({projectId:'projA',name:'spoof',uploadedBy:UID.gc}));
    await assertSucceeds(fs('gc').collection('documents').add({projectId:'projA',name:'gc publish',visibleToClient:true,uploadedBy:UID.gc}));
    await assertSucceeds(fs('pmA').collection('documents').add({projectId:'projA',name:'pm hidden',visibleToClient:false,inSsot:false,uploadedBy:UID.pmA}));
    const c=await fs('gc').collection('contacts').add({name:'W4',email:'w4@test',role:'sub'});
    await assertFails(fs('pmA').doc(`contacts/${c.id}`).update({email:'evil@test'}));
    await assertFails(fs('pmA').doc(`contacts/${c.id}`).update({linkedUserId:UID.pmA}));
    await assertFails(fs('pmA').collection('salesPitchSections').add({title:'x'}));
    await assertFails(fs('pmA').collection('public_content').add({title:'x'}));
  });
  test('wave7 linkReviewQueue: PM/designer/client/sub denied, GC/admin ok', async () => {
    for (const who of ['pmA','pmB','designerA','clientA','subA'] as Who[]) {
      await assertFails(fs(who).doc('linkReviewQueue/lrq1').get());
      await assertFails(fs(who).doc('linkReviewQueue/lrq1').update({status:'resolved'}));
    }
    await assertSucceeds(fs('gc').doc('linkReviewQueue/lrq1').get());
    await assertSucceeds(fs('admin').doc('linkReviewQueue/lrq1').update({status:'resolved'}));
  });
  test('wave7 designer-of-record only: project/task/document read, other designer project denied', async () => {
    await assertSucceeds(fs('designerA').doc('projects/projC').get());
    await assertSucceeds(fs('designerA').doc('tasks/taskC').get());
    await assertSucceeds(fs('designerA').doc('documents/docC').get());
    await assertFails(fs('designerA').doc('projects/projB').get());
    // List-query shape the scoped screens use must be provable by rules.
    const snap = await fs('designerA').collection('projects')
      .where('assignedDesignerId', '==', UID.designerA).get();
    expect(snap.docs.map((d: any) => d.id)).toContain('projC');
  });

  test('wave9 catalog: client/sub denied, designer own delete only', async () => {
    const item = await fs('designerA').collection('selectionsCatalog').add({ productName: 'Tile', savedBy: UID.designerA });
    await assertSucceeds(fs('designerA').doc(`selectionsCatalog/${item.id}`).get());
    await assertFails(fs('clientA').doc(`selectionsCatalog/${item.id}`).get());
    await assertFails(fs('subA').collection('selectionsCatalog').add({ productName: 'x', savedBy: UID.subA }));
    await assertFails(fs('pmA').doc(`selectionsCatalog/${item.id}`).delete());
    await assertSucceeds(fs('designerA').doc(`selectionsCatalog/${item.id}`).delete());
    const cat = await fs('gc').collection('catalogs').add({ name: 'Material' });
    await assertFails(fs('clientA').doc(`catalogs/${cat.id}`).get());
    await assertSucceeds(fs('designerA').doc(`catalogs/${cat.id}`).get());
  });
  test('wave9 org ratchet: forged/moved orgId denied, legacy absent ok', async () => {
    await assertSucceeds(fs('gc').collection('financials').add({ type: 'invoice', amount: 1 }));
    await assertFails(fs('gc').collection('financials').add({ type: 'invoice', orgId: 'orgB' }));
    const f = await fs('gc').collection('financials').add({ type: 'invoice', amount: 2 });
    await assertFails(fs('gc').doc(`financials/${f.id}`).update({ orgId: 'orgB' }));
    await assertFails(fs('gc').collection('estimates').add({ orgId: 'orgB' }));
    await assertFails(fs('gc').collection('purchaseOrders').add({ projectId: 'projA', orgId: 'orgB' }));
    await assertFails(fs('gc').collection('projects/projA/expenses').add({ orgId: 'orgB' }));
  });
  test('wave11 PM contacts direct denied, GC ok; deactivated designer denied', async () => {
    const c = await fs('gc').collection('contacts').add({ name: 'W11', email: 'w11@test', role: 'sub' });
    await assertFails(fs('pmA').doc(`contacts/${c.id}`).get());
    await assertFails(fs('pmA').collection('contacts').get());
    await assertFails(fs('pmA').doc(`contacts/${c.id}`).update({ rating: 5 }));
    await assertFails(fs('pmA').collection('contacts').add({ name: 'PM direct' }));
    await assertSucceeds(fs('gc').doc(`contacts/${c.id}`).get());
    // Deactivated designer: assigned to projA but active:false revokes.
    await env.withSecurityRulesDisabled(async (ctx) => {
      await ctx.firestore().doc('users/iso-designer-dead').set({ role: 'designer', active: false, status: 'deactivated', email: 'dead@skyelineos.test' });
      await ctx.firestore().doc('projects/projA').update({ assignedUserIds: [UID.pmA, UID.designerA, UID.subA, 'iso-designer-dead'] });
    });
    const dead = env.authenticatedContext('iso-designer-dead', { auth_time: FRESH_AUTH_TIME, email: 'dead@skyelineos.test', email_verified: true }).firestore();
    await assertFails(dead.doc('projects/projA').get());
    await assertFails(dead.collection('documents').add({ projectId: 'projA', name: 'x' }));
    // Ratchet precedence: staff branch cannot forge/move orgId either.
    await assertFails(fs('gc').collection('tasks').add({ projectId: 'projA', title: 'x', orgId: 'orgB' }));
    const docRef = await fs('gc').collection('documents').add({ projectId: 'projA', name: 'ratchet' });
    await assertFails(fs('gc').doc(`documents/${docRef.id}`).update({ orgId: 'orgB' }));
    await assertFails(fs('gc').collection('documents').add({ projectId: 'projA', name: 'y', orgId: 'orgB' }));
    // Legacy designer (no active field) still works.
    await assertSucceeds(fs('designerA').doc('projects/projA').get());
  });
  test('wave9 comms revocation: removed designer memberUids no longer grants', async () => {
    // designerA is on projA; thread on projB listing designerA as member.
    const t = await fs('gc').collection('communications').add({
      subjectRef: { type: 'project', id: 'projB' }, visibility: 'trade',
      memberUids: [UID.designerA], createdBy: UID.gc,
    });
    await assertFails(fs('designerA').doc(`communications/${t.id}`).get());
    await assertFails(fs('designerA').collection(`communications/${t.id}/messages`).add({ authorUid: UID.designerA, text: 'x', source: 'human' }));
    const ch = await fs('gc').collection('projects/projB/channels').add({ name: 'revoked', memberUids: [UID.designerA], createdBy: UID.gc });
    await assertFails(fs('designerA').doc(`projects/projB/channels/${ch.id}`).get());
    await assertFails(fs('designerA').collection(`projects/projB/channels/${ch.id}/messages`).add({ authorUid: UID.designerA, text: 'x' }));
  });
  test('wave10 PM direct reads: settings financials/playbook/inspiration/social/email denied', async () => {
    await fs('gc').doc('settings/financialPosition').set({ cashOnHand: 1 });
    await fs('gc').doc('settings/overhead').set({ items: [] });
    await fs('gc').doc('settings/google').set({ placeId: 'x' });
    // Wave38 settings allowlist: arbitrary doc / stray field denied;
    // a legacy extra key (seeded admin-side) does not block a
    // legitimate save, but can never be changed via the client.
    await assertFails(fs('gc').doc('settings/evilDoc').set({ placeId: 'x' }));
    await assertFails(fs('gc').doc('settings/google').set({ placeId: 'x', secret: 's' }, { merge: true }));
    await env.withSecurityRulesDisabled(async (ctx) => {
      await ctx.firestore().doc('settings/companyInfo').set({ gcName: 'Skyeline', legacyJunk: 1 });
    });
    await assertSucceeds(fs('gc').doc('settings/companyInfo').set({ gcName: 'Skyeline Homes' }, { merge: true }));
    await assertFails(fs('gc').doc('settings/companyInfo').set({ legacyJunk: 2 }, { merge: true }));
    const pb = await fs('gc').collection('playbookEntries').add({ title: 'private' });
    const ins = await fs('gc').collection('inspiration').add({ clientUid: UID.gc });
    const sp = await fs('gc').collection('socialPosts').add({ title: 'x' });
    const et = await fs('gc').collection('emailTemplates').add({ title: 'x' });
    for (const who of ['pmA','clientA','subA'] as Who[]) {
      await assertFails(fs(who).doc('settings/financialPosition').get());
      await assertFails(fs(who).doc('settings/overhead').get());
    }
    // Wave38: google is GC/admin-only now (its only surface is the
    // admin/gc dashboard card) — PM read denied.
    await assertFails(fs('pmA').doc('settings/google').get());
    await assertSucceeds(fs('gc').doc('settings/google').get());
    await assertFails(fs('pmA').doc(`playbookEntries/${pb.id}`).get());
    await assertFails(fs('pmA').doc(`inspiration/${ins.id}`).get());
    await assertFails(fs('pmA').doc(`socialPosts/${sp.id}`).get());
    await assertFails(fs('pmA').doc(`emailTemplates/${et.id}`).get());
    await assertSucceeds(fs('gc').doc('settings/financialPosition').get());
  });
  test('wave10 forged author/member: staff cannot impersonate, portal channel solo', async () => {
    const ch = await fs('gc').collection('projects/projA/channels').add({ name:'w10', memberUids:[UID.clientA], createdBy:UID.gc });
    await assertFails(fs('gc').collection(`projects/projA/channels/${ch.id}/messages`).add({ authorUid: UID.clientA, text:'forged' }));
    const m = await fs('gc').collection(`projects/projA/channels/${ch.id}/messages`).add({ authorUid: UID.gc, text:'real' });
    await assertFails(fs('gc').doc(`projects/projA/channels/${ch.id}/messages/${m.id}`).update({ authorUid: UID.clientA }));
    await assertFails(fs('clientA').collection('projects/projA/channels').add({ name:'x', memberUids:[UID.clientA, UID.clientB], createdBy:UID.clientA }));
    await assertFails(fs('gc').collection('projects/projA/channels').add({ name:'x', memberUids:[UID.gc], createdBy:UID.clientA }));
    const t = await fs('gc').collection('communications').add({ subjectRef:{type:'project',id:'projB'}, visibility:'trade', memberUids:[UID.designerA], createdBy:UID.gc });
    await assertFails(fs('designerA').doc(`communications/${t.id}`).update({ lastMessageText:'revoked' }));
  });
});
