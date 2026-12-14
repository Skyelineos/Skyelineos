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
import { describe, test, beforeAll, afterAll, jest } from '@jest/globals';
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

  test('PM creates decisions/action items only on assigned projects (or none)', async () => {
    await assertSucceeds(fs('pmA').collection('decisions').add({ projectId: 'projA', title: 'ok', createdBy: UID.pmA }));
    await assertFails(fs('pmA').collection('decisions').add({ projectId: 'projB', title: 'x', createdBy: UID.pmA }));
    await assertSucceeds(fs('pmA').collection('actionItems').add({ clientId: 'lead-1', title: 'lead', createdBy: UID.pmA }));
    await assertFails(fs('pmA').collection('actionItems').add({ projectId: 'projB', title: 'x', createdBy: UID.pmA }));
    await assertSucceeds(fs('gc').collection('decisions').add({ projectId: 'projB', title: 'gc', createdBy: UID.gc }));
  });
  test('PM updates only on assigned projects; reads stay staff-global (documented residual)', async () => {
    await assertFails(fs('pmA').doc('actionItems/aiB').update({ status: 'done' }));
    await assertSucceeds(fs('pmA').doc('actionItems/aiLead').update({ status: 'done' }));
    await assertFails(fs('pmA').doc('decisions/decB').update({ title: 'y' }));
    await assertSucceeds(fs('pmA').doc('decisions/decB').get());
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
