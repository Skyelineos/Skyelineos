import {
  parseMaterioCsv,
  buildReviewQueue,
  approvedImportPayloads,
  materioImportId,
  reconcileMaterioImport,
  groupMaterioItems,
  buildMaterioSelectionPayloads,
  mapMaterioStatus,
  MATERIO_MAIN_FIELDS,
  MATERIO_OPTION_FIELDS,
} from '../materioCsv';

const csv = [
  'Item,Room,Category,Vendor,SKU,Price,Quantity,Total',
  'Faucet,Kitchen,Plumbing,Acme,F-1,100,2,200',
  'Sink,Kitchen,Plumbing,Acme,S-1,300,1,300',
].join('\n');

// Real Materio export shape (Dec 20 2026 Gardanier export headers).
const HEADER =
  'Tag,Location,Category,Item Name,Status,Product,Finish,Dimensions,' +
  'SKU / Model,Estimated price,Selection material cost,' +
  'Selection shipping cost,Selection delivery cost,Selection labor cost,' +
  'Selection service cost,Selection total internal cost,Markup,Markup %,' +
  'Client price,Client sales tax,Quantity to order,Unit,' +
  'Waste factor included,Vendor,Lead time,Notes,Internal notes,URL';

function materioRow(overrides: Record<string, string> = {}): string {
  const cols = [
    '', 'Kitchen', 'Plumbing', 'Faucet', 'OPEN', 'N/A - Options Needed',
    '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '',
    '', '', '', '', '',
  ];
  const names = HEADER.split(',');
  for (const [k, v] of Object.entries(overrides)) {
    const i = names.indexOf(k);
    if (i < 0) throw new Error(`unknown column ${k}`);
    cols[i] = v.includes(',') || v.includes('"') ? `"${v.replace(/"/g, '""')}"` : v;
  }
  return cols.join(',');
}

const materioCsv = [
  HEADER,
  // OPEN placeholder — options still needed, price unknown (blank).
  materioRow(),
  // APPROVED single option, priced with markup + internal notes.
  materioRow({
    Location: 'Basement 1/2 Bathroom', 'Item Name': 'Faucet',
    Status: 'APPROVED', Product: 'Water Creation Faucet',
    Finish: 'Oil-Rubbed Bronze', 'SKU / Model': 'F2-0012',
    'Estimated price': '$235.20', 'Selection material cost': '$196',
    'Selection shipping cost': '$0', 'Selection delivery cost': '$0',
    'Selection labor cost': '$0', 'Selection service cost': '$0',
    'Selection total internal cost': '$196', Markup: '$39.20',
    'Markup %': '20%', 'Client price': '$235.20', 'Client sales tax': '$0',
    'Quantity to order': '1.00', Unit: 'unit(s)', Vendor: 'Water Creation',
    Notes: 'Client-facing note', 'Internal notes': 'SECRET internal note',
    URL: 'https://example.com/faucet',
  }),
  // APPROVED with explicit $0 — stated zero, not unknown.
  materioRow({
    Location: 'Exterior', Category: 'Exterior Finishes',
    'Item Name': 'Stucco Color', Status: 'APPROVED',
    Product: '962 Gray Mist', 'Client price': '$0',
    'Selection total internal cost': '$0', 'Quantity to order': '1.00',
    Unit: 'unit(s)', Vendor: 'Benjamin Moore',
  }),
  // APPROVAL_REQUESTED with two options; one priced, one blank price.
  materioRow({
    Location: 'Entry', Category: 'Flooring',
    'Item Name': 'Entry Flooring', Status: 'APPROVAL_REQUESTED',
    Product: 'Monarch Plank Herringbone', 'Client price': '$1,000',
    'Selection total internal cost': '$800', Markup: '$200',
    'Markup %': '25%', 'Quantity to order': '2.00', Unit: 'sqft',
    Vendor: 'Floor Co',
  }),
  materioRow({
    Location: 'Entry', Category: 'Flooring',
    'Item Name': 'Entry Flooring', Status: 'APPROVAL_REQUESTED',
    Product: "Noble's Way Osage", 'Quantity to order': '2.00', Unit: 'sqft',
  }),
].join('\n');

const payloadOpts = {
  projectId: 'proj1',
  batchId: 'materio-testbatch',
  fileHash: 'abc123',
  importedAtIso: '2026-12-20T00:00:00.000Z',
};

describe('materio import idempotency + reconciliation', () => {
  it('deterministic id stable across parses', () => {
    const a = parseMaterioCsv(csv).rows[0];
    const b = parseMaterioCsv(csv).rows[0];
    expect(materioImportId(a)).toBe(materioImportId(b));
    expect(materioImportId(a)).not.toBe(materioImportId(parseMaterioCsv(csv).rows[1]));
  });
  it('create payloads carry deterministic ids; retry produces same ids', () => {
    const q = buildReviewQueue(parseMaterioCsv(csv).rows, []);
    const approved = new Set(q.map((e) => e.row.rowNumber));
    const p1 = approvedImportPayloads(q, approved);
    const p2 = approvedImportPayloads(q, approved);
    expect(p1.map((p) => p.selectionId)).toEqual(p2.map((p) => p.selectionId));
    expect(p1.every((p) => p.selectionId?.startsWith('materio-'))).toBe(true);
  });
  it('reconciliation totals match CSV', () => {
    const q = buildReviewQueue(parseMaterioCsv(csv).rows, []);
    const approved = new Set(q.map((e) => e.row.rowNumber));
    const r = reconcileMaterioImport(q, approved);
    expect(r.creates).toBe(2);
    expect(r.csvTotal).toBe(500);
    expect(r.payloadTotal).toBe(500);
    expect(r.totalMatches).toBe(true);
    expect(r.unknownPriceRows).toBe(0);
  });
});

describe('real Materio export parsing', () => {
  const parsed = parseMaterioCsv(materioCsv);

  it('maps real headers: Item Name is the item, Product is the option', () => {
    expect(parsed.fatalError).toBeNull();
    expect(parsed.unmappedHeaders).toEqual([]);
    const faucet = parsed.rows[1];
    expect(faucet.itemName).toBe('Faucet');
    expect(faucet.productName).toBe('Water Creation Faucet');
    expect(faucet.room).toBe('Basement 1/2 Bathroom');
    expect(faucet.sku).toBe('F2-0012');
    expect(faucet.materioStatus).toBe('APPROVED');
    expect(faucet.claimedStatus).toBe('approved');
  });

  it('blank price is unknown (null), explicit $0 is a stated zero', () => {
    const open = parsed.rows[0];
    expect(open.clientPrice).toBeNull();
    expect(open.selectedAmount).toBeNull();
    expect(open.unitPrice).toBeNull();
    expect(open.pricingState).toBe('unknown');
    expect(open.isPlaceholderOption).toBe(true);

    const zero = parsed.rows[2];
    expect(zero.clientPrice).toBe(0);
    expect(zero.selectedAmount).toBe(0);
    expect(zero.pricingState).toBe('zero');

    const priced = parsed.rows[1];
    expect(priced.pricingState).toBe('priced');
    expect(priced.selectedAmount).toBe(235.2);
    expect(priced.totalInternalCost).toBe(196);
    expect(priced.markup).toBe(39.2);
    expect(priced.markupPct).toBe(20);
  });

  it('client price is the extended total; unit price divides by quantity', () => {
    const opt = parsed.rows[3];
    expect(opt.selectedAmount).toBe(1000);
    expect(opt.quantity).toBe(2);
    expect(opt.unitPrice).toBe(500);
  });

  it('groups option rows by location + category + item name', () => {
    const items = groupMaterioItems(parsed.rows);
    expect(items).toHaveLength(4);
    const entry = items.find((i) => i.itemName === 'Entry Flooring')!;
    expect(entry.rows).toHaveLength(2);
    expect(entry.optionRows).toHaveLength(2);
    expect(entry.materioStatus).toBe('APPROVAL_REQUESTED');
    const kitchen = items.find((i) => i.room === 'Kitchen')!;
    expect(kitchen.needsOptions).toBe(true);
    expect(kitchen.optionRows).toHaveLength(0);
  });

  it('options of one item are not in-file duplicates in the review queue', () => {
    const q = buildReviewQueue(parsed.rows, []);
    expect(q.filter((e) => e.match === 'duplicate-in-file')).toHaveLength(0);
  });
});

describe('status mapping', () => {
  it('OPEN → proposed / Pending Options', () => {
    expect(mapMaterioStatus('OPEN')).toEqual({
      pipelineStatus: 'proposed',
      clientApprovalStatus: 'Pending Options',
      status: 'proposed',
    });
  });
  it('APPROVAL_REQUESTED → proposed / Checking w/ Client', () => {
    expect(mapMaterioStatus('APPROVAL_REQUESTED')).toEqual({
      pipelineStatus: 'proposed',
      clientApprovalStatus: 'Checking w/ Client',
      status: 'pending_approval',
    });
  });
  it('APPROVED → approved / Approved', () => {
    expect(mapMaterioStatus('APPROVED')).toEqual({
      pipelineStatus: 'approved',
      clientApprovalStatus: 'Approved',
      status: 'approved',
    });
  });
});

describe('buildMaterioSelectionPayloads', () => {
  const payloads = buildMaterioSelectionPayloads(
    parseMaterioCsv(materioCsv).rows, payloadOpts
  );
  const byItem = (name: string) =>
    payloads.find((p) => p.item.itemName === name)!;

  it('one payload per item, unique deterministic selection + option ids', () => {
    expect(payloads).toHaveLength(4);
    const ids = payloads.map((p) => p.selectionId);
    expect(new Set(ids).size).toBe(ids.length);
    const again = buildMaterioSelectionPayloads(
      parseMaterioCsv(materioCsv).rows, payloadOpts
    );
    expect(again.map((p) => p.selectionId)).toEqual(ids);
    const entry = byItem('Entry Flooring');
    const optIds = (entry.main.options as any[]).map((o) => o.id);
    expect(new Set(optIds).size).toBe(2);
    expect(optIds.every((id: string) => id.startsWith('opt-'))).toBe(true);
  });

  it('OPEN placeholder: needs options, unknown price, PO blocked', () => {
    const p = byItem('Faucet'); // Kitchen OPEN one (first Faucet item)
    const kitchen = payloads.find((x) => x.item.room === 'Kitchen')!;
    expect(kitchen.main.pipelineStatus).toBe('proposed');
    expect(kitchen.main.clientApprovalStatus).toBe('Pending Options');
    expect(kitchen.main.options).toEqual([]);
    expect(kitchen.main.selectedOptionId).toBeNull();
    expect(kitchen.main.selectedAmount).toBeNull();
    expect(kitchen.main.pricingState).toBe('unknown');
    expect(kitchen.main.pricingComplete).toBe(false);
    expect(kitchen.main.needsOptions).toBe(true);
    expect(kitchen.main.vendorMissing).toBe(true);
    expect(kitchen.main.poBlocked).toBe(true);
    expect(kitchen.main.poBlockReasons).toEqual(
      expect.arrayContaining([
        'needs_options', 'missing_vendor', 'unknown_price',
        'not_approved', 'purchase_not_authorized',
      ])
    );
    expect(p).toBeDefined();
  });

  it('APPROVED: approved status, selected option, unsigned legacy audit', () => {
    const p = payloads.find((x) => x.item.room === 'Basement 1/2 Bathroom')!;
    expect(p.main.pipelineStatus).toBe('approved');
    expect(p.main.clientApprovalStatus).toBe('Approved');
    expect(p.main.designStatus).toBe('approved');
    expect(p.main.selectedAmount).toBe(235.2);
    expect(p.main.vendor).toBe('Water Creation');
    expect(p.main.approvalVersion).toBe(1);
    // No fabricated client approver or approval date.
    expect(p.main.approvedBy).toBe('materio-import');
    expect(p.main.approvedAtIso).toBeNull();
    const history = (p.internal as any).approvalHistory;
    expect(history).toHaveLength(1);
    expect(history[0].source).toBe('materio-import');
    expect(history[0].signatureStatus).toBe('unsigned_legacy');
    expect(history[0].approvedAt).toBeNull();
    expect(history[0].snapshot.selectedAmount).toBe(235.2);
    const options = p.main.options as any[];
    expect(options).toHaveLength(1);
    expect(p.main.selectedOptionId).toBe(options[0].id);
    expect(options[0].totalCost).toBe(235.2);
    expect(options[0].costPerUnit).toBe(235.2);
  });

  it('APPROVAL_REQUESTED: options for the client, nothing pre-selected', () => {
    const p = byItem('Entry Flooring');
    expect(p.main.pipelineStatus).toBe('proposed');
    expect(p.main.clientApprovalStatus).toBe('Checking w/ Client');
    expect(p.main.status).toBe('pending_approval');
    expect(p.main.selectedOptionId).toBeNull();
    const options = p.main.options as any[];
    expect(options).toHaveLength(2);
    expect(options[0].totalCost).toBe(1000);
    expect(options[0].costPerUnit).toBe(500);
    // Unpriced option: null, never a fabricated $0 the approve route
    // would price as free.
    expect(options[1].totalCost).toBeNull();
    expect(options[1].costPerUnit).toBeNull();
    expect(options[1].pricingState).toBe('unknown');
    expect(p.main.pricingComplete).toBe(false);
    expect(p.main.poBlockReasons).toEqual(
      expect.arrayContaining(['no_selected_option', 'unknown_price'])
    );
  });

  it('explicit $0 approved item is zero-priced and PO-blocked, not unknown', () => {
    const p = byItem('Stucco Color');
    expect(p.main.pipelineStatus).toBe('approved');
    expect(p.main.selectedAmount).toBe(0);
    expect(p.main.pricingState).toBe('zero');
    expect(p.main.pricingComplete).toBe(true);
    expect(p.main.poBlockReasons).toContain('zero_price_unconfirmed');
    expect(p.main.poBlockReasons).not.toContain('unknown_price');
  });

  it('purchase is never authorized by import, whatever the status', () => {
    for (const p of payloads) {
      expect(p.main.purchaseAuthorization).toBe('not_authorized');
      expect(p.main.purchaseAuthorizedBy).toBeNull();
      expect(p.main.poBlocked).toBe(true);
    }
  });

  it('internal pricing/notes never leak onto the main doc (allowlist)', () => {
    for (const p of payloads) {
      for (const key of Object.keys(p.main)) {
        expect(MATERIO_MAIN_FIELDS).toContain(key);
      }
      for (const option of p.main.options as any[]) {
        for (const key of Object.keys(option)) {
          expect(MATERIO_OPTION_FIELDS).toContain(key);
        }
      }
      const mainJson = JSON.stringify(p.main);
      expect(mainJson).not.toContain('SECRET internal note');
      expect(mainJson).not.toContain('internalNotes');
      expect(mainJson).not.toContain('totalInternalCost');
      expect(mainJson).not.toContain('markup');
      expect(mainJson).not.toContain('materialCost');
      expect(mainJson).not.toContain('approvalHistory');
    }
    // …and the internal payload preserves them for staff.
    const p = payloads.find((x) => x.item.room === 'Basement 1/2 Bathroom')!;
    const internal = p.internal as any;
    expect(internal.internalNotes).toBe('SECRET internal note');
    expect(internal.materioImport.rows[0].totalInternalCost).toBe(196);
    expect(internal.materioImport.rows[0].markup).toBe(39.2);
    expect(internal.materioImport.rows[0].markupPct).toBe(20);
    expect(internal.materioImport.batchId).toBe('materio-testbatch');
    expect(internal.materioImport.fileHash).toBe('abc123');
    expect(internal.materioImport.workflowAudit[0].action)
      .toBe('imported_from_materio');
  });

  it('room string preserved; roomId filled only on a name match', () => {
    const withRooms = buildMaterioSelectionPayloads(
      parseMaterioCsv(materioCsv).rows,
      { ...payloadOpts, roomIdByName: new Map([['kitchen', 'room-kitchen']]) }
    );
    const kitchen = withRooms.find((x) => x.item.room === 'Kitchen')!;
    expect(kitchen.main.room).toBe('Kitchen');
    expect(kitchen.main.roomId).toBe('room-kitchen');
    const entry = withRooms.find((x) => x.item.room === 'Entry')!;
    expect(entry.main.room).toBe('Entry');
    expect(entry.main.roomId).toBeNull();
  });
});
