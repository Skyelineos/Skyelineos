// Materio bridge — CSV import with a human review queue (pure logic).
//
// Materio has no API integration here; the bridge is its CSV export. This
// module only PARSES, GROUPS, and BUILDS payloads. Nothing is written to
// Firestore from here: the UI shows the review queue, a human approves
// rows, and only then does the caller write (see approvedImportPayloads).
// The one-shot Gardanier migration (scripts/import-materio-gardanier.mjs)
// uses buildMaterioSelectionPayloads, which preserves Materio's own
// status/options/pricing instead of landing everything as Proposed.
//
// Real Materio export headers (Dec 20 2026 Gardanier export):
//   Tag, Location, Category, Item Name, Status, Product, Finish,
//   Dimensions, SKU / Model, Estimated price, Selection material cost,
//   Selection shipping cost, Selection delivery cost, Selection labor
//   cost, Selection service cost, Selection total internal cost, Markup,
//   Markup %, Client price, Client sales tax, Quantity to order, Unit,
//   Waste factor included, Vendor, Lead time, Notes, Internal notes, URL
// One row = one OPTION. Rows sharing Location + Category + Item Name are
// options of ONE selection item. "Item Name" is the selection; "Product"
// is the option's product name (the old parser wrongly used Product as
// the item name).
//
// Money rules (ChatGPT/Claude P0 check, Dec 20 2026):
//   • Blank ≠ zero. A blank price is UNKNOWN (null), never $0. An explicit
//     "$0" in the file is a stated zero and stays 0, flagged pricingState
//     'zero' so it is distinguishable from both priced and unknown.
//   • Client price is the EXTENDED line total for Quantity to order
//     (verified against qty>1 rows); costPerUnit = clientPrice / qty.
//   • Internal pricing (material/shipping/delivery/labor/service costs,
//     total internal cost, markup, estimated price, internal notes) is
//     INTERNAL ONLY. It is built into the internal payload destined for
//     selections/{id}/internal/data (staff/designer only — see
//     functions/src/projects/selectionInternal.ts) and must never appear
//     on the client-readable main doc, including nested in options[].
//     The main doc is built from an explicit allowlist below.
//   • Approval ≠ purchase authorization: every imported selection lands
//     purchaseAuthorization 'not_authorized', whatever Materio says.
//   • A Materio APPROVED row is a LEGACY approval: no client signature or
//     approval timestamp exists in the export. The audit entry says so
//     (source 'materio-import', signatureStatus 'unsigned_legacy'); it
//     never fabricates a client approver or approval date.
//   • Missing vendor / unknown price / no real option yet blocks PO
//     readiness (poBlocked + poBlockReasons) instead of silently passing.

import {
  derivePipelineStatus,
  legacyDesignStatusFor,
  type PipelineSelection,
  type SelectionPipelineStatus,
} from '@/lib/selections/pipeline';

export type MaterioStatus = 'OPEN' | 'APPROVAL_REQUESTED' | 'APPROVED';

/** priced = client price > 0 · zero = file explicitly states $0 ·
 *  unknown = price blank in the file (never rendered or summed as $0). */
export type MaterioPricingState = 'priced' | 'zero' | 'unknown';

export interface MaterioRow {
  /** 1-based data row number in the file (header is row 0). */
  rowNumber: number;
  tag: string | null;
  /** Materio "Location" — the room/area string, preserved verbatim. */
  room: string | null;
  category: string | null;
  /** Materio "Item Name" — the selection item (options group under it). */
  itemName: string;
  /** Materio "Product" — this option's product name. 'N/A - Options
   *  Needed' placeholders are flagged isPlaceholderOption. */
  productName: string | null;
  isPlaceholderOption: boolean;
  finish: string | null;
  dimensions: string | null;
  /** Raw Materio status, when the export carries one. */
  materioStatus: MaterioStatus | null;
  vendor: string | null;
  sku: string | null;
  manufacturer: string | null;
  /** Client price per unit (clientPrice / quantity); null = unknown. */
  unitPrice: number | null;
  quantity: number | null;
  unit: string | null;
  /** Extended client price for the line; null = unknown (blank ≠ $0). */
  selectedAmount: number | null;
  clientPrice: number | null;
  clientSalesTax: number | null;
  estimatedPrice: number | null;
  // ── Internal pricing: internal/data ONLY, never the main doc. ──
  materialCost: number | null;
  shippingCost: number | null;
  deliveryCost: number | null;
  laborCost: number | null;
  serviceCost: number | null;
  totalInternalCost: number | null;
  markup: number | null;
  markupPct: number | null;
  wasteFactor: string | null;
  pricingState: MaterioPricingState;
  leadTimeDays: number | null;
  leadTimeRaw: string | null;
  productUrl: string | null;
  /** Materio "Notes" — designer/client-facing note. */
  notes: string | null;
  /** Materio "Internal notes" — INTERNAL ONLY, never the main doc. */
  internalNotes: string | null;
  /** Pipeline status the file claims (OPEN/APPROVAL_REQUESTED → proposed,
   *  APPROVED → approved). The dialog import still lands Proposed; the
   *  migration payload builder preserves it. */
  claimedStatus: SelectionPipelineStatus | null;
  errors: string[];
}

export interface MaterioParseResult {
  rows: MaterioRow[];
  /** Headers we could not map to a field (shown to the reviewer). */
  unmappedHeaders: string[];
  fatalError: string | null;
}

type RowField = keyof MaterioRow | 'status';

const HEADER_ALIASES: Record<string, RowField> = {
  tag: 'tag',
  item: 'itemName', itemname: 'itemName', name: 'itemName',
  selection: 'itemName', title: 'itemName', scopeitem: 'itemName',
  // Product is the OPTION name in a real Materio export. Only when the
  // file has no Item Name column at all does it become the item name
  // (handled in parseMaterioCsv, legacy generic exports).
  product: 'productName', productname: 'productName',
  description: 'notes',
  finish: 'finish', dimensions: 'dimensions', dimension: 'dimensions',
  size: 'dimensions',
  room: 'room', area: 'room', space: 'room', location: 'room',
  category: 'category', type: 'category', trade: 'category',
  vendor: 'vendor', supplier: 'vendor', retailer: 'vendor', store: 'vendor',
  sku: 'sku', skumodel: 'sku', model: 'sku', modelnumber: 'sku',
  itemnumber: 'sku', productcode: 'sku', mpn: 'sku',
  manufacturer: 'manufacturer', brand: 'manufacturer', make: 'manufacturer',
  estimatedprice: 'estimatedPrice',
  selectionmaterialcost: 'materialCost', materialcost: 'materialCost',
  selectionshippingcost: 'shippingCost', shippingcost: 'shippingCost',
  selectiondeliverycost: 'deliveryCost', deliverycost: 'deliveryCost',
  selectionlaborcost: 'laborCost', laborcost: 'laborCost',
  selectionservicecost: 'serviceCost', servicecost: 'serviceCost',
  selectiontotalinternalcost: 'totalInternalCost',
  totalinternalcost: 'totalInternalCost', internalcost: 'totalInternalCost',
  markup: 'markup', markupamount: 'markup',
  markuppct: 'markupPct', markuppercent: 'markupPct',
  clientprice: 'clientPrice',
  clientsalestax: 'clientSalesTax', salestax: 'clientSalesTax',
  unitprice: 'unitPrice', price: 'unitPrice', cost: 'unitPrice',
  unitcost: 'unitPrice',
  quantity: 'quantity', qty: 'quantity', count: 'quantity',
  quantitytoorder: 'quantity', qtytoorder: 'quantity',
  unit: 'unit', units: 'unit',
  wastefactorincluded: 'wasteFactor', wastefactor: 'wasteFactor',
  total: 'selectedAmount', totalprice: 'selectedAmount',
  extendedprice: 'selectedAmount', amount: 'selectedAmount',
  leadtime: 'leadTimeRaw', leadtimedays: 'leadTimeRaw', lead: 'leadTimeRaw',
  url: 'productUrl', producturl: 'productUrl', link: 'productUrl',
  notes: 'notes', note: 'notes', comments: 'notes',
  internalnotes: 'internalNotes', internalnote: 'internalNotes',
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

/** Blank → null (unknown). Explicit "$0" → 0 (stated zero). Never conflated. */
function parseMoney(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parsePercent(raw: string): number | null {
  const cleaned = raw.replace(/[%\s]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseLeadDays(raw: string): number | null {
  if (!raw.trim()) return null;
  const m = raw.match(/(\d+(?:\.\d+)?)\s*(week|wk|day|d)?/i);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  return /week|wk/i.test(m[2] || '') ? Math.round(n * 7) : Math.round(n);
}

const MATERIO_STATUS_WORDS: Record<string, MaterioStatus> = {
  open: 'OPEN',
  approvalrequested: 'APPROVAL_REQUESTED',
  approved: 'APPROVED',
};

const STATUS_WORDS: Record<string, SelectionPipelineStatus> = {
  proposed: 'proposed', pending: 'proposed', inreview: 'proposed',
  open: 'proposed', approvalrequested: 'proposed',
  approved: 'approved', ordered: 'ordered', delivered: 'delivered',
  installed: 'installed',
};

export function parseMaterioCsv(text: string): MaterioParseResult {
  const table = parseCsv(text);
  if (table.length < 2) {
    return { rows: [], unmappedHeaders: [], fatalError: 'CSV needs a header row plus at least one data row.' };
  }
  const headers = table[0].map((h) => h.trim());
  const fieldByCol: (RowField | null)[] = headers.map(
    (h) => HEADER_ALIASES[normHeader(h)] ?? null
  );
  // "Markup %" normalizes to "markup" — the plain Markup column claims it
  // first in a real export; a second markup column is the percent.
  const markupCols = fieldByCol
    .map((f, i) => (f === 'markup' ? i : -1))
    .filter((i) => i >= 0);
  if (markupCols.length > 1) fieldByCol[markupCols[1]] = 'markupPct';
  const unmappedHeaders = headers.filter((_, i) => !fieldByCol[i]);
  const hasItemName = fieldByCol.includes('itemName');
  if (!hasItemName && !fieldByCol.includes('productName')) {
    return {
      rows: [],
      unmappedHeaders,
      fatalError: 'No item/product/name column found — cannot tell what each row is.',
    };
  }

  const rows: MaterioRow[] = table.slice(1).map((cells, idx) => {
    const get = (field: RowField): string => {
      const col = fieldByCol.indexOf(field);
      return col >= 0 ? (cells[col] || '').trim() : '';
    };
    const errors: string[] = [];
    const productName = get('productName') || null;
    // Real export: Item Name is the selection. Legacy export with only a
    // Product column: the product IS the item (old behavior preserved).
    const itemName = hasItemName ? get('itemName') : (productName || '');
    if (!itemName) errors.push('Missing item name');

    const money = (field: RowField, label: string): number | null => {
      const raw = get(field);
      const v = parseMoney(raw);
      if (raw && v === null) errors.push(`Unparseable ${label} "${raw}"`);
      return v;
    };

    const qtyRaw = get('quantity');
    const quantity = qtyRaw ? Number(qtyRaw.replace(/[,\s]/g, '')) : null;
    if (qtyRaw && !Number.isFinite(quantity)) errors.push(`Unparseable quantity "${qtyRaw}"`);
    const qty = quantity !== null && Number.isFinite(quantity) ? quantity : null;

    const clientPrice = money('clientPrice', 'client price');
    let unitPrice = money('unitPrice', 'price');
    let selectedAmount = money('selectedAmount', 'total');
    if (clientPrice !== null) {
      // Client price is the extended line total for the quantity.
      selectedAmount = clientPrice;
      unitPrice = qty && qty > 0 ? clientPrice / qty : clientPrice;
    } else if (selectedAmount === null && unitPrice !== null) {
      selectedAmount = unitPrice * (qty ?? 1);
    } else if (unitPrice === null && selectedAmount !== null) {
      unitPrice = qty && qty > 0 ? selectedAmount / qty : selectedAmount;
    }
    const pricingState: MaterioPricingState =
      selectedAmount === null ? 'unknown' : selectedAmount === 0 ? 'zero' : 'priced';

    const statusWord = get('status').toLowerCase().replace(/[\s_-]/g, '');
    const leadTimeRaw = get('leadTimeRaw') || null;
    return {
      rowNumber: idx + 1,
      tag: get('tag') || null,
      room: get('room') || null,
      category: get('category') || null,
      itemName,
      productName: hasItemName ? productName : null,
      isPlaceholderOption: !!productName && /^n\/?a\b/i.test(productName),
      finish: get('finish') || null,
      dimensions: get('dimensions') || null,
      materioStatus: MATERIO_STATUS_WORDS[statusWord] ?? null,
      vendor: get('vendor') || null,
      sku: get('sku') || null,
      manufacturer: get('manufacturer') || null,
      unitPrice,
      quantity: qty,
      unit: get('unit') || null,
      selectedAmount,
      clientPrice,
      clientSalesTax: money('clientSalesTax', 'client sales tax'),
      estimatedPrice: money('estimatedPrice', 'estimated price'),
      materialCost: money('materialCost', 'material cost'),
      shippingCost: money('shippingCost', 'shipping cost'),
      deliveryCost: money('deliveryCost', 'delivery cost'),
      laborCost: money('laborCost', 'labor cost'),
      serviceCost: money('serviceCost', 'service cost'),
      totalInternalCost: money('totalInternalCost', 'total internal cost'),
      markup: money('markup', 'markup'),
      markupPct: parsePercent(get('markupPct')),
      wasteFactor: get('wasteFactor') || null,
      pricingState,
      leadTimeDays: parseLeadDays(leadTimeRaw || ''),
      leadTimeRaw,
      productUrl: get('productUrl') || null,
      notes: get('notes') || null,
      internalNotes: get('internalNotes') || null,
      claimedStatus: STATUS_WORDS[statusWord] ?? null,
      errors,
    };
  });
  return { rows, unmappedHeaders, fatalError: null };
}

// ── Deterministic ids ────────────────────────────────────────────────────────

function normKey(v: unknown): string {
  return String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** cyrb53 — strong enough that 612 items don't collide; callers still
 *  de-duplicate within a plan so ids are unique by construction. */
function hashKey(key: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < key.length; i++) {
    const ch = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
}

/** Deterministic doc id for an imported row — retrying a partial import
 *  targets the same doc instead of duplicating. */
export function materioImportId(row: MaterioRow, occurrence = 0): string {
  const key = [
    row.room, row.category, row.itemName, row.productName, row.sku,
    row.vendor, String(occurrence),
  ].map((v) => normKey(v)).join('|');
  return `materio-${hashKey(key)}`;
}

/** Deterministic selection id for one grouped item (Location+Category+Item). */
export function materioSelectionId(
  item: { room: string | null; category: string | null; itemName: string },
  occurrence = 0
): string {
  const key = [item.room, item.category, item.itemName, String(occurrence)]
    .map((v) => normKey(v)).join('|');
  return `materio-${hashKey(key)}`;
}

/** Deterministic option id inside a selection (approve route keys on it). */
export function materioOptionId(row: MaterioRow, occurrence = 0): string {
  const key = [
    row.productName || row.itemName, row.sku, row.vendor, row.finish,
    String(occurrence),
  ].map((v) => normKey(v)).join('|');
  return `opt-${hashKey(key)}`;
}

// ── Grouping: option rows → selection items ──────────────────────────────────

export interface MaterioItem {
  /** norm(location)|norm(category)|norm(itemName) */
  key: string;
  room: string | null;
  category: string | null;
  itemName: string;
  /** Most-advanced status among its rows (exports are uniform per item;
   *  mixedStatus flags the exception instead of hiding it). */
  materioStatus: MaterioStatus | null;
  mixedStatus: boolean;
  /** Every CSV row for this item, file order. */
  rows: MaterioRow[];
  /** Real (non-placeholder) option rows. */
  optionRows: MaterioRow[];
  needsOptions: boolean;
}

const STATUS_RANK: Record<MaterioStatus, number> = {
  OPEN: 0, APPROVAL_REQUESTED: 1, APPROVED: 2,
};

export function groupMaterioItems(rows: MaterioRow[]): MaterioItem[] {
  const byKey = new Map<string, MaterioItem>();
  for (const row of rows) {
    const key = [normKey(row.room), normKey(row.category), normKey(row.itemName)].join('|');
    let item = byKey.get(key);
    if (!item) {
      item = {
        key,
        room: row.room,
        category: row.category,
        itemName: row.itemName,
        materioStatus: row.materioStatus,
        mixedStatus: false,
        rows: [],
        optionRows: [],
        needsOptions: false,
      };
      byKey.set(key, item);
    }
    item.rows.push(row);
    if (!row.isPlaceholderOption) item.optionRows.push(row);
    if (row.materioStatus) {
      if (item.materioStatus && item.materioStatus !== row.materioStatus) {
        item.mixedStatus = true;
      }
      if (!item.materioStatus ||
          STATUS_RANK[row.materioStatus] > STATUS_RANK[item.materioStatus]) {
        item.materioStatus = row.materioStatus;
      }
    }
  }
  for (const item of byKey.values()) {
    item.needsOptions = item.optionRows.length === 0;
  }
  return [...byKey.values()];
}

// ── Status mapping ───────────────────────────────────────────────────────────

export interface MaterioStatusMapping {
  pipelineStatus: SelectionPipelineStatus;
  clientApprovalStatus: string;
  /** Legacy `status` field (SelectionsTab / approve route vocabulary). */
  status: string;
}

export function mapMaterioStatus(status: MaterioStatus | null): MaterioStatusMapping {
  switch (status) {
    case 'APPROVED':
      return { pipelineStatus: 'approved', clientApprovalStatus: 'Approved', status: 'approved' };
    case 'APPROVAL_REQUESTED':
      return { pipelineStatus: 'proposed', clientApprovalStatus: 'Checking w/ Client', status: 'pending_approval' };
    case 'OPEN':
    default:
      return { pipelineStatus: 'proposed', clientApprovalStatus: 'Pending Options', status: 'proposed' };
  }
}

// ── Selection payloads (migration path: preserve Materio state) ─────────────

/**
 * Main-doc allowlist. The main selection doc is client-readable, so ONLY
 * these fields may be built onto it — internal pricing/vendor notes go to
 * internal/data. Mirrors the client DTO allowlist
 * (functions/src/projects/selectionDto.ts) plus import provenance and
 * pricing-completeness flags (booleans/states, no internal money).
 */
export const MATERIO_MAIN_FIELDS: readonly string[] = [
  'projectId', 'room', 'roomId', 'roomName', 'category', 'itemName', 'tag',
  'vendor', 'sku', 'manufacturer', 'productUrl', 'imageUrl', 'unit',
  'quantity', 'unitPrice', 'selectedAmount', 'notes', 'options',
  'selectedOptionId', 'pipelineStatus', 'designStatus',
  'clientApprovalStatus', 'clientApprovalRequired', 'status',
  'purchaseAuthorization', 'purchaseAuthorizedBy', 'purchaseAuthorizedAt',
  'approvalVersion', 'approvedBy', 'approvedByName', 'approvedAtIso',
  'leadTimeDays', 'source', 'materioStatus', 'materioImportBatchId',
  'pricingState', 'pricingComplete', 'needsOptions', 'vendorMissing',
  'poBlocked', 'poBlockReasons', 'createdAt', 'updatedAt',
];

/** Option fields allowed on the main doc (client DTO option allowlist +
 *  finish/dimensions/pricingState spec). No internal cost, no markup,
 *  no internal notes — ever. */
export const MATERIO_OPTION_FIELDS: readonly string[] = [
  'id', 'name', 'description', 'vendor', 'sku', 'finish', 'dimensions',
  'imageUrl', 'productUrl', 'unit', 'quantity', 'costPerUnit', 'totalCost',
  'pricingState',
];

export interface MaterioImageRef {
  storagePath: string;
  downloadUrl: string | null;
  filename: string;
  sha256: string;
}

export interface MaterioPayloadOptions {
  projectId?: string;
  /** Deterministic batch id (script derives it from the file hash). */
  batchId: string;
  /** SHA-256 of the source CSV, for provenance/rollback. */
  fileHash: string;
  importedAtIso: string;
  /** room name (verbatim Location) → rooms doc id, when known. */
  roomIdByName?: Map<string, string>;
  /** CSV rowNumber → uploaded image, when the XLSX match succeeded. */
  imageByRowNumber?: Map<number, MaterioImageRef>;
}

export interface MaterioSelectionPayload {
  selectionId: string;
  item: MaterioItem;
  /** Client-readable main doc fields (allowlisted). */
  main: Record<string, unknown>;
  /** selections/{id}/internal/data fields (staff/designer only). */
  internal: Record<string, unknown>;
}

function distinctJoin(values: (string | null)[]): string | null {
  const seen = [...new Set(values.filter((v): v is string => !!v))];
  return seen.length ? seen.join('\n') : null;
}

/**
 * Build one selection payload per grouped item, preserving Materio
 * status/options/vendor/notes/pricing:
 *   OPEN              → proposed / Pending Options
 *   APPROVAL_REQUESTED→ proposed / Checking w/ Client (client can approve
 *                       an option through the existing approve route:
 *                       options[].id + options[].totalCost)
 *   APPROVED          → approved / Approved, with an UNSIGNED legacy
 *                       approval audit entry in internal/data
 * Selected option: the single real option for APPROVED items and for
 * single-option OPEN items; multi-option items awaiting the client have
 * no selection yet. Placeholder-only items get options: [] +
 * needsOptions. purchaseAuthorization is always 'not_authorized'.
 */
export function buildMaterioSelectionPayloads(
  rows: MaterioRow[],
  opts: MaterioPayloadOptions
): MaterioSelectionPayload[] {
  const items = groupMaterioItems(rows);
  const usedSelectionIds = new Map<string, number>();
  return items.map((item) => {
    let occurrence = 0;
    let selectionId = materioSelectionId(item, occurrence);
    while (usedSelectionIds.has(selectionId)) {
      occurrence++;
      selectionId = materioSelectionId(item, occurrence);
    }
    usedSelectionIds.set(selectionId, 1);

    const mapping = mapMaterioStatus(item.materioStatus);
    const usedOptionIds = new Map<string, number>();
    const options = item.optionRows.map((row) => {
      let occ = 0;
      let id = materioOptionId(row, occ);
      while (usedOptionIds.has(id)) { occ++; id = materioOptionId(row, occ); }
      usedOptionIds.set(id, 1);
      const image = opts.imageByRowNumber?.get(row.rowNumber);
      const description = distinctJoin([
        row.finish ? `Finish: ${row.finish}` : null,
        row.dimensions ? `Dimensions: ${row.dimensions}` : null,
        row.notes,
      ]);
      const option: Record<string, unknown> = {
        id,
        name: row.productName || item.itemName,
        ...(description ? { description } : {}),
        vendor: row.vendor,
        sku: row.sku,
        finish: row.finish,
        dimensions: row.dimensions,
        imageUrl: image?.downloadUrl ?? null,
        productUrl: row.productUrl,
        unit: row.unit,
        quantity: row.quantity,
        // Unknown price stays null — the approve route must never see a
        // fabricated $0 for an unpriced option (pricingComplete flags it).
        costPerUnit: row.unitPrice,
        totalCost: row.selectedAmount,
        pricingState: row.pricingState,
      };
      return { row, option };
    });

    const singleOption = options.length === 1 ? options[0] : null;
    // APPROVED/OPEN single-option items have an obvious selection.
    // APPROVAL_REQUESTED: the client chooses; nothing pre-selected.
    // Multi-option APPROVED would be ambiguous — never guess which won.
    const selected =
      item.materioStatus === 'APPROVAL_REQUESTED' ? null : singleOption;
    const selectedRow = selected?.row ?? null;

    const pricingState: MaterioPricingState = selectedRow
      ? selectedRow.pricingState
      : options.length && options.every((o) => o.row.pricingState !== 'unknown')
        ? (options.some((o) => o.row.pricingState === 'priced') ? 'priced' : 'zero')
        : 'unknown';
    const pricingComplete =
      options.length > 0 && options.every((o) => o.row.pricingState !== 'unknown');
    const vendorMissing = !selectedRow?.vendor &&
      (options.length === 0 || options.every((o) => !o.row.vendor));

    const poBlockReasons: string[] = [];
    if (item.needsOptions) poBlockReasons.push('needs_options');
    if (!selected) poBlockReasons.push('no_selected_option');
    if (vendorMissing) poBlockReasons.push('missing_vendor');
    if (pricingState === 'unknown') poBlockReasons.push('unknown_price');
    if (pricingState === 'zero') poBlockReasons.push('zero_price_unconfirmed');
    if (mapping.pipelineStatus !== 'approved') poBlockReasons.push('not_approved');
    poBlockReasons.push('purchase_not_authorized');

    const roomId = item.room
      ? opts.roomIdByName?.get(item.room.trim().toLowerCase()) ?? null
      : null;
    const selectedImage = selectedRow
      ? opts.imageByRowNumber?.get(selectedRow.rowNumber)
      : undefined;

    const main: Record<string, unknown> = {
      ...(opts.projectId ? { projectId: opts.projectId } : {}),
      room: item.room,
      roomId,
      category: item.category,
      itemName: item.itemName,
      tag: distinctJoin(item.rows.map((r) => r.tag)),
      vendor: selectedRow?.vendor ?? null,
      sku: selectedRow?.sku ?? null,
      manufacturer: selectedRow?.manufacturer ?? null,
      productUrl: selectedRow?.productUrl ?? null,
      imageUrl: selectedImage?.downloadUrl ?? null,
      unit: selectedRow?.unit ?? null,
      quantity: selectedRow?.quantity ?? null,
      unitPrice: selectedRow?.unitPrice ?? null,
      selectedAmount: selectedRow?.selectedAmount ?? null,
      leadTimeDays: selectedRow?.leadTimeDays ?? null,
      notes: distinctJoin(item.rows.map((r) => r.notes)),
      options: options.map((o) => o.option),
      selectedOptionId: selected ? (selected.option.id as string) : null,
      pipelineStatus: mapping.pipelineStatus,
      designStatus: legacyDesignStatusFor(mapping.pipelineStatus),
      clientApprovalStatus: mapping.clientApprovalStatus,
      clientApprovalRequired: true,
      status: mapping.status,
      // Approval (even a preserved Materio approval) is NOT purchase
      // authorization — staff authorize purchase separately, always.
      purchaseAuthorization: 'not_authorized',
      purchaseAuthorizedBy: null,
      purchaseAuthorizedAt: null,
      approvalVersion: item.materioStatus === 'APPROVED' ? 1 : 0,
      ...(item.materioStatus === 'APPROVED'
        ? {
            approvedBy: 'materio-import',
            approvedByName: 'Materio import (legacy approval, unsigned)',
            // No approval date exists in the export — null, not fabricated.
            approvedAtIso: null,
          }
        : {}),
      source: 'materio',
      materioStatus: item.materioStatus,
      materioImportBatchId: opts.batchId,
      pricingState,
      pricingComplete,
      needsOptions: item.needsOptions,
      vendorMissing,
      poBlocked: true,
      poBlockReasons,
    };

    const internalRows = item.rows.map((row) => {
      const image = opts.imageByRowNumber?.get(row.rowNumber);
      const optionId = options.find((o) => o.row === row)?.option.id ?? null;
      return {
        rowNumber: row.rowNumber,
        optionId,
        tag: row.tag,
        productName: row.productName,
        isPlaceholderOption: row.isPlaceholderOption,
        finish: row.finish,
        dimensions: row.dimensions,
        sku: row.sku,
        vendor: row.vendor,
        leadTimeRaw: row.leadTimeRaw,
        leadTimeDays: row.leadTimeDays,
        productUrl: row.productUrl,
        notes: row.notes,
        internalNotes: row.internalNotes,
        estimatedPrice: row.estimatedPrice,
        materialCost: row.materialCost,
        shippingCost: row.shippingCost,
        deliveryCost: row.deliveryCost,
        laborCost: row.laborCost,
        serviceCost: row.serviceCost,
        totalInternalCost: row.totalInternalCost,
        markup: row.markup,
        markupPct: row.markupPct,
        clientPrice: row.clientPrice,
        clientSalesTax: row.clientSalesTax,
        quantity: row.quantity,
        unit: row.unit,
        wasteFactor: row.wasteFactor,
        pricingState: row.pricingState,
        image: image
          ? {
              filename: image.filename,
              sha256: image.sha256,
              storagePath: image.storagePath,
              downloadUrl: image.downloadUrl,
            }
          : null,
      };
    });

    const internal: Record<string, unknown> = {
      materioImport: {
        source: 'materio',
        batchId: opts.batchId,
        fileHash: opts.fileHash,
        importedAtIso: opts.importedAtIso,
        materioStatus: item.materioStatus,
        mixedStatus: item.mixedStatus,
        location: item.room,
        category: item.category,
        itemName: item.itemName,
        selectedOptionId: main.selectedOptionId,
        vendorMissing,
        poBlockReasons,
        rows: internalRows,
        workflowAudit: [
          {
            action: 'imported_from_materio',
            atIso: opts.importedAtIso,
            batchId: opts.batchId,
            materioStatus: item.materioStatus,
            pipelineStatus: mapping.pipelineStatus,
            clientApprovalStatus: mapping.clientApprovalStatus,
            optionCount: options.length,
            pricingState,
            pricingComplete,
          },
        ],
      },
      internalNotes: distinctJoin(item.rows.map((r) => r.internalNotes)),
      ...(item.materioStatus === 'APPROVED'
        ? {
            // Legacy approval audit. Materio recorded the approval; the
            // export carries NO client signature and NO approval date.
            // This entry preserves provenance without inventing either.
            approvalHistory: [
              {
                version: 1,
                approvedBy: 'materio-import',
                approvedByName: 'Materio import (legacy approval, unsigned)',
                approvedAt: null,
                source: 'materio-import',
                signatureStatus: 'unsigned_legacy',
                provenance:
                  'Approved in Materio before migration; no client ' +
                  'signature or approval timestamp in the export.',
                importedAtIso: opts.importedAtIso,
                batchId: opts.batchId,
                snapshot: {
                  itemName: item.itemName,
                  room: item.room,
                  category: item.category,
                  vendor: selectedRow?.vendor ?? null,
                  sku: selectedRow?.sku ?? null,
                  manufacturer: selectedRow?.manufacturer ?? null,
                  unitPrice: selectedRow?.unitPrice ?? null,
                  quantity: selectedRow?.quantity ?? null,
                  selectedAmount: selectedRow?.selectedAmount ?? null,
                  leadTimeDays: selectedRow?.leadTimeDays ?? null,
                  selectedOptionId: main.selectedOptionId,
                  productName: selectedRow?.productName ?? null,
                },
              },
            ],
          }
        : {}),
    };

    return { selectionId, item, main, internal };
  });
}

// ── Matching + review queue (dialog import) ──────────────────────────────────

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
    // Options of one item share room+category+item — they are NOT
    // duplicates. The same SKU repeated, or the same product repeated
    // for one item, is.
    const fileKey = row.sku
      ? `sku:${normKey(row.sku)}`
      : [
          normKey(row.room), normKey(row.category), normKey(row.itemName),
          normKey(row.productName),
        ].join('|');
    if (seenInFile.has(fileKey)) {
      return {
        row, match: 'duplicate-in-file' as const, matchedSelectionId: null,
        matchedLabel: null,
        note: 'Same item + product appears earlier in this file — importing both would duplicate it.',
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
        ? `New selection. File claims "${row.claimedStatus}" — the dialog import still lands it as Proposed; use the Materio migration script to preserve Materio approvals.`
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
 * approval, or purchase authorization). Internal pricing/notes are never
 * included — this writes the client-readable main doc.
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
      // Unknown price is omitted, never written as $0.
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

export interface MaterioReconciliation {
  rows: number; creates: number; updates: number; errors: number;
  /** Sum of KNOWN amounts only — unknown prices are counted, not $0'd. */
  csvTotal: number; payloadTotal: number; totalMatches: boolean;
  unknownPriceRows: number;
}

/** Counts + dollar reconciliation of approved payloads vs the CSV rows. */
export function reconcileMaterioImport(
  queue: ReviewQueueEntry[],
  approvedRowNumbers: ReadonlySet<number>,
): MaterioReconciliation {
  const payloads = approvedImportPayloads(queue, approvedRowNumbers);
  const approvedRows = queue.filter((e) => approvedRowNumbers.has(e.row.rowNumber) && e.match !== 'error');
  const csvTotal = approvedRows.reduce((sum, e) => sum + (e.row.selectedAmount ?? 0), 0);
  const payloadTotal = payloads.reduce((sum, p) => sum + (Number(p.fields.selectedAmount) || 0), 0);
  return {
    rows: queue.length,
    creates: payloads.filter((p) => p.action === 'create').length,
    updates: payloads.filter((p) => p.action === 'update').length,
    errors: queue.filter((e) => e.match === 'error').length,
    csvTotal, payloadTotal,
    totalMatches: Math.abs(csvTotal - payloadTotal) < 0.01,
    unknownPriceRows: approvedRows.filter((e) => e.row.selectedAmount === null).length,
  };
}
