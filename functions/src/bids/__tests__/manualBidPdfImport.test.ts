/**
 * Manual bid PDF-import tests (Dec 16, 2026).
 *
 * Pins the pure helpers behind "Scan PDF with AI" in
 * RecordManualBidModal: line-item/extraction sanitizers on the
 * record-manual route, and the extraction normalizer carrying
 * company address/email/phone + scope summary.
 */
import { describe, test, expect } from '@jest/globals';
import { sanitizeManualLineItems, sanitizeExtraction } from '../recordManualBidRoute';
import { normalizeBid } from '../analyzeBidsRoute';

describe('sanitizeManualLineItems', () => {
  test('absent line items -> empty (backward compatible)', () => {
    expect(sanitizeManualLineItems(undefined)).toEqual([]);
    expect(sanitizeManualLineItems(null)).toEqual([]);
  });

  test('valid rows pass through with defaults', () => {
    const out = sanitizeManualLineItems([
      { description: 'Framing labor', total: 42000 },
      { description: 'Lumber package', qty: 2, unit: 'lot', unit_cost: '$5,000' },
    ]);
    expect(out).toHaveLength(2);
    expect(out![0]).toMatchObject({ description: 'Framing labor', qty: 1, unit: 'lump sum', total: 42000 });
    expect(out![1]).toMatchObject({ qty: 2, unitCost: 5000, total: 10000 });
  });

  test('malformed payloads are rejected, not written', () => {
    expect(sanitizeManualLineItems('nope')).toBeNull();
    expect(sanitizeManualLineItems([{ total: 5 }])).toBeNull();
    expect(sanitizeManualLineItems([{ description: 'x', total: -5 }])).toBeNull();
    expect(sanitizeManualLineItems(Array.from({ length: 201 }, () => ({ description: 'x' })))).toBeNull();
  });
});

describe('sanitizeExtraction', () => {
  test('only pdf_ai provenance with known confidence survives', () => {
    expect(sanitizeExtraction({ source: 'pdf_ai', confidence: 'high', fileName: 'bid.pdf' }))
      .toEqual({ source: 'pdf_ai', confidence: 'high', fileName: 'bid.pdf' });
    expect(sanitizeExtraction({ source: 'portal', confidence: 'high' })).toBeNull();
    expect(sanitizeExtraction(null)).toBeNull();
    expect(sanitizeExtraction({ source: 'pdf_ai', confidence: 'certain' }))
      .toEqual({ source: 'pdf_ai' });
  });
});

describe('normalizeBid company fields', () => {
  test('address/email/phone/scope summary carried through', () => {
    const bid = normalizeBid({
      vendor_name: 'Tradez LLC',
      vendor_address: '123 Main St, Provo, UT',
      vendor_email: 'damien@example.com',
      vendor_phone: '385-555-0100',
      scope_summary: 'Frame the house per plans.',
      base_bid_total: '125,000',
      line_items: [{ description: 'Framing', total: 125000 }],
    });
    expect(bid.vendor_address).toBe('123 Main St, Provo, UT');
    expect(bid.vendor_email).toBe('damien@example.com');
    expect(bid.vendor_phone).toBe('385-555-0100');
    expect(bid.scope_summary).toBe('Frame the house per plans.');
    expect(bid.base_bid_total).toBe(125000);
  });

  test('missing fields normalize to null, not undefined', () => {
    const bid = normalizeBid({ vendor_name: 'X' });
    expect(bid.vendor_address).toBeNull();
    expect(bid.scope_summary).toBeNull();
  });
});

describe('normalizeBid garbage rejection (smoke, Dec 17)', () => {
  test('non-object extraction falls back to low-confidence manual review', () => {
    for (const junk of [null, undefined, 'bid text', 42, true]) {
      const bid = normalizeBid(junk);
      expect(bid.vendor_name).toBeNull();
      expect(bid.base_bid_total).toBeNull();
      expect(bid.line_items).toEqual([]);
      expect(bid.confidence).toBe('low');
      expect(bid.notes).toMatch(/review the PDF manually/);
    }
  });

  test('negative / boolean / array amounts never become a bid price', () => {
    // Before this round: -5000 stayed -5000, true became $1, [] became $0.
    expect(normalizeBid({ vendor_name: 'X', base_bid_total: -5000 }).base_bid_total).toBeNull();
    expect(normalizeBid({ vendor_name: 'X', base_bid_total: true }).base_bid_total).toBeNull();
    expect(normalizeBid({ vendor_name: 'X', base_bid_total: [] }).base_bid_total).toBeNull();
    expect(normalizeBid({ vendor_name: 'X', base_bid_total: 'not a price' }).base_bid_total).toBeNull();
    expect(normalizeBid({ vendor_name: 'X', base_bid_total: '$1,250.50' }).base_bid_total).toBe(1250.5);
  });

  test('negative line-item money is nulled; deductive alternate stays signed', () => {
    const bid = normalizeBid({
      vendor_name: 'Tradez LLC',
      base_bid_total: 100000,
      line_items: [
        { description: 'Framing', qty: -2, unit_cost: -50, total: -100 },
        { description: 'Trusses', qty: 1, unit_cost: 20000, total: 20000 },
        'garbage row',
        { description: '', total: null },
      ],
      allowances: [{ description: 'Fixtures', amount: -3000 }],
      alternates: [{ description: 'Deduct: no garage finish', amount: -8000 }],
    });
    expect(bid.line_items).toHaveLength(2);
    expect(bid.line_items[0]).toMatchObject({ qty: null, unit_cost: null, total: null });
    expect(bid.line_items[1]).toMatchObject({ total: 20000 });
    expect(bid.allowances[0].amount).toBeNull();
    expect(bid.alternates[0].amount).toBe(-8000);
  });

  test('boolean/array line-item amounts reject the manual payload', () => {
    expect(sanitizeManualLineItems([{ description: 'x', total: true }])).toBeNull();
    expect(sanitizeManualLineItems([{ description: 'x', qty: [] }])).toBeNull();
    expect(sanitizeManualLineItems([{ description: 'x', total: '  ' }])).toBeNull();
  });
});
