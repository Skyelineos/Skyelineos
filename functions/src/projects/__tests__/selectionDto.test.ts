/**
 * Selections hotfix (Dec 16 2026) — field-strip regression tests.
 *
 * A sub reading SSOT selections via the API used to receive the full doc
 * (allowance, item/option costs, every vendor's bid). These tests pin the
 * allowlist DTO: sub = spec only, client = spec + client-facing money,
 * staff/designer unchanged, unknown role fails closed to spec-only.
 *
 * RUN: npm run test:bids-security (functions jest config).
 */
import { describe, test, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import {
  sanitizeSelectionForRole,
  subSelectionSummary,
  clientSelectionSummary,
} from '../selectionDto';

const FULL_SELECTION: Record<string, any> = {
  id: 'sel1',
  projectId: 'projA',
  floor: 'Main Floor',
  room: 'Kitchen',
  category: 'Tile',
  area: 'Backsplash',
  orderStatus: 'Not Ordered',
  inSsot: true,
  // financial / internal — must never reach a sub; bids/actualCost/etc.
  // must not reach the client either
  allowanceAmount: 5000,
  allowanceUnit: 'lump sum',
  actualCost: 4200,
  selectedAmount: 6100,
  varianceAmount: 1100,
  approvedOverage: 1100,
  bids: [
    { id: 'b1', vendorName: 'TileCo', vendorEmail: 'a@tile.co', vendorPhone: '555', amount: 4000, stage: 'final', status: 'received' },
  ],
  preferredVendorIds: ['v1'],
  acceptedBidId: 'b1',
  costSignoff: { by: 'gc1', at: 'x' },
  gcApproved: true,
  linkedEstimateId: 'est1',
  linkedEstimateLineId: 'line1',
  seededBy: 'admin1',
  approvedByEmail: 'client@example.com',
  // Approval audit history is internal-only (snapshots carry vendor/
  // sku/manufacturer/unitPrice + approver uid); authorization stamps too.
  approvalHistory: [
    {
      version: 1, approvedBy: 'client1', approvedByName: 'Steve',
      approvedAt: '2026-12-17T12:00:00.000Z',
      snapshot: { vendor: 'TileCo', sku: 'T-1', manufacturer: 'Acme', unitPrice: 12.5 },
    },
  ],
  approvalVersion: 1,
  purchaseAuthorization: 'authorized',
  purchaseAuthorizedBy: 'gc1',
  purchaseAuthorizedByName: 'Tyler',
  purchaseAuthorizedAt: '2026-12-17T13:00:00.000Z',
  clientApprovalStatus: 'Checking w/ Client',
  status: 'pending_approval',
  lifecycle: 'Bids-Received',
  notes: 'internal-ish note',
  comments: [{ id: 'c1', authorId: 'u1', text: 'hi' }],
  items: [
    {
      id: 'i1',
      productName: 'Edward Martin - Leona 24x24',
      vendor: 'Edward Martin',
      size: '24x24',
      costPerUnit: 12.5,
      unit: 'sqft',
      sqftOrQty: 200,
      totalCost: 2500,
      imageUrls: ['https://img/1'],
      status: 'proposed',
      proposedBy: 'designer1',
      fromCatalogId: 'cat1',
    },
  ],
  options: [
    {
      id: 'o1',
      name: 'Option A',
      vendor: 'Edward Martin',
      imageUrl: 'https://img/a',
      costPerUnit: 12.5,
      unit: 'sqft',
      totalCost: 6100,
    },
  ],
  // a field invented tomorrow — allowlist must hide it by default
  futureSecretField: 'nope',
};

const SUB_FORBIDDEN = [
  'allowanceAmount', 'allowanceUnit', 'actualCost', 'selectedAmount',
  'varianceAmount', 'approvedOverage', 'bids', 'preferredVendorIds',
  'acceptedBidId', 'costSignoff', 'gcApproved', 'linkedEstimateId',
  'linkedEstimateLineId', 'seededBy', 'approvedByEmail',
  'approvalHistory', 'approvalVersion', 'purchaseAuthorization',
  'purchaseAuthorizedBy', 'purchaseAuthorizedByName', 'purchaseAuthorizedAt',
  'clientApprovalStatus', 'status', 'lifecycle', 'notes', 'comments',
  'futureSecretField',
];

const CLIENT_FORBIDDEN = [
  'actualCost', 'bids', 'preferredVendorIds', 'acceptedBidId',
  'costSignoff', 'gcApproved', 'linkedEstimateId', 'linkedEstimateLineId',
  'seededBy', 'approvedByEmail', 'approvalHistory',
  'purchaseAuthorizedBy', 'purchaseAuthorizedByName', 'purchaseAuthorizedAt',
  'futureSecretField',
];

describe('selectionDto field-strip', () => {
  test('sub gets spec only — no money, no bids, no approval state', () => {
    const out = sanitizeSelectionForRole('sub', FULL_SELECTION);
    for (const k of SUB_FORBIDDEN) expect(out).not.toHaveProperty(k);
    expect(out.id).toBe('sel1');
    expect(out.room).toBe('Kitchen');
    expect(out.category).toBe('Tile');
    expect(out.items[0].productName).toBe('Edward Martin - Leona 24x24');
    expect(out.items[0]).not.toHaveProperty('costPerUnit');
    expect(out.items[0]).not.toHaveProperty('totalCost');
    expect(out.items[0]).not.toHaveProperty('proposedBy');
    expect(out.items[0]).not.toHaveProperty('fromCatalogId');
    expect(out.options[0].name).toBe('Option A');
    expect(out.options[0]).not.toHaveProperty('costPerUnit');
    expect(out.options[0]).not.toHaveProperty('totalCost');
  });

  test('subcontractor alias and unknown roles fail closed to spec-only', () => {
    for (const role of ['subcontractor', 'pending_gc', '', undefined, null]) {
      const out = sanitizeSelectionForRole(role, FULL_SELECTION);
      expect(out).not.toHaveProperty('allowanceAmount');
      expect(out).not.toHaveProperty('bids');
    }
  });

  test('client keeps client-facing money, loses internal fields', () => {
    const out = sanitizeSelectionForRole('client', FULL_SELECTION);
    for (const k of CLIENT_FORBIDDEN) expect(out).not.toHaveProperty(k);
    expect(out.allowanceAmount).toBe(5000);
    expect(out.approvedOverage).toBe(1100);
    expect(out.clientApprovalStatus).toBe('Checking w/ Client');
    expect(out.items[0].costPerUnit).toBe(12.5);
    expect(out.items[0].totalCost).toBe(2500);
    expect(out.items[0]).not.toHaveProperty('proposedBy');
    expect(out.items[0]).not.toHaveProperty('fromCatalogId');
    expect(out.options[0].totalCost).toBe(6100);
  });

  test('staff and designer get the doc unchanged', () => {
    for (const role of ['admin', 'gc', 'projectManager', 'PM', 'designer']) {
      expect(sanitizeSelectionForRole(role, FULL_SELECTION)).toBe(FULL_SELECTION);
    }
  });

  test('does not mutate the input and tolerates missing items/options', () => {
    const before = JSON.stringify(FULL_SELECTION);
    subSelectionSummary(FULL_SELECTION);
    clientSelectionSummary(FULL_SELECTION);
    expect(JSON.stringify(FULL_SELECTION)).toBe(before);

    const bare = { id: 'x', room: 'Bath' };
    expect(subSelectionSummary(bare)).toEqual({ id: 'x', room: 'Bath' });
    expect(clientSelectionSummary({ ...bare, items: 'junk' as any })).toEqual({ id: 'x', room: 'Bath' });
  });

  // index.ts boots the whole app at import, so its wiring is pinned by
  // source inspection (same pattern as p0Routes.test.ts).
  test('GET selections + approve response are wired through the DTO', () => {
    const indexSrc = fs.readFileSync(path.join(__dirname, '../../index.ts'), 'utf8');
    expect(indexSrc).toContain('sanitizeSelectionForRole(req.projectRole, r)');

    const approveSrc = fs.readFileSync(path.join(__dirname, '../selectionApproveRoute.ts'), 'utf8');
    expect(approveSrc).toContain('sanitizeSelectionForRole(role,');
    expect(approveSrc).not.toContain('...updated.data()');
  });
});
