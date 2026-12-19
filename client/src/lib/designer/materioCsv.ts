// Materio bridge — CSV import with a human review queue (pure logic).
//
// Materio has no API integration here; the bridge is its CSV export. This
// module only PARSES and MATCHES. Nothing is written to Firestore from here:
// the UI shows the review queue, a human approves rows, and only then does
// the caller write the approved payloads (see approvedImportPayloads).
//
// Header matching is alias-based because export column names vary; unknown
// columns are reported, never guessed into a field.

import {
  derivePipelineStatus,
  type PipelineSelection,
  type SelectionPipelineStatus,
} from '@/lib/selections/pipeline';

export interface MaterioRow {
  /** 1-based data row number in the file (header is row 0). */
  rowNumber: number;
  itemName: string;
  room: string | null;
  category: string | null;
  vendor: string | null;
  sku: string | null;
  manufacturer: string | null;
  unitPrice: number | null;
  quantity: number | null;
  selectedAmount: number | null;
  leadTimeDays: number | null;
  productUrl: string | null;
  notes: string | null;
  /** Pipeline status claimed by the file, if any. Imported rows always land
   *  as 'proposed' regardless — approval happens in SkyelineOS, not by CSV. */
  claimedStatus: SelectionPipelineStatus | null;
  errors: string[];
}

export interface MaterioParseResult {
  rows: MaterioRow[];
  /** Headers we could not map to a field (shown to the reviewer). */
  unmappedHeaders: string[];
  fatalError: string | null;
}

const HEADER_ALIASES: Record<string, keyof MaterioRow | 'status'> = {
  item: 'itemName', itemname: 'itemName', name: 'itemName', product: 'itemName',
  productname: 'itemName', selection: 'itemName', title: 'itemName',
  description: 'itemName',
  room: 'room', area: 'room', space: 'room', location: 'room',
  category: 'category', type: 'category', trade: 'category',
  vendor: 'vendor', supplier: 'vendor', retailer: 'vendor', store: 'vendor',
  sku: 'sku', model: 'sku', modelnumber: 'sku', itemnumber: 'sku',
  productcode: 'sku', mpn: 'sku',
  manufacturer: 'manufacturer', brand: 'manufacturer', make: 'manufacturer',
  unitprice: 'unitPrice', price: 'unitPrice', cost: 'unitPrice',
  unitcost: 'unitPrice',
  quantity: 'quantity', qty: 'quantity', count: 'quantity',
  total: 'selectedAmount', totalprice: 'selectedAmount',
  extendedprice: 'selectedAmount', amount: 'selectedAmount',
  leadtime: 'leadTimeDays', leadtimedays: 'leadTimeDays', lead: 'leadTimeDays',
  url: 'productUrl', producturl: 'productUrl', link: 'productUrl',
  notes: 'notes', note: 'notes', comments: 'notes',
  status: 'status',
};

function normHeader(h: string): string {
  return h.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Minimal RFC-4180 CSV parser: quoted fields, embedded commas/newlines,
 *  doubled quotes, CRLF. Returns rows of raw string cells. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell); cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      rows.push(row); row = [];
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

function parseMoney(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseLeadDays(raw: string): number | null {
  const m = raw.match(/(\d+(?:\.\d+)?)\s*(week|wk|day|d)?/i);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  return /week|wk/i.test(m[2] || '') ? Math.round(n * 7) : Math.round(n);
}

const STATUS_WORDS: Record<string, SelectionPipelineStatus> = {
  proposed: 'proposed', pending: 'proposed', inreview: 'proposed',
  approved: 'approved', ordered: 'ordered', delivered: 'delivered',
  installed: 'installed',
};

export function parseMaterioCsv(text: string): MaterioParseResult {
  const table = parseCsv(text);
  if (table.length < 2) {
    return { rows: [], unmappedHeaders: [], fatalError: 'CSV needs a header row plus at least one data row.' };
  }
  const headers = table[0].map((h) => h.trim());
  const fieldByCol: (keyof MaterioRow | 'status' | null)[] = headers.map(
    (h) => HEADER_ALIASES[normHeader(h)] ?? null
  );
  const unmappedHeaders = headers.filter((_, i) => !fieldByCol[i]);
  if (!fieldByCol.includes('itemName')) {
    return {
      rows: [],
      unmappedHeaders,
      fatalError: 'No item/product/name column found — cannot tell what each row is.',
    };
  }

  const rows: MaterioRow[] = table.slice(1).map((cells, idx) => {
    const get = (field: string): string => {
      const col = fieldByCol.indexOf(field as any);
      return col >= 0 ? (cells[col] || '').trim() : '';
    };
    const errors: string[] = [];
    const itemName = get('itemName');
    if (!itemName) errors.push('Missing item name');
    const unitPriceRaw = get('unitPrice');
    const unitPrice = parseMoney(unitPriceRaw);
    if (unitPriceRaw && unitPrice === null) errors.push(`Unparseable price "${unitPriceRaw}"`);
    const qtyRaw = get('quantity');
    const quantity = qtyRaw ? Number(qtyRaw.replace(/[,\s]/g, '')) : null;
    if (qtyRaw && !Number.isFinite(quantity)) errors.push(`Unparseable quantity "${qtyRaw}"`);
    const totalRaw = get('selectedAmount');
    let selectedAmount = parseMoney(totalRaw);
    if (totalRaw && selectedAmount === null) errors.push(`Unparseable total "${totalRaw}"`);
    if (selectedAmount === null && unitPrice !== null) {
      selectedAmount = unitPrice * (quantity && Number.isFinite(quantity) ? quantity : 1);
    }
    const statusWord = get('status').toLowerCase().replace(/[\s_-]/g, '');
    return {
      rowNumber: idx + 1,
      itemName,
      room: get('room') || null,
      category: get('category') || null,
      vendor: get('vendor') || null,
      sku: get('sku') || null,
      manufacturer: get('manufacturer') || null,
      unitPrice,
      quantity: quantity !== null && Number.isFinite(quantity) ? quantity : null,
      selectedAmount,
      leadTimeDays: parseLeadDays(get('leadTimeDays')),
      productUrl: get('productUrl') || null,
      notes: get('notes') || null,
      claimedStatus: STATUS_WORDS[statusWord] ?? null,
      errors,
    };
  });
  return { rows, unmappedHeaders, fatalError: null };
}

// ── Matching + review queue ──────────────────────────────────────────────────

export type MatchKind = 'exact-sku' | 'same-item' | 'duplicate-in-file' | 'new' | 'error';

export interface ReviewQueueEntry {
  row: MaterioRow;
  match: MatchKind;
  /** Existing selection id this row would update, when matched. */
  matchedSelectionId: string | null;
  matchedLabel: string | null;
  /** Plain-language note for the reviewer. */
  note: string;
  /** Default checkbox state. Errors and in-file duplicates default OFF;
   *  everything else still needs the human's explicit import click. */
  defaultApproved: boolean;
}

function normKey(v: unknown): string {
  return String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function buildReviewQueue(
  rows: MaterioRow[],
  existing: (PipelineSelection & { id: string })[]
): ReviewQueueEntry[] {
  const bySku = new Map<string, PipelineSelection & { id: string }>();
  const byItem = new Map<string, PipelineSelection & { id: string }>();
  for (const s of existing) {
    if (s.sku) bySku.set(normKey(s.sku), s);
    byItem.set(
      [normKey(s.room), normKey(s.category), normKey(s.itemName)].join('|'),
      s
    );
  }
  const seenInFile = new Set<string>();

  return rows.map((row) => {
    if (row.errors.length) {
      return {
        row, match: 'error' as const, matchedSelectionId: null,
        matchedLabel: null, note: row.errors.join('; '), defaultApproved: false,
      };
    }
    const fileKey = row.sku
      ? `sku:${normKey(row.sku)}`
      : `item:${[normKey(row.room), normKey(row.category), normKey(row.itemName)].join('|')}`;
    if (seenInFile.has(fileKey)) {
      return {
        row, match: 'duplicate-in-file' as const, matchedSelectionId: null,
        matchedLabel: null,
        note: 'Same item appears earlier in this file — importing both would duplicate it.',
        defaultApproved: false,
      };
    }
    seenInFile.add(fileKey);

    const skuHit = row.sku ? bySku.get(normKey(row.sku)) : undefined;
    if (skuHit) {
      return {
        row, match: 'exact-sku' as const, matchedSelectionId: skuHit.id,
        matchedLabel: skuHit.itemName || skuHit.category || skuHit.id,
        note: `SKU matches existing selection (currently ${derivePipelineStatus(skuHit)}). Import updates its spec fields; status and approval history are untouched.`,
        defaultApproved: true,
      };
    }
    const itemHit = byItem.get(
      [normKey(row.room), normKey(row.category), normKey(row.itemName)].join('|')
    );
    if (itemHit) {
      return {
        row, match: 'same-item' as const, matchedSelectionId: itemHit.id,
        matchedLabel: itemHit.itemName || itemHit.category || itemHit.id,
        note: `Same room + category + name as an existing selection (currently ${derivePipelineStatus(itemHit)}), but no SKU match. Import updates it; status and approval history are untouched.`,
        defaultApproved: false,
      };
    }
    return {
      row, match: 'new' as const, matchedSelectionId: null, matchedLabel: null,
      note: row.claimedStatus && row.claimedStatus !== 'proposed'
        ? `New selection. File claims "${row.claimedStatus}" — it will still land as Proposed; approval happens here, not by CSV.`
        : 'New selection, lands as Proposed.',
      defaultApproved: true,
    };
  });
}

export interface ImportPayload {
  action: 'create' | 'update';
  selectionId: string | null;
  fields: Record<string, unknown>;
}

/**
 * Turn the human-approved queue entries into write payloads. Unapproved and
 * error entries produce nothing. Creates always start 'proposed' with
 * purchase not authorized; updates touch spec fields only (never status,
 * approval, or purchase authorization).
 */
export function approvedImportPayloads(
  queue: ReviewQueueEntry[],
  approvedRowNumbers: ReadonlySet<number>,
  rooms: { id: string; name: string }[] = []
): ImportPayload[] {
  const roomIdByName = new Map(
    rooms.map((r) => [r.name.trim().toLowerCase(), r.id])
  );
  const out: ImportPayload[] = [];
  const seenKeys = new Map<string, number>();
  for (const entry of queue) {
    if (!approvedRowNumbers.has(entry.row.rowNumber)) continue;
    if (entry.match === 'error') continue;
    const r = entry.row;
    const spec: Record<string, unknown> = {
      itemName: r.itemName,
      ...(r.room ? { room: r.room } : {}),
      ...(r.room && roomIdByName.has(r.room.trim().toLowerCase())
        ? { roomId: roomIdByName.get(r.room.trim().toLowerCase()) }
        : {}),
      ...(r.category ? { category: r.category } : {}),
      ...(r.vendor ? { vendor: r.vendor } : {}),
      ...(r.sku ? { sku: r.sku } : {}),
      ...(r.manufacturer ? { manufacturer: r.manufacturer } : {}),
      ...(r.unitPrice !== null ? { unitPrice: r.unitPrice } : {}),
      ...(r.quantity !== null ? { quantity: r.quantity } : {}),
      ...(r.selectedAmount !== null ? { selectedAmount: r.selectedAmount } : {}),
      ...(r.leadTimeDays !== null ? { leadTimeDays: r.leadTimeDays } : {}),
      ...(r.productUrl ? { productUrl: r.productUrl } : {}),
      ...(r.notes ? { notes: r.notes } : {}),
      source: 'materio-csv',
    };
    if (entry.matchedSelectionId) {
      out.push({ action: 'update', selectionId: entry.matchedSelectionId, fields: spec });
    } else {
      out.push({
        action: 'create',
        selectionId: (() => {
          const k = materioImportId(r);
          const n = seenKeys.get(k) || 0;
          seenKeys.set(k, n + 1);
          return n === 0 ? k : materioImportId(r, n);
        })(),
        fields: {
          ...spec,
          pipelineStatus: 'proposed',
          // Not yet sent to the client — designer reviews the import first.
          clientApprovalStatus: 'Pending Options',
          purchaseAuthorization: 'not_authorized',
        },
      });
    }
  }
  return out;
}

/** Deterministic doc id for an imported row — retrying a partial import
 *  targets the same doc instead of duplicating. */
export function materioImportId(row: MaterioRow, occurrence = 0): string {
  const key = [row.room, row.category, row.itemName, row.sku, row.vendor, String(occurrence)]
    .map((v) => normKey(v)).join('|');
  let h = 5381;
  for (let i = 0; i < key.length; i++) h = ((h << 5) + h + key.charCodeAt(i)) >>> 0;
  return `materio-${h.toString(36)}`;
}

export interface MaterioReconciliation {
  rows: number; creates: number; updates: number; errors: number;
  csvTotal: number; payloadTotal: number; totalMatches: boolean;
}

/** Counts + dollar reconciliation of approved payloads vs the CSV rows. */
export function reconcileMaterioImport(
  queue: ReviewQueueEntry[],
  approvedRowNumbers: ReadonlySet<number>,
): MaterioReconciliation {
  const payloads = approvedImportPayloads(queue, approvedRowNumbers);
  const approvedRows = queue.filter((e) => approvedRowNumbers.has(e.row.rowNumber) && e.match !== 'error');
  const csvTotal = approvedRows.reduce((sum, e) => sum + (e.row.selectedAmount ?? ((e.row.unitPrice ?? 0) * (e.row.quantity ?? 0))), 0);
  const payloadTotal = payloads.reduce((sum, p) => sum + (Number(p.fields.selectedAmount) || 0), 0);
  return {
    rows: queue.length,
    creates: payloads.filter((p) => p.action === 'create').length,
    updates: payloads.filter((p) => p.action === 'update').length,
    errors: queue.filter((e) => e.match === 'error').length,
    csvTotal, payloadTotal,
    totalMatches: Math.abs(csvTotal - payloadTotal) < 0.01,
  };
}
