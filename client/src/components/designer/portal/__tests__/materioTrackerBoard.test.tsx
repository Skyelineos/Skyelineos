/**
 * Materio-scale tracker helpers + client e-sign payload guards.
 * Unknown price is never $0; bulk send only takes proposed items with a
 * concrete option/spec; missing vendor/unknown price/changed-since-approval
 * block purchase authorization; sign payload refuses without consent,
 * a real signature, or a rejection comment.
 */
import { describe, test, expect, jest } from '@jest/globals';

jest.mock('@/lib/authFetch', () => ({ authFetch: jest.fn(async () => ({ ok: true })) }));
jest.mock('@/lib/designer/portalService', () => ({
  authorizeSelectionPurchase: jest.fn(), createSelection: jest.fn(),
  fetchProjectAllowances: jest.fn(async () => []), fetchProjectTasks: jest.fn(async () => []),
  notifyClientDecided: jest.fn(), setSelectionPipelineStatus: jest.fn(),
  updateSelection: jest.fn(), verifySelectionLink: jest.fn(),
}));
jest.mock('../MaterioImportDialog', () => ({ MaterioImportDialog: () => null }));
jest.mock('../AiActionsMenu', () => ({ AiActionsMenu: () => null }));
jest.mock('@/lib/firebase', () => ({ auth: { currentUser: null }, db: {} }));
jest.mock('firebase/firestore', () => ({
  collection: jest.fn(), getDocs: jest.fn(), orderBy: jest.fn(), query: jest.fn(),
}));
jest.mock('@/lib/decisions/logDecision', () => ({ logDecision: jest.fn() }));

import {
  changedSinceApproval, filterSelections, knownPrice, pricingCompleteness,
  purchaseBlockers, readyToSend, summarizeSelections,
} from '../SelectionTrackerPanel';
import {
  buildCommentPayload, buildSignPayload, normalizeProposals, proposalExpiryLabel,
  proposalIsExpired, proposalIsOpen,
} from '../../../client-portal/SelectionsBoard';

const base: any = {
  id: 's1', itemName: 'Kitchen faucet', room: 'Kitchen', category: 'Plumbing',
  vendor: 'Acme', sku: 'F-1', unitPrice: 100, quantity: 2, selectedAmount: 200,
  leadTimeDays: 14, imageUrl: 'https://x/y.jpg', productUrl: 'https://x',
  pipelineStatus: 'proposed', clientApprovalStatus: 'Pending Options',
};

describe('tracker completeness + unknown price', () => {
  test('complete item has no missing fields', () => {
    expect(pricingCompleteness(base)).toEqual({ missing: [], complete: true, exempt: false });
    expect(knownPrice(base)).toBe(200);
  });
  test('blank price/vendor/SKU/image/lead are named, price is null not 0', () => {
    const s = { ...base, vendor: '', sku: '', unitPrice: 0, selectedAmount: 0, leadTimeDays: undefined, imageUrl: '' };
    expect(knownPrice(s)).toBeNull();
    expect(pricingCompleteness(s).missing).toEqual(['vendor', 'price', 'SKU', 'image', 'lead time']);
  });
  test('N/A is exempt', () => {
    expect(pricingCompleteness({ ...base, isNotApplicable: true }).exempt).toBe(true);
  });
});

describe('ready-to-send + PO blockers', () => {
  test('proposed with spec is eligible; already-sent/TBD/no-spec are blocked', () => {
    expect(readyToSend(base).eligible).toBe(true);
    expect(readyToSend({ ...base, clientApprovalStatus: 'Checking w/ Client' }).blockers.join()).toMatch(/already sent/);
    expect(readyToSend({ ...base, isTBD: true }).eligible).toBe(false);
    expect(readyToSend({ ...base, productUrl: '', items: [] }).blockers.join()).toMatch(/no option/);
    expect(readyToSend({ ...base, pipelineStatus: 'approved' }).eligible).toBe(false);
  });
  test('missing vendor or unknown price blocks PO', () => {
    expect(purchaseBlockers({ ...base, vendor: '' }).join()).toMatch(/no vendor/);
    expect(purchaseBlockers({ ...base, selectedAmount: 0, unitPrice: 0 }).join()).toMatch(/price unknown/);
    expect(purchaseBlockers(base)).toEqual([]);
  });
  test('change after approval is detected and blocks PO', () => {
    const s = {
      ...base, pipelineStatus: 'approved', sku: 'F-2',
      approvalHistory: [{ version: 1, approvedBy: 'c', approvedByName: 'Client', approvedAt: '2026-12-01',
        snapshot: { itemName: base.itemName, room: 'Kitchen', category: 'Plumbing', vendor: 'Acme',
          sku: 'F-1', manufacturer: null, unitPrice: 100, quantity: 2, selectedAmount: 200, leadTimeDays: 14 } }],
    };
    expect(changedSinceApproval(s)).toEqual(['SKU']);
    expect(purchaseBlockers(s).join()).toMatch(/changed since approval/);
  });
});

describe('search/filter/summary at scale', () => {
  const list: any[] = [
    base,
    { ...base, id: 's2', itemName: 'Shower tile', room: 'Primary Bath', category: 'Tile', sku: 'T-9', vendor: '', clientApprovalStatus: 'Checking w/ Client', items: [{ id: 'o1' }, { id: 'o2' }] },
    { ...base, id: 's3', itemName: 'Range', room: 'Kitchen', category: 'Appliances', pipelineStatus: 'approved' },
  ];
  test('multi-word search + room/category/status/completeness filters', () => {
    const f = { query: '', status: 'all', room: 'all', category: 'all', completeness: 'all' };
    expect(filterSelections(list, { ...f, query: 'kitchen faucet' }).map((x) => x.id)).toEqual(['s1']);
    expect(filterSelections(list, { ...f, room: 'Kitchen' })).toHaveLength(2);
    expect(filterSelections(list, { ...f, status: 'awaiting-client' }).map((x) => x.id)).toEqual(['s2']);
    expect(filterSelections(list, { ...f, completeness: 'missing-vendor' }).map((x) => x.id)).toEqual(['s2']);
  });
  test('summary counts statuses, options, readiness', () => {
    const sum = summarizeSelections(list);
    expect(sum.total).toBe(3);
    expect(sum.byStatus.proposed).toBe(2);
    expect(sum.byStatus.approved).toBe(1);
    expect(sum.awaitingClient).toBe(1);
    expect(sum.optionCount).toBe(2);
    expect(sum.readyCount).toBe(1);
  });
});

describe('proposal normalization + sign guards', () => {
  test('accepts wrapped payloads, unknown total stays null', () => {
    const [pr] = normalizeProposals([{ id: 'p1', status: 'pending', items: [{ selectionId: 'a' }, { selectionId: 'b' }] }]);
    expect(pr.id).toBe('p1');
    expect(pr.items).toHaveLength(2);
    expect(pr.totalAmount).toBeNull();
    expect(proposalIsOpen(pr)).toBe(true);
    expect(normalizeProposals(null)).toEqual([]);
    expect(normalizeProposals([{ nope: true }])).toEqual([]);
  });
  const ok = { decision: 'approved' as const, signatureType: 'typed' as const,
    typedName: 'Jane Client', drawnDataUrl: null, comment: '', consent: true, exceptions: [] };
  test('valid typed approval builds backend decision body', () => {
    const built: any = buildSignPayload({ ...ok, idempotencyKey: 'sign-test-123' });
    expect(built.body.decision).toBe('approve');
    expect(built.body.signature).toEqual({ type: 'typed', typedName: 'Jane Client' });
    expect(built.body.signatureType).toBe('typed');
    expect(built.body.signatureData).toBe('Jane Client');
    expect(built.body.consent).toBe(true);
    expect(built.body.intentAcknowledged).toBe(true);
    expect(built.body.consentVersion).toBe('selection-esign-v1');
    expect(built.body.idempotencyKey).toBe('sign-test-123');
    expect(built.body.exceptions).toEqual([]);
  });
  test('refuses no-consent, one-word name, blank drawing, commentless rejection', () => {
    expect(buildSignPayload({ ...ok, consent: false })).toHaveProperty('error');
    expect(buildSignPayload({ ...ok, typedName: 'Jane' })).toHaveProperty('error');
    expect(buildSignPayload({ ...ok, signatureType: 'drawn', drawnDataUrl: null })).toHaveProperty('error');
    expect(buildSignPayload({ ...ok, decision: 'rejected' })).toHaveProperty('error');
  });
  test('exceptions ride in comment and additive field', () => {
    const built: any = buildSignPayload({ ...ok, exceptions: [{ id: 'a', label: 'Faucet' }] });
    expect(built.body.comment).toMatch(/do NOT approve these items: Faucet/);
    expect(built.body.exceptions).toEqual([
      { selectionId: 'a', action: 'reject', comment: 'Client exception: Faucet' }]);
  });
  test('comment-only payload decides nothing and needs a comment', () => {
    const built: any = buildCommentPayload({ comment: ' Warmer tone? ', idempotencyKey: 'comment-test-1' });
    expect(built.body).toEqual({ decision: 'comment', comment: 'Warmer tone?', idempotencyKey: 'comment-test-1' });
    expect(buildCommentPayload({ comment: '  ' })).toHaveProperty('error');
  });
  test('expiry closes an open packet and labels plainly; images normalize', () => {
    const now = Date.parse('2026-12-20T12:00:00Z');
    const [live] = normalizeProposals([{ id: 'p2', status: 'pending',
      expiresAtIso: '2026-12-27T12:00:00Z', commentCount: 2,
      items: [{ selectionId: 'a', imageUrl: 'https://x/a.jpg' }] }]);
    expect(proposalIsOpen(live, now)).toBe(true);
    expect(proposalExpiryLabel(live, now)).toMatch(/7 days left/);
    expect(live.items[0].imageUrl).toBe('https://x/a.jpg');
    expect(live.commentCount).toBe(2);
    const [dead] = normalizeProposals([{ id: 'p3', status: 'pending',
      expiresAtIso: '2026-12-19T12:00:00Z', items: [{ selectionId: 'a' }] }]);
    expect(proposalIsExpired(dead, now)).toBe(true);
    expect(proposalIsOpen(dead, now)).toBe(false);
    expect(proposalExpiryLabel(dead, now)).toMatch(/expired 2026-12-19/);
  });
});
