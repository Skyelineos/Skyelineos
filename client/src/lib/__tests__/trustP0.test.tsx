/**
 * @jest-environment node
 *
 * Trust P0 slice (UX audit Dec 17 2026): fake stats, mock-admin photos,
 * toast-only takeoff push, insurance-at-bid-time, and status integrity.
 * Pure-logic tests for the helpers those fixes are built on. No emulator.
 *
 * RUN: ./node_modules/.bin/jest client/src/lib/__tests__/trustP0.test.tsx --runInBand
 */
import { describe, test, expect } from '@jest/globals';
import { computeScheduleStats } from '@/lib/schedule/scheduleStats';
import { validateBidSubmission } from '@/lib/bidding/bidValidation';
import {
  takeoffItemsToEstimateLines,
  mergeTakeoffLines,
} from '@/lib/takeoff/pushToEstimateLines';
import {
  contractStatusTransitionGuard,
  contractStatusHistoryEntry,
  buildApprovalRecord,
  approvalLabel,
} from '@/lib/trust/statusIntegrity';

describe('computeScheduleStats (replaces hardcoded 7/142/23/5)', () => {
  const now = new Date('2026-12-17T12:00:00');
  test('counts real projects/tasks/due/overdue, ignores done', () => {
    const stats = computeScheduleStats(
      [
        { projectId: 'a', status: 'In Progress', endDate: '2026-12-20' }, // due
        { projectId: 'a', status: 'Not Started', endDate: '2026-12-10' }, // overdue
        { projectId: 'b', status: 'Complete', endDate: '2026-12-10' }, // done
        { projectId: 'b', status: 'in_progress', endDate: '2027-02-01' }, // later
        { projectId: null, status: 'Not Started' }, // no date/project
      ],
      now,
    );
    expect(stats).toEqual({
      projectCount: 2,
      totalTasks: 5,
      dueThisWeek: 1,
      overdue: 1,
    });
  });
  test('empty list is honestly zero', () => {
    expect(computeScheduleStats([], now)).toEqual({
      projectCount: 0,
      totalTasks: 0,
      dueThisWeek: 0,
      overdue: 0,
    });
  });
});

describe('validateBidSubmission (insurance/W-9 award-only)', () => {
  const base = {
    bidMode: 'lineItems' as const,
    lineDescriptions: ['Framing labor + material'],
    hasQuoteFile: false,
    quoteTotal: 0,
    daysToComplete: 30,
    agreementAcknowledged: true,
    addendaCount: 0,
    addendaAcknowledged: false,
  };
  test('bid with NO insurance/W-9/license on file may submit', () => {
    // The validator takes no paperwork fields at all — by design.
    expect(validateBidSubmission(base)).toBeNull();
  });
  test('still blocks empty bid / missing days / unacknowledged agreement', () => {
    expect(
      validateBidSubmission({ ...base, lineDescriptions: ['  '] }),
    ).toMatch(/line item/);
    expect(validateBidSubmission({ ...base, daysToComplete: 0 })).toMatch(
      /days/,
    );
    expect(
      validateBidSubmission({ ...base, agreementAcknowledged: false }),
    ).toMatch(/acknowledge/);
    expect(
      validateBidSubmission({ ...base, addendaCount: 2 }),
    ).toMatch(/changes to the plans/);
  });
  test('pdf quote mode needs file + total', () => {
    expect(
      validateBidSubmission({ ...base, bidMode: 'pdfQuote' }),
    ).toMatch(/quote PDF/);
    expect(
      validateBidSubmission({
        ...base,
        bidMode: 'pdfQuote',
        hasQuoteFile: true,
        quoteTotal: 50000,
      }),
    ).toBeNull();
  });
});

describe('takeoff push lines (real estimate write, deduped)', () => {
  const items = [
    {
      description: 'Exterior wall framing',
      qty: 240.5,
      unit: 'lin ft',
      trade: 'framing',
      sourceMeasurementId: 'm1',
    },
    { description: 'Slab', qty: 1800, unit: 'sq ft', sourceMeasurementId: 'm2' },
  ];
  test('measurements become qty-only estimate lines (no invented price)', () => {
    const lines = takeoffItemsToEstimateLines(items);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      id: 'takeoff-m1',
      qty: 240.5,
      unit: 'lin ft',
      unitCost: 0,
      total: 0,
      takeoffMeasurementId: 'm1',
      source: 'takeoff',
    });
  });
  test('push into empty estimate adds; re-push updates in place', () => {
    const first = mergeTakeoffLines([], takeoffItemsToEstimateLines(items));
    expect(first.added).toBe(2);
    expect(first.updated).toBe(0);

    // Estimator prices the framing line, then takeoff is re-pushed with a
    // corrected qty: price survives, total recomputes, no duplicate line.
    const priced = first.lineItems.map((l: any) =>
      l.id === 'takeoff-m1' ? { ...l, unitCost: 10, total: 2405 } : l,
    );
    const second = mergeTakeoffLines(
      priced,
      takeoffItemsToEstimateLines([{ ...items[0], qty: 250 }]),
    );
    expect(second.added).toBe(0);
    expect(second.updated).toBe(1);
    expect(second.lineItems).toHaveLength(2);
    const framing = second.lineItems.find((l: any) => l.id === 'takeoff-m1');
    expect(framing.qty).toBe(250);
    expect(framing.unitCost).toBe(10);
    expect(framing.total).toBe(2500);
  });
  test('existing non-takeoff lines are untouched', () => {
    const existing = [{ id: 'x', description: 'Permit', qty: 1, total: 500 }];
    const merged = mergeTakeoffLines(
      existing,
      takeoffItemsToEstimateLines(items),
    );
    expect(merged.lineItems[0]).toEqual(existing[0]);
    expect(merged.lineItems).toHaveLength(3);
  });
});

describe('contract Signed guard', () => {
  test('dropdown alone cannot mark Signed/Active', () => {
    expect(
      contractStatusTransitionGuard({ from: 'sent', to: 'signed' }).ok,
    ).toBe(false);
    expect(
      contractStatusTransitionGuard({ from: 'draft', to: 'active' }).ok,
    ).toBe(false);
  });
  test('attached signed document allows it', () => {
    expect(
      contractStatusTransitionGuard({
        from: 'sent',
        to: 'signed',
        signedDocumentUrl: 'https://example.test/signed.pdf',
      }).ok,
    ).toBe(true);
  });
  test('legacy signed contract is not trapped; other moves free', () => {
    expect(
      contractStatusTransitionGuard({ from: 'signed', to: 'active' }).ok,
    ).toBe(true);
    expect(
      contractStatusTransitionGuard({ from: 'draft', to: 'sent' }).ok,
    ).toBe(true);
  });
  test('history entry records actor + source', () => {
    const e = contractStatusHistoryEntry({
      to: 'signed',
      signedDocumentUrl: 'https://example.test/signed.pdf',
      actor: { uid: 'u1', name: 'Tyler', role: 'gc' },
      at: '2026-12-17T00:00:00.000Z',
    });
    expect(e).toMatchObject({
      status: 'signed',
      actorUid: 'u1',
      actorName: 'Tyler',
      source: 'signed_document_attached',
    });
  });
});

describe('quorum approval records (no fake client click)', () => {
  test('staff recording client approval is labeled on-behalf, real actor', () => {
    const rec = buildApprovalRecord('client', {
      uid: 'staff1',
      name: 'Tyler',
      role: 'gc',
    });
    expect(rec.source).toBe('staff_recorded_on_behalf');
    expect(rec.uid).toBe('staff1');
    expect(rec.name).toBe('Tyler'); // never the role string
    expect(approvalLabel(rec)).toMatch(/recorded by Tyler \(staff, on behalf\)/);
  });
  test('client approving for themselves is self', () => {
    const rec = buildApprovalRecord('client', {
      uid: 'c1',
      name: 'Steve',
      role: 'client',
    });
    expect(rec.source).toBe('self');
    expect(approvalLabel(rec)).toMatch(/approved by Steve/);
  });
  test('gc/admin recording gc approval is self; PM recording gc is not', () => {
    expect(
      buildApprovalRecord('gc', { uid: 'u', role: 'admin' }).source,
    ).toBe('self');
    expect(
      buildApprovalRecord('gc', { uid: 'u', role: 'projectManager' }).source,
    ).toBe('staff_recorded_on_behalf');
  });
  test('legacy record without source is labeled untracked', () => {
    expect(approvalLabel({ role: 'client', name: 'Tyler' })).toMatch(
      /source not tracked/,
    );
  });
});
