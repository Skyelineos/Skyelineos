// Slice D (Select+Schedule) pure-logic tests: selection pipeline,
// approval != purchase authorization, room boards, Materio review queue,
// cross-job schedule + assignee load, client-portal nav rules.
import { describe, expect, test } from '@jest/globals';
import {
  authorizePurchasePatch,
  derivePipelineStatus,
  groupSelectionsByRoom,
  selectionsForRoom,
  transitionSelection,
} from '@/lib/selections/pipeline';
import { buildSelectionSnapshotHtml } from '@/lib/selections/printSnapshot';
import {
  approvedImportPayloads,
  buildReviewQueue,
  parseCsv,
  parseMaterioCsv,
} from '@/lib/designer/materioCsv';
import {
  assigneeCapacity,
  flattenGanttTasks,
  mergeGlobalTasks,
  normalizeTask,
  summarizeCrossJob,
} from '@/lib/schedule/crossJob';
import {
  canOpenStaffDocuments,
  countNeedsYou,
  navKeyForTab,
  visiblePortalTabs,
} from '@/lib/clientPortalNav';

const actor = { uid: 'u1', name: 'Tyler', nowIso: '2026-12-17T12:00:00.000Z' };

describe('selection pipeline', () => {
  test('derives from legacy fields, explicit pipeline wins', () => {
    expect(derivePipelineStatus({ designStatus: 'notStarted' })).toBe('proposed');
    expect(derivePipelineStatus({ designStatus: 'inReview' })).toBe('proposed');
    expect(derivePipelineStatus({ designStatus: 'ordered' })).toBe('ordered');
    expect(
      derivePipelineStatus({ designStatus: 'ordered', pipelineStatus: 'delivered' })
    ).toBe('delivered');
    expect(derivePipelineStatus({ clientApprovalStatus: 'Approved' })).toBe('approved');
    expect(derivePipelineStatus({})).toBe('proposed');
  });

  test('approval versions + snapshots, and does NOT authorize purchase', () => {
    const sel = {
      itemName: 'Faucet', room: 'Kitchen', vendor: 'Ferguson', sku: 'K-1',
      unitPrice: 400, quantity: 1, selectedAmount: 400, leadTimeDays: 14,
      pipelineStatus: 'proposed',
    };
    const patch = transitionSelection(sel, 'approved', actor);
    expect(patch.approvalVersion).toBe(1);
    expect(patch.approvalHistory?.[0].snapshot.sku).toBe('K-1');
    expect(patch.purchaseAuthorization).toBe('not_authorized');
    // Ordering straight after approval is refused.
    expect(() =>
      transitionSelection({ ...sel, ...patch }, 'ordered', actor)
    ).toThrow(/not authorized/);
    // Separate authorization, then ordering works.
    const auth = authorizePurchasePatch({ ...sel, ...patch }, actor);
    const ordered = transitionSelection(
      { ...sel, ...patch, ...auth }, 'ordered', actor
    );
    expect(ordered.pipelineStatus).toBe('ordered');
    expect(ordered.designStatus).toBe('ordered');
  });

  test('re-approval after reopen increments version, keeps history', () => {
    const v1 = transitionSelection({ pipelineStatus: 'proposed' }, 'approved', actor);
    const reopened = transitionSelection(
      { ...v1, pipelineStatus: 'approved' }, 'proposed', actor
    );
    expect(reopened.purchaseAuthorization).toBe('not_authorized');
    const v2 = transitionSelection(
      { pipelineStatus: 'proposed', approvalVersion: v1.approvalVersion, approvalHistory: v1.approvalHistory },
      'approved', actor
    );
    expect(v2.approvalVersion).toBe(2);
    expect(v2.approvalHistory).toHaveLength(2);
  });

  test('skipping steps and authorizing unapproved selections throw', () => {
    expect(() =>
      transitionSelection({ pipelineStatus: 'proposed' }, 'installed', actor)
    ).toThrow(/one step/);
    expect(() =>
      authorizePurchasePatch({ pipelineStatus: 'proposed' }, actor)
    ).toThrow(/Only an approved/);
    expect(() =>
      transitionSelection({ pipelineStatus: 'delivered' }, 'approved', actor)
    ).toThrow(/one step/);
  });

  test('room boards: id match, name match, unmatched -> General, unknowns honest', () => {
    const rooms = [{ id: 'r1', name: 'Kitchen' }, { id: 'r2', name: 'Primary Bath' }];
    const sels = [
      { id: 'a', roomId: 'r1', itemName: 'Faucet', selectedAmount: 400, pipelineStatus: 'approved' },
      { id: 'b', room: 'kitchen', itemName: 'Sink', pipelineStatus: 'proposed' },
      { id: 'c', room: 'Garage', itemName: 'Lift', selectedAmount: 9000, pipelineStatus: 'proposed' },
    ];
    const boards = groupSelectionsByRoom(sels, rooms);
    const kitchen = boards.find((b) => b.roomId === 'r1')!;
    expect(kitchen.selections.map((s) => s.id)).toEqual(['a', 'b']);
    expect(kitchen.counts.approved).toBe(1);
    expect(kitchen.knownTotal).toBe(400);
    expect(kitchen.unknownPriceCount).toBe(1); // sink price unknown, not $0
    expect(boards.find((b) => b.roomId === 'r2')!.selections).toHaveLength(0);
    expect(boards[boards.length - 1].roomName).toMatch(/General/);
    expect(selectionsForRoom(sels, 'general', 'General Design', rooms).map((s) => s.id)).toEqual(['c']);
  });

  test('print snapshot escapes HTML and states approval != purchase', () => {
    const html = buildSelectionSnapshotHtml({
      projectName: 'Gardanier <script>',
      selections: [
        { itemName: 'Tile & Grout', room: 'Kitchen', sku: 'T-9', selectedAmount: 1200, pipelineStatus: 'approved', approvalVersion: 2 },
      ],
      rooms: [{ id: 'r1', name: 'Kitchen' }],
      generatedAtIso: '2026-12-17T00:00:00.000Z',
    });
    expect(html).toContain('Tile &amp; Grout');
    expect(html).not.toContain('<script>');
    expect(html).toContain('Approval is not purchase authorization');
    expect(html).toContain('purchase NOT authorized');
  });
});

describe('Materio CSV bridge', () => {
  const csv = [
    'Item,Room,Category,Vendor,SKU,Price,Qty,Lead Time,Status',
    '"Faucet, brushed",Kitchen,Plumbing Fixtures,Ferguson,K-1,"$400.00",2,2 weeks,Approved',
    'Sink,Kitchen,Plumbing Fixtures,Ferguson,K-2,300,1,10 days,',
    'Faucet dupe,Kitchen,Plumbing Fixtures,Ferguson,K-1,400,1,,',
    ',Kitchen,Tile,,,,,,',
  ].join('\n');

  test('parses quoted cells, money, lead weeks; errors flagged', () => {
    expect(parseCsv('a,"b,c"\r\n1,"x""y"')).toEqual([['a', 'b,c'], ['1', 'x"y']]);
    const parsed = parseMaterioCsv(csv);
    expect(parsed.fatalError).toBeNull();
    expect(parsed.rows[0].itemName).toBe('Faucet, brushed');
    expect(parsed.rows[0].unitPrice).toBe(400);
    expect(parsed.rows[0].selectedAmount).toBe(800);
    expect(parsed.rows[0].leadTimeDays).toBe(14);
    expect(parsed.rows[3].errors).toContain('Missing item name');
  });

  test('review queue matches SKU, flags in-file dupes, nothing auto-approved for errors', () => {
    const parsed = parseMaterioCsv(csv);
    const queue = buildReviewQueue(parsed.rows, [
      { id: 'sel1', itemName: 'Old faucet', sku: 'k-1', pipelineStatus: 'approved' },
    ]);
    expect(queue[0].match).toBe('exact-sku');
    expect(queue[0].matchedSelectionId).toBe('sel1');
    expect(queue[1].match).toBe('new');
    expect(queue[2].match).toBe('duplicate-in-file');
    expect(queue[2].defaultApproved).toBe(false);
    expect(queue[3].match).toBe('error');
  });

  test('only human-approved rows become payloads; creates land proposed/not-sent', () => {
    const parsed = parseMaterioCsv(csv);
    const queue = buildReviewQueue(parsed.rows, []);
    // Approve only the sink row (row 2). Faucet claimed Approved in file.
    const payloads = approvedImportPayloads(queue, new Set([2]), [
      { id: 'r1', name: 'Kitchen' },
    ]);
    expect(payloads).toHaveLength(1);
    expect(payloads[0].action).toBe('create');
    expect(payloads[0].fields.pipelineStatus).toBe('proposed');
    expect(payloads[0].fields.clientApprovalStatus).toBe('Pending Options');
    expect(payloads[0].fields.purchaseAuthorization).toBe('not_authorized');
    expect(payloads[0].fields.roomId).toBe('r1');
    // Approving an error row still writes nothing.
    expect(approvedImportPayloads(queue, new Set([4]))).toHaveLength(0);
    // Update payloads never touch status/approval/purchase fields.
    const q2 = buildReviewQueue(parsed.rows, [
      { id: 'sel1', itemName: 'Old', sku: 'K-1' },
    ]);
    const upd = approvedImportPayloads(q2, new Set([1]));
    expect(upd[0].action).toBe('update');
    expect(upd[0].fields).not.toHaveProperty('pipelineStatus');
    expect(upd[0].fields).not.toHaveProperty('purchaseAuthorization');
  });

  test('fatal when no item column', () => {
    expect(parseMaterioCsv('Room,Vendor\nKitchen,X').fatalError).toMatch(/item/);
  });
});

describe('cross-job schedule + capacity', () => {
  const now = Date.parse('2026-12-17T12:00:00.000Z');
  const tasks = [
    { id: '1', title: 'Frame', projectId: 'p1', status: 'in_progress', startDate: '2026-12-15', endDate: '2026-12-20', assignedToId: 'subA', assignedToName: 'Acme Framing' },
    { id: '2', title: 'Roof', projectId: 'p2', status: 'todo', startDate: '2026-12-18', endDate: '2026-12-22', assignedToId: 'subA', assignedToName: 'Acme Framing' },
    { id: '3', title: 'Old', projectId: 'p1', status: 'todo', endDate: '2026-12-01' },
    { id: '4', title: 'Undated', projectId: 'p1', status: 'todo' },
    { id: '5', title: 'Done thing', projectId: 'p2', status: 'done', endDate: '2026-12-01', assignedToId: 'subA' },
    { id: '6', title: 'Orphan', status: 'blocked' },
  ].map((t) => normalizeTask(t as any, new Map([['p1', 'Gardanier'], ['p2', 'Provo Spec']])));

  test('summary counts real tasks, unknowns explicit', () => {
    const s = summarizeCrossJob(tasks, now);
    expect(s.totalTasks).toBe(6);
    expect(s.openTasks).toBe(5);
    expect(s.projectsWithTasks).toBe(2);
    expect(s.overdueOpen).toBe(1);
    expect(s.dueThisWeekOpen).toBe(2);
    expect(s.unknownDateOpen).toBe(2);
    expect(s.unknownProject).toBe(1);
    expect(s.unassignedOpen).toBe(3);
    expect(s.perProject[0].projectName).toBe('Gardanier');
  });

  test('capacity: load from assignments, capacity unknown unless supplied', () => {
    const cap = assigneeCapacity(tasks, now);
    const acme = cap.find((c) => c.assigneeName === 'Acme Framing')!;
    expect(acme.jobCount).toBe(2);
    expect(acme.jobNames).toEqual(['Gardanier', 'Provo Spec']);
    expect(acme.openTasks).toBe(2); // done task excluded
    expect(acme.overlappingPairs).toBe(1);
    expect(acme.capacityJobs).toBeNull();
    expect(acme.overCapacity).toBeNull();
    expect(cap[cap.length - 1].assigneeName).toBe('Unassigned');
    const withCap = assigneeCapacity(tasks, now, new Map([['subA', 1]]));
    expect(withCap.find((c) => c.assigneeId === 'subA')!.overCapacity).toBe(true);
  });
});

describe('client portal nav', () => {
  const tabs = [
    { key: 'dashboard', label: 'Dashboard' },
    { key: 'design', label: 'Design' },
    { key: 'design-review', label: 'Design Review' },
    { key: 'selections', label: 'Selections' },
    { key: 'documents', label: 'Documents' },
    { key: 'messages', label: 'Messages' },
  ];

  test('one design entry; documents hidden from clients and admin preview', () => {
    const client = visiblePortalTabs(tabs, { role: 'client' }).map((t) => t.key);
    expect(client).toEqual(['dashboard', 'design', 'messages']);
    const preview = visiblePortalTabs(tabs, { role: 'admin', isAdminView: true }).map((t) => t.key);
    expect(preview).not.toContain('documents');
    const admin = visiblePortalTabs(tabs, { role: 'admin' }).map((t) => t.key);
    expect(admin).toContain('documents');
    expect(admin.filter((k) => k.startsWith('design') || k === 'selections')).toEqual(['design']);
    expect(navKeyForTab('selections')).toBe('design');
    expect(canOpenStaffDocuments({ role: 'client' })).toBe(false);
    expect(canOpenStaffDocuments({ role: 'admin', isAdminView: true })).toBe(false);
    expect(canOpenStaffDocuments({ role: 'gc' })).toBe(true);
  });

  test('needs-you counts only real pending client actions', () => {
    const n = countNeedsYou({
      selections: [
        { pipelineStatus: 'proposed', clientApprovalStatus: 'Checking w/ Client' },
        { pipelineStatus: 'proposed', clientApprovalStatus: 'Pending Options' }, // not sent yet
        { pipelineStatus: 'approved' },
        { designStatus: 'inReview' },
        { designStatus: 'installed' },
        { pipelineStatus: 'proposed', isNotApplicable: true },
      ],
      decisions: [{ status: 'pending' }, { status: 'approved' }],
    });
    expect(n.selectionsAwaitingApproval).toBe(2);
    expect(n.decisionsPending).toBe(1);
    expect(n.total).toBe(3);
    expect(countNeedsYou({}).total).toBe(0);
  });
});

describe('project Gantt appears on global schedule', () => {
  test('flatten nested Gantt + dedupe against top-level tasks', () => {
    const gantt = flattenGanttTasks('g1', 'Gardanier', [
      { id: 'framing', name: 'Finish framing', startDate: '2026-12-28', endDate: '2027-01-01', progress: 80,
        children: [{ id: 'win', name: 'Install windows and exterior doors', startDate: '2026-12-28', endDate: '2027-01-01', progress: 20 }] },
      { id: 'roof', name: 'Install roofing', startDate: '2027-01-04', endDate: '2027-01-08', progress: 0 },
    ]);
    expect(gantt).toHaveLength(3);
    expect(gantt[0].status).toBe('in_progress');
    const merged = mergeGlobalTasks(
      [{ id: 't1', title: 'Finish framing', projectId: 'g1', startDate: '2026-12-28', endDate: '2027-01-01' }],
      gantt,
    );
    expect(merged).toHaveLength(3); // top-level wins the duplicate
    expect(merged.map((t) => t.title)).toContain('Install roofing');
  });
});
