/**
 * Selection internal split (Dec 16 2026 overnight) — unit tests.
 *
 * Vendor/internal fields must never sit on the client-readable main
 * selection doc. These pin split/merge/has + the DTO interplay: after a
 * split, the main doc (what a direct client read returns) carries no
 * vendor money, and staff merge restores the full shape.
 *
 * RUN: npm run test:bids-security (functions jest config).
 */
import { describe, test, expect } from '@jest/globals';
import {
  SELECTION_INTERNAL_FIELDS,
  splitSelectionInternal,
  hasSelectionInternalFields,
  mergeSelectionInternal,
  mergeStrayInternalFields,
} from '../selectionInternal';
import { sanitizeSelectionForRole } from '../selectionDto';

const FULL: Record<string, any> = {
  id: 'sel1',
  room: 'Kitchen',
  category: 'Tile',
  allowanceAmount: 1000,
  items: [{ id: 'i1', productName: 'Tile', totalCost: 900 }],
  bids: [{ vendorName: 'VendorCo', vendorEmail: 'v@example.com', amount: 4200 }],
  actualCost: 4200,
  costSignoff: { by: 'gc1' },
  gcApproved: true,
  gcApprovedAt: 'x',
  gcApprovedBy: 'gc1',
  preferredVendorIds: ['v1'],
  acceptedBidId: 'b1',
  linkedEstimateId: 'est1',
  linkedEstimateLineId: 'line1',
  seededBy: 'admin1',
  approvedByEmail: 'client@example.com',
  approvalHistory: [
    {
      version: 1, approvedBy: 'client1', approvedByName: 'Steve',
      approvedAt: '2026-12-17T12:00:00.000Z',
      snapshot: { vendor: 'VendorCo', sku: 'V-1', manufacturer: 'Acme', unitPrice: 99 },
    },
  ],
  approvalVersion: 1, // bare counter stays on the main doc
};

describe('splitSelectionInternal', () => {
  test('main doc keeps spec + client money, zero internal fields', () => {
    const { main, internal } = splitSelectionInternal(FULL);
    for (const f of SELECTION_INTERNAL_FIELDS) {
      expect(main).not.toHaveProperty(f);
      expect(internal).toHaveProperty(f);
    }
    expect(main.allowanceAmount).toBe(1000);
    expect(main.gcApproved).toBe(true); // boolean lifecycle signal stays main
    expect(main.items).toEqual(FULL.items);
    expect(JSON.stringify(main)).not.toContain('v@example.com');
    expect(JSON.stringify(main)).not.toContain('4200');
  });

  test('clean doc splits to empty internal; input not mutated', () => {
    const clean = { room: 'Bath', allowanceAmount: 5 };
    const { main, internal } = splitSelectionInternal(clean);
    expect(main).toEqual(clean);
    expect(internal).toEqual({});
    expect(FULL).toHaveProperty('bids');
  });

  test('hasSelectionInternalFields detects stray fields (guard trigger)', () => {
    expect(hasSelectionInternalFields(FULL)).toBe(true);
    expect(hasSelectionInternalFields(splitSelectionInternal(FULL).main)).toBe(false);
    expect(hasSelectionInternalFields(null)).toBe(false);
    expect(hasSelectionInternalFields({ bids: [] })).toBe(true);
  });

  test('staff merge restores full shape, drops internalMovedAt', () => {
    const { main, internal } = splitSelectionInternal(FULL);
    const merged = mergeSelectionInternal(main, { ...internal, internalMovedAt: 't' });
    expect(merged).toEqual(FULL);
    expect(mergeSelectionInternal(main, null)).toEqual(main);
  });

  test('stray merge never overwrites existing internal data; bids union by id', () => {
    const existing = {
      bids: [{ id: 'b1', amount: 4200 }, { id: 'b2', amount: 4300 }],
      costSignoff: { by: 'gc-new' },
      actualCost: 4200,
    };
    const stray = {
      bids: [{ id: 'b1', amount: 1 }, { id: 'b3', amount: 4400 }],
      costSignoff: { by: 'stale' },
      acceptedBidId: 'b2',
    };
    const merged = mergeStrayInternalFields(existing, stray);
    expect(merged.bids).toEqual([
      { id: 'b1', amount: 4200 }, { id: 'b2', amount: 4300 }, { id: 'b3', amount: 4400 },
    ]);
    expect(merged.costSignoff).toEqual({ by: 'gc-new' });
    expect(merged.actualCost).toBe(4200);
    expect(merged.acceptedBidId).toBe('b2'); // absent field fills
    expect(mergeStrayInternalFields(null, stray)).toEqual(stray);
  });

  test('stray approvalHistory unions by version, internal entry wins', () => {
    const existing = {
      approvalHistory: [{ version: 1, approvedBy: 'client1', snapshot: { sku: 'real' } }],
    };
    const stray = {
      approvalHistory: [
        { version: 1, approvedBy: 'forged', snapshot: { sku: 'fake' } },
        { version: 2, approvedBy: 'client1', snapshot: { sku: 'v2' } },
      ],
    };
    const merged = mergeStrayInternalFields(existing, stray);
    expect(merged.approvalHistory).toEqual([
      { version: 1, approvedBy: 'client1', snapshot: { sku: 'real' } },
      { version: 2, approvedBy: 'client1', snapshot: { sku: 'v2' } },
    ]);
    // Split: history never on main, version counter stays.
    const { main, internal } = splitSelectionInternal(FULL);
    expect(main).not.toHaveProperty('approvalHistory');
    expect(main.approvalVersion).toBe(1);
    expect(internal.approvalHistory).toHaveLength(1);
    expect(JSON.stringify(main)).not.toContain('VendorCo');
  });

  test('client/sub DTOs over the split main doc expose no vendor money', () => {
    const { main } = splitSelectionInternal(FULL);
    for (const role of ['client', 'sub', 'unknown-role']) {
      const out = sanitizeSelectionForRole(role, main);
      expect(JSON.stringify(out)).not.toContain('v@example.com');
      expect(out).not.toHaveProperty('bids');
      expect(out).not.toHaveProperty('actualCost');
    }
  });
});
