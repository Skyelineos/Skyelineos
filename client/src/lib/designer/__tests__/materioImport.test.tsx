import { parseMaterioCsv, buildReviewQueue, approvedImportPayloads, materioImportId, reconcileMaterioImport } from '../materioCsv';

const csv = [
  'Item,Room,Category,Vendor,SKU,Price,Quantity,Total',
  'Faucet,Kitchen,Plumbing,Acme,F-1,100,2,200',
  'Sink,Kitchen,Plumbing,Acme,S-1,300,1,300',
].join('\n');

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
  });
});
