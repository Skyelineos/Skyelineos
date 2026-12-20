/**
 * @jest-environment node
 *
 * Wave25 emulator proof: client field allowlists for moodBoards /
 * designDecisions / addenda. Before, the owning client had a bare
 * own-project create/update on all three — forge approvedBy, set
 * inSsot+Approved (sub-visible), fabricate decisions/budgetImpact,
 * forge gc/designer quorum approvals, or publish an addendum with no
 * quorum. Client writes are now the review actions only; staff and
 * assigned-designer writes are unchanged (positive controls below).
 * RUN via npm run test:wave25-rules.
 */
import { describe, test, beforeAll, afterAll, jest, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, serverTimestamp, setDoc, Timestamp, updateDoc, deleteDoc } from 'firebase/firestore';

jest.setTimeout(120000);
const FRESH = Math.max(Math.floor(Date.now() / 1000), 1796582400 + 3600);
let env: RulesTestEnvironment;
const as = (uid: string) => env.authenticatedContext(uid, { auth_time: FRESH, email: `${uid}@skyelineos.test`, email_verified: true }).firestore();

const T0 = Timestamp.fromDate(new Date('2026-12-20T00:00:00Z'));
const gcApproval = { role: 'gc', uid: 'gc1', name: 'GC', approvedAt: T0, source: 'self', recordedByUid: 'gc1', recordedByName: 'GC', recordedByRole: 'gc' };
const designerApproval = { role: 'designer', uid: 'designer1', name: 'Des', approvedAt: T0, source: 'self', recordedByUid: 'designer1', recordedByName: 'Des', recordedByRole: 'designer' };
const clientApprovalOld = { role: 'client', uid: 'client1', name: 'Client', approvedAt: T0, source: 'self', recordedByUid: 'client1', recordedByName: 'Client', recordedByRole: 'client' };
const clientApprovalNew = { ...clientApprovalOld, approvedAt: Timestamp.fromDate(new Date('2026-12-20T01:00:00Z')) };

const board = (status: string, extra: any = {}) => ({
  projectId: 'p1', roomId: 'kitchen', title: 'Kitchen Board', status,
  items: [
    { id: 'i1', category: 'Tile', title: 'Tile A', price: 100, approvalStatus: 'pending' },
    { id: 'i2', category: 'Paint', title: 'Paint B', price: 50, approvalStatus: 'pending' },
  ],
  createdBy: 'designer1', ...extra,
});
const decision = (status: string, extra: any = {}) => ({
  projectId: 'p1', roomId: 'kitchen', title: 'Island size', status,
  requestedBy: 'designer1', budgetImpact: 5000, ...extra,
});
const addendum = (status: string, approvals: any[] = []) => ({
  projectId: 'p1', number: 1, title: 'Move wall', description: 'deviation',
  affectsTrades: ['Framing'], pricingImpact: true, status, approvals,
  createdByUid: 'gc1',
});

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-skyelineos-test',
    firestore: { rules: readFileSync(resolve(__dirname, '../../../firestore.rules'), 'utf8'), host: '127.0.0.1', port: 8080 },
  });
  await env.withSecurityRulesDisabled(async (c) => {
    const db = c.firestore();
    await setDoc(doc(db, 'users/gc1'), { role: 'gc' });
    await setDoc(doc(db, 'users/designer1'), { role: 'designer' });
    await setDoc(doc(db, 'users/client1'), { role: 'client', linkedContactId: 'c1' });
    await setDoc(doc(db, 'users/client2'), { role: 'client', linkedContactId: 'c2' });
    await setDoc(doc(db, 'users/sub1'), { role: 'sub' });
    await setDoc(doc(db, 'projects/p1'), {
      name: 'P1', clientId: 'c1', clientIds: ['c1'],
      assignedUserIds: ['designer1', 'sub1'], assignedDesignerId: 'designer1',
    });
    // mood boards, one per case
    await setDoc(doc(db, 'projects/p1/moodBoards/bApprove'), board('Client Review'));
    await setDoc(doc(db, 'projects/p1/moodBoards/bForge'), board('Client Review'));
    await setDoc(doc(db, 'projects/p1/moodBoards/bDraft'), board('Draft'));
    await setDoc(doc(db, 'projects/p1/moodBoards/bRevision'), board('Ready For Review'));
    await setDoc(doc(db, 'projects/p1/moodBoards/bItems'), board('Client Review'));
    await setDoc(doc(db, 'projects/p1/moodBoards/bItemsAdd'), board('Client Review'));
    await setDoc(doc(db, 'projects/p1/moodBoards/bItemsStatus'), board('Client Review'));
    await setDoc(doc(db, 'projects/p1/moodBoards/bSsot'), board('Approved', { inSsot: true, approvedBy: 'client1' }));
    await setDoc(doc(db, 'projects/p1/moodBoards/bApproved'), board('Approved', { approvedBy: 'client1' }));
    await setDoc(doc(db, 'projects/p1/moodBoards/bStampForge'), board('Client Review'));
    await setDoc(doc(db, 'projects/p1/moodBoards/bRevisionForge'), board('Client Review'));
    // design decisions
    await setDoc(doc(db, 'projects/p1/designDecisions/dApprove'), decision('pending'));
    await setDoc(doc(db, 'projects/p1/designDecisions/dForge'), decision('pending'));
    await setDoc(doc(db, 'projects/p1/designDecisions/dReject'), decision('pending'));
    await setDoc(doc(db, 'projects/p1/designDecisions/dRejectForge'), decision('pending'));
    await setDoc(doc(db, 'projects/p1/designDecisions/dRevision'), decision('pending'));
    await setDoc(doc(db, 'projects/p1/designDecisions/dRevReject'), decision('needsRevision'));
    await setDoc(doc(db, 'projects/p1/designDecisions/dReopen'), decision('approved', { approvedBy: 'client1' }));
    await setDoc(doc(db, 'projects/p1/designDecisions/dReapprove'), decision('rejected'));
    // addenda
    await setDoc(doc(db, 'projects/p1/addenda/aAppend'), addendum('draft', []));
    await setDoc(doc(db, 'projects/p1/addenda/aAppendGc'), addendum('pending_approval', [gcApproval]));
    await setDoc(doc(db, 'projects/p1/addenda/aForgeGc'), addendum('pending_approval', []));
    await setDoc(doc(db, 'projects/p1/addenda/aReplaceGc'), addendum('pending_approval', [gcApproval]));
    await setDoc(doc(db, 'projects/p1/addenda/aPublish'), addendum('pending_approval', [gcApproval, designerApproval]));
    await setDoc(doc(db, 'projects/p1/addenda/aReapprove'), addendum('pending_approval', [gcApproval, clientApprovalOld]));
    await setDoc(doc(db, 'projects/p1/addenda/aReapproveFirst'), addendum('pending_approval', [clientApprovalOld, gcApproval]));
    await setDoc(doc(db, 'projects/p1/addenda/aPublished'), addendum('published', [gcApproval, clientApprovalOld]));
    await setDoc(doc(db, 'projects/p1/addenda/aSource'), addendum('draft', []));
    await setDoc(doc(db, 'projects/p1/addenda/aOtherUid'), addendum('draft', []));
  });
});
afterAll(async () => { await env.cleanup(); });

describe('wave25 moodBoards client allowlist', () => {
  test('client cannot create; staff/designer can', async () => {
    await assertFails(setDoc(doc(as('client1'), 'projects/p1/moodBoards/bNew'), board('Approved', { inSsot: true })));
    await assertSucceeds(setDoc(doc(as('gc1'), 'projects/p1/moodBoards/bGc'), board('Draft')));
    await assertSucceeds(setDoc(doc(as('designer1'), 'projects/p1/moodBoards/bDes'), board('Draft')));
  });

  test('client approves from review with own stamp; forged stamp denied', async () => {
    await assertSucceeds(updateDoc(doc(as('client1'), 'projects/p1/moodBoards/bApprove'), {
      status: 'Approved', approvedBy: 'client1', approvedByName: 'Client',
      approvedAt: serverTimestamp(), updatedBy: 'client1', updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/moodBoards/bForge'), {
      status: 'Approved', approvedBy: 'gc1', approvedByName: 'GC', approvedAt: serverTimestamp(),
    }));
    // Non-owning client cannot approve either.
    await assertFails(updateDoc(doc(as('client2'), 'projects/p1/moodBoards/bForge'), {
      status: 'Approved', approvedBy: 'client2', approvedByName: 'Other', approvedAt: serverTimestamp(),
    }));
  });

  test('client cannot promote to SSOT, rewrite content, or jump states', async () => {
    const db = as('client1');
    await assertFails(updateDoc(doc(db, 'projects/p1/moodBoards/bForge'), { inSsot: true }));
    await assertFails(updateDoc(doc(db, 'projects/p1/moodBoards/bForge'), { title: 'Hacked' }));
    await assertFails(updateDoc(doc(db, 'projects/p1/moodBoards/bForge'), { designDirection: 'x' }));
    await assertFails(updateDoc(doc(db, 'projects/p1/moodBoards/bDraft'), {
      status: 'Approved', approvedBy: 'client1', approvedByName: 'Client', approvedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(db, 'projects/p1/moodBoards/bApproved'), {
      status: 'Revision Requested', revisionNotes: 'undo',
    }));
    // Claude wave25: stamp cannot change standalone or on revision.
    await assertFails(updateDoc(doc(db, 'projects/p1/moodBoards/bStampForge'), {
      approvedBy: 'gc1', approvedByName: 'GC', approvedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(db, 'projects/p1/moodBoards/bRevisionForge'), {
      status: 'Revision Requested', revisionNotes: 'x',
      approvedBy: 'gc1', approvedByName: 'GC', approvedAt: serverTimestamp(),
    }));
    await assertFails(deleteDoc(doc(db, 'projects/p1/moodBoards/bForge')));
    // Positive controls: staff curation/promotion still works.
    await assertSucceeds(updateDoc(doc(as('gc1'), 'projects/p1/moodBoards/bForge'), { inSsot: true, title: 'Curated' }));
  });

  test('client requests revision; direct item writes denied (wave26 server review)', async () => {
    await assertSucceeds(updateDoc(doc(as('client1'), 'projects/p1/moodBoards/bRevision'), {
      status: 'Revision Requested', revisionNotes: 'warmer tile',
      updatedBy: 'client1', updatedAt: serverTimestamp(),
    }));
    const items = board('Client Review').items;
    // Wave26: items left the client allowlist entirely — rules cannot
    // diff inside the array, so even an approvalStatus-only direct
    // write is denied; item review goes through the server endpoint
    // (functions moodBoardItemReviewRoute tests). Same-size content
    // rewrite (the wave25 residual) is denied too.
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/moodBoards/bItems'), {
      items: [{ ...items[0], approvalStatus: 'approved' }, items[1]],
      updatedBy: 'client1', updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/moodBoards/bItems'), {
      items: [{ ...items[0], title: 'Swapped', price: 1, vendor: 'EvilCo', approvalStatus: 'approved' }, items[1]],
      updatedBy: 'client1', updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/moodBoards/bItemsAdd'), {
      items: [...items, { id: 'i3', category: 'Tile', title: 'Sneaky', approvalStatus: 'approved' }],
      updatedBy: 'client1', updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/moodBoards/bItemsStatus'), {
      status: 'Approved', approvedBy: 'client1', approvedByName: 'Client',
      approvedAt: serverTimestamp(),
      items: [{ ...items[0], price: 1 }, items[1]],
      updatedBy: 'client1', updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/moodBoards/bSsot'), {
      items: [{ ...items[0], title: 'Swapped after promotion' }, items[1]],
      updatedBy: 'client1', updatedAt: serverTimestamp(),
    }));
    // Positive controls: staff/designer item curation stays direct.
    await assertSucceeds(updateDoc(doc(as('designer1'), 'projects/p1/moodBoards/bItems'), {
      items: [{ ...items[0], title: 'Tile A2', price: 110 }, items[1]],
      updatedBy: 'designer1', updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(updateDoc(doc(as('gc1'), 'projects/p1/moodBoards/bItems'), {
      items: [{ ...items[0], approvalStatus: 'approved' }, items[1]],
      updatedBy: 'gc1', updatedAt: serverTimestamp(),
    }));
  });
});

describe('wave25 designDecisions client allowlist', () => {
  test('client cannot create; staff/designer can', async () => {
    await assertFails(setDoc(doc(as('client1'), 'projects/p1/designDecisions/dNew'), decision('approved', { approvedBy: 'client1' })));
    await assertSucceeds(setDoc(doc(as('designer1'), 'projects/p1/designDecisions/dDes'), decision('pending')));
  });

  test('client review transitions only, stamp pinned to caller', async () => {
    await assertSucceeds(updateDoc(doc(as('client1'), 'projects/p1/designDecisions/dApprove'), {
      status: 'approved', approvedBy: 'client1', approvedByName: 'Client',
      approvedAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/designDecisions/dForge'), {
      status: 'approved', approvedBy: 'gc1', approvedByName: 'GC', approvedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/designDecisions/dForge'), { budgetImpact: 0 }));
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/designDecisions/dForge'), { title: 'Hacked' }));
    await assertSucceeds(updateDoc(doc(as('client1'), 'projects/p1/designDecisions/dReject'), {
      status: 'rejected', updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(updateDoc(doc(as('client1'), 'projects/p1/designDecisions/dRevision'), {
      status: 'needsRevision', revisionNotes: 'smaller', updatedAt: serverTimestamp(),
    }));
    // Reject is pending-only; reopening to pending is staff/designer work.
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/designDecisions/dRevReject'), {
      status: 'rejected', updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/designDecisions/dReopen'), {
      status: 'pending', updatedAt: serverTimestamp(),
    }));
    // Approving after a rejection stays possible (UI offers it).
    await assertSucceeds(updateDoc(doc(as('client1'), 'projects/p1/designDecisions/dReapprove'), {
      status: 'approved', approvedBy: 'client1', approvedByName: 'Client',
      approvedAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/designDecisions/dRejectForge'), {
      status: 'rejected', approvedBy: 'gc1', approvedByName: 'GC', approvedAt: serverTimestamp(),
    }));
    await assertFails(deleteDoc(doc(as('client1'), 'projects/p1/designDecisions/dForge')));
  });
});

describe('wave25 addenda client allowlist', () => {
  test('client cannot create or publish; staff can', async () => {
    await assertFails(setDoc(doc(as('client1'), 'projects/p1/addenda/aNew'), addendum('published', [])));
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/addenda/aPublish'), {
      status: 'published', approvals: [gcApproval, designerApproval, clientApprovalNew],
    }));
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/addenda/aPublish'), { pricingImpact: false }));
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/addenda/aPublish'), { title: 'Hacked' }));
    await assertSucceeds(setDoc(doc(as('gc1'), 'projects/p1/addenda/aGc'), addendum('draft', [])));
  });

  test('client appends only their own approval, preserving existing entries', async () => {
    await assertSucceeds(updateDoc(doc(as('client1'), 'projects/p1/addenda/aAppend'), {
      status: 'pending_approval', approvals: [clientApprovalNew],
    }));
    await assertSucceeds(updateDoc(doc(as('client1'), 'projects/p1/addenda/aAppendGc'), {
      status: 'pending_approval', approvals: [gcApproval, clientApprovalNew],
    }));
    const snap = await assertSucceeds(getDoc(doc(as('gc1'), 'projects/p1/addenda/aAppendGc')));
    expect(snap.data()?.approvals?.[0]?.role).toBe('gc');
    expect(snap.data()?.approvals?.[1]?.role).toBe('client');
  });

  test('client cannot forge or replace gc/designer quorum entries', async () => {
    // Append a forged gc entry instead of a client entry.
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/addenda/aForgeGc'), {
      status: 'pending_approval', approvals: [{ ...gcApproval, uid: 'client1' }],
    }));
    // Swap the real gc entry for a fake designer entry + own approval.
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/addenda/aReplaceGc'), {
      status: 'pending_approval', approvals: [designerApproval, clientApprovalNew],
    }));
    // Drop the gc entry entirely.
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/addenda/aReplaceGc'), {
      status: 'pending_approval', approvals: [clientApprovalNew],
    }));
    // Staff-recorded-on-behalf / someone else's uid is not a self approval.
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/addenda/aSource'), {
      status: 'pending_approval',
      approvals: [{ ...clientApprovalNew, source: 'staff_recorded_on_behalf', recordedByUid: 'gc1' }],
    }));
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/addenda/aOtherUid'), {
      status: 'pending_approval',
      approvals: [{ ...clientApprovalNew, uid: 'client2', recordedByUid: 'client2' }],
    }));
  });

  test('client re-approval replaces only their own entry; published is frozen', async () => {
    await assertSucceeds(updateDoc(doc(as('client1'), 'projects/p1/addenda/aReapprove'), {
      status: 'pending_approval', approvals: [gcApproval, clientApprovalNew],
    }));
    await assertSucceeds(updateDoc(doc(as('client1'), 'projects/p1/addenda/aReapproveFirst'), {
      status: 'pending_approval', approvals: [gcApproval, clientApprovalNew],
    }));
    await assertFails(updateDoc(doc(as('client1'), 'projects/p1/addenda/aPublished'), {
      status: 'pending_approval', approvals: [gcApproval, clientApprovalNew],
    }));
    await assertFails(deleteDoc(doc(as('client1'), 'projects/p1/addenda/aPublished')));
    // Positive control: GC publishes once quorum is met.
    await assertSucceeds(updateDoc(doc(as('gc1'), 'projects/p1/addenda/aPublish'), {
      status: 'published', approvals: [gcApproval, designerApproval, clientApprovalNew],
    }));
  });
});
