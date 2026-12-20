// Learned rates v1 — price book built from real bids, human-approved only.
//
// What this is: decompose an awarded (or GC-recorded manual) bid into one
// candidate rate record per line item, matched against the master cost-code
// catalog (`costCodes/{code}`). Candidates land in `learnedRates/{id}` with
// status 'pending'. A human (admin/gc only — see firestore.rules isGCOnly)
// approves or rejects each one in the UI. Only 'approved' records are the
// price book.
//
// Hard rules baked in here:
//  - AI / automation NEVER prices anything. This module only copies numbers
//    that already exist on a real bid (total ÷ qty) and proposes a cost-code
//    match. It never invents, adjusts, or writes a price into an estimate.
//  - Decomposition can only produce 'pending' records. There is no code path
//    from a bid to an approved rate without a human approve action.
//  - Record ids are deterministic (bidId + line identity), so re-running a
//    scan is idempotent and can never resurrect/overwrite a record a human
//    already approved or rejected (the writer skips existing ids).
//  - Unmatched lines are kept, flagged needsMapping, with costCode null —
//    a human assigns the code before approving. We never guess silently:
//    a low-confidence token match is labelled matchMethod 'keyword' with its
//    score, so the approver sees it was a guess.
//
// Pure module: no Firestore, no React. The page does the I/O.

export type LearnedRateStatus = 'pending' | 'approved' | 'rejected';
export type LearnedRateMatchMethod =
  | 'explicit' // line item already carried a cost code
  | 'manual' // a human assigned/corrected the code in the UI
  | 'bidPackage' // bid trade exactly equals a code's bidPackage (single code)
  | 'keyword' // token overlap between description/trade and code item/package
  | 'unmatched'; // no plausible code — human must assign

export interface CostCodeLike {
  code: string; // NN-NNN
  item: string;
  division?: string;
  bidPackage?: string;
  active?: boolean;
}

export interface BidLineItemLike {
  id?: string;
  description?: string;
  qty?: number;
  unit?: string;
  unitCost?: number;
  total?: number;
  costCode?: string; // present on some estimate-derived lines
  notes?: string;
}

export interface BidLike {
  id: string;
  projectId?: string;
  projectName?: string;
  trade?: string;
  subName?: string;
  subCompany?: string;
  status?: string;
  submissionMethod?: string; // 'manual' for GC-recorded emailed quotes
  lineItems?: BidLineItemLike[];
  totalAmount?: number;
  scopeSummary?: string;
}

export interface LearnedRateRecord {
  id: string;
  status: LearnedRateStatus;
  // Cost-code assignment (null until matched/assigned by a human)
  costCode: string | null;
  costCodeItem: string | null;
  matchMethod: LearnedRateMatchMethod;
  matchScore: number; // 0..1, 1 = explicit/exact
  needsMapping: boolean;
  // The rate itself — copied from the bid, never computed beyond total/qty
  description: string;
  qty: number;
  unit: string;
  unitRate: number;
  lineTotal: number;
  // Provenance — every rate traces back to the bid it came from
  sourceBidId: string;
  sourceBidStatus: string;
  sourceMethod: 'awarded' | 'manual' | 'awarded+manual';
  trade: string | null;
  vendorName: string | null;
  projectId: string | null;
  projectName: string | null;
  // Human decision stamps (null while pending)
  approvedBy: string | null;
  approvedAt: string | null; // ISO, set by UI at decision time
  rejectedBy: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
}

const DEAD_STATUSES = new Set(['declined', 'expired', 'rejected', 'withdrawn']);
// Manual bids only count in a live state — an allowlist, so a future
// 'lost'/'void'/'superseded' status can never silently feed the price book.
const MANUAL_OK_STATUSES = new Set([
  'awarded',
  'received',
  'pending_review',
  'selected_pending_paperwork',
  '', // legacy manual docs with no status stamp
]);

/**
 * A bid feeds the price book only if it was awarded, or a human GC recorded
 * it manually from a real quote. Portal bids that merely arrived ('received'
 * but never awarded and not manual) do NOT count — an un-awarded number is
 * not a learned rate. Dead bids never count, even if manual.
 */
export function isLearnableBid(bid: BidLike): boolean {
  if (!bid || !bid.id) return false;
  const status = (bid.status || '').toLowerCase();
  if (DEAD_STATUSES.has(status)) return false;
  const awarded = status === 'awarded';
  const manual =
    (bid.submissionMethod || '').toLowerCase() === 'manual' &&
    MANUAL_OK_STATUSES.has(status);
  return awarded || manual;
}

export function sourceMethodOf(bid: BidLike): LearnedRateRecord['sourceMethod'] {
  const awarded = (bid.status || '').toLowerCase() === 'awarded';
  const manual = (bid.submissionMethod || '').toLowerCase() === 'manual';
  if (awarded && manual) return 'awarded+manual';
  return awarded ? 'awarded' : 'manual';
}

const STOP = new Set([
  'the', 'and', 'for', 'with', 'per', 'all', 'incl', 'including', 'supply',
  'install', 'labor', 'material', 'materials', 'work', 'job', 'total',
]);

export function tokenize(s: string | undefined | null): string[] {
  if (!s) return [];
  return Array.from(
    new Set(
      s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(' ')
        .filter((t) => t.length >= 3 && !STOP.has(t))
    )
  );
}

export interface CodeMatch {
  costCode: string | null;
  costCodeItem: string | null;
  matchMethod: LearnedRateMatchMethod;
  matchScore: number;
}

/**
 * Match one line to a cost code. Order of trust:
 *  1. explicit code on the line (must exist in the active catalog)
 *  2. bid trade == exactly one active code's bidPackage
 *  3. keyword overlap (description + trade vs item + bidPackage); needs a
 *     clear winner — a tie or a weak score stays unmatched for a human.
 */
export function matchCostCode(
  line: BidLineItemLike,
  trade: string | undefined,
  catalog: CostCodeLike[]
): CodeMatch {
  const active = catalog.filter((c) => c.active !== false && c.code);
  const byCode = new Map(active.map((c) => [c.code, c]));

  if (line.costCode && byCode.has(line.costCode)) {
    const c = byCode.get(line.costCode)!;
    return { costCode: c.code, costCodeItem: c.item, matchMethod: 'explicit', matchScore: 1 };
  }

  const tradeNorm = (trade || '').trim().toLowerCase();
  if (tradeNorm) {
    const pkg = active.filter(
      (c) => (c.bidPackage || '').trim().toLowerCase() === tradeNorm
    );
    if (pkg.length === 1) {
      return {
        costCode: pkg[0].code,
        costCodeItem: pkg[0].item,
        matchMethod: 'bidPackage',
        matchScore: 0.9,
      };
    }
  }

  const lineTokens = new Set([...tokenize(line.description), ...tokenize(trade)]);
  if (lineTokens.size === 0) {
    return { costCode: null, costCodeItem: null, matchMethod: 'unmatched', matchScore: 0 };
  }
  let best: { c: CostCodeLike; score: number } | null = null;
  let second = 0;
  for (const c of active) {
    const codeTokens = new Set([...tokenize(c.item), ...tokenize(c.bidPackage)]);
    if (codeTokens.size === 0) continue;
    let hits = 0;
    for (const t of lineTokens) if (codeTokens.has(t)) hits++;
    if (hits === 0) continue;
    // Score against the smaller side so "Framing" vs "Framing - Walls"
    // reads strong, while one shared generic word stays weak.
    const score = hits / Math.min(lineTokens.size, codeTokens.size);
    if (!best || score > best.score) {
      second = best ? best.score : 0;
      best = { c, score };
    } else if (score > second) {
      second = score;
    }
  }
  // Require a meaningful, unambiguous winner; otherwise a human maps it.
  if (best && best.score >= 0.5 && best.score > second) {
    return {
      costCode: best.c.code,
      costCodeItem: best.c.item,
      matchMethod: 'keyword',
      matchScore: Math.round(best.score * 100) / 100,
    };
  }
  return { costCode: null, costCodeItem: null, matchMethod: 'unmatched', matchScore: 0 };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Deterministic id — re-scans collide with themselves, never duplicate. */
export function learnedRateId(bidId: string, lineKey: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 80);
  return `lr_${clean(bidId)}_${clean(lineKey)}`;
}

/**
 * Decompose one bid into pending candidate records.
 * - Line items present: one record per priced line (total > 0). Zero/blank
 *   lines are skipped — they carry no rate to learn.
 * - No line items (flat PDF quote): one lump-sum record from totalAmount.
 * - unitRate = unitCost when the bid states it, else total ÷ qty, else the
 *   lump total. Numbers are copied, never adjusted.
 * Returns [] for non-learnable bids.
 */
export function decomposeBid(bid: BidLike, catalog: CostCodeLike[]): LearnedRateRecord[] {
  if (!isLearnableBid(bid)) return [];
  const base = {
    status: 'pending' as LearnedRateStatus,
    sourceBidId: bid.id,
    sourceBidStatus: bid.status || '',
    sourceMethod: sourceMethodOf(bid),
    trade: bid.trade || null,
    vendorName: bid.subCompany || bid.subName || null,
    projectId: bid.projectId || null,
    projectName: bid.projectName || null,
    approvedBy: null,
    approvedAt: null,
    rejectedBy: null,
    rejectedAt: null,
    rejectionReason: null,
  };

  // Keep the ORIGINAL array index for record ids: filtering first would
  // shift ids when a zero line later gets priced, duplicating rates.
  // Summary lines (subtotal/tax/markup/...) are not rates — skip them.
  const NON_RATE = /^(sub\s?total|grand total|total|sales tax|tax|bond|markup|overhead|profit|allowance total)$/i;
  const priced = (bid.lineItems || [])
    .map((l, idx) => {
      const derivedTotal =
        typeof l?.total === 'number' && Number.isFinite(l.total)
          ? l.total
          : typeof l?.unitCost === 'number' && Number.isFinite(l.unitCost) &&
              typeof l?.qty === 'number' && Number.isFinite(l.qty)
            ? l.unitCost * l.qty
            : NaN;
      return { line: { ...l, total: derivedTotal }, idx };
    })
    .filter(
      ({ line }) =>
        Number.isFinite(line.total) &&
        line.total > 0 &&
        !NON_RATE.test((line.description || '').trim())
    );
  const lines = priced.map((x) => x.line);

  if (lines.length === 0) {
    const total = bid.totalAmount;
    if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return [];
    const lump: BidLineItemLike = {
      description: bid.scopeSummary || bid.trade || 'Lump sum bid',
      qty: 1,
      unit: 'lump sum',
      total,
    };
    const m = matchCostCode(lump, bid.trade, catalog);
    return [
      {
        ...base,
        id: learnedRateId(bid.id, '__lump__'),
        ...m,
        needsMapping: m.costCode === null,
        description: lump.description!,
        qty: 1,
        unit: 'lump sum',
        unitRate: round2(total),
        lineTotal: round2(total),
      },
    ];
  }

  const seenIds = new Set<string>();
  const out: LearnedRateRecord[] = [];
  for (const { line, idx } of priced) {
    const hasQty =
      typeof line.qty === 'number' && Number.isFinite(line.qty) && line.qty > 0;
    const qty = hasQty ? line.qty! : 1;
    const hasUnitCost =
      typeof line.unitCost === 'number' &&
      Number.isFinite(line.unitCost) &&
      line.unitCost > 0;
    const unitRate = hasUnitCost ? line.unitCost! : line.total! / qty;
    // No qty and no stated unit cost: the total is NOT a per-unit rate.
    // Recording it as "$X per sq ft" would poison the price book.
    const unit =
      !hasQty && !hasUnitCost
        ? 'lump sum'
        : (line.unit || 'lump sum').trim() || 'lump sum';
    const m = matchCostCode(line, bid.trade, catalog);
    // Duplicate line ids within one bid get an occurrence suffix so two
    // real lines never collapse into one record id.
    let id = learnedRateId(bid.id, line.id || `line${idx}`);
    if (seenIds.has(id)) id = `${id}_${idx}`;
    seenIds.add(id);
    out.push({
      ...base,
      id,
      ...m,
      needsMapping: m.costCode === null,
      description: (line.description || bid.trade || 'Bid line').trim(),
      qty,
      unit,
      unitRate: Math.round(unitRate * 10000) / 10000,
      lineTotal: round2(line.total!),
    });
  }
  return out;
}

export interface DecomposeSummary {
  records: LearnedRateRecord[];
  bidsScanned: number;
  bidsLearnable: number;
  unmatched: number;
}

/** Decompose many bids; dedupes by record id (same bid twice = once). */
export function decomposeBids(bids: BidLike[], catalog: CostCodeLike[]): DecomposeSummary {
  const byId = new Map<string, LearnedRateRecord>();
  let learnable = 0;
  for (const bid of bids) {
    if (!isLearnableBid(bid)) continue;
    learnable++;
    for (const r of decomposeBid(bid, catalog)) {
      if (!byId.has(r.id)) byId.set(r.id, r);
    }
  }
  const records = Array.from(byId.values());
  return {
    records,
    bidsScanned: bids.length,
    bidsLearnable: learnable,
    unmatched: records.filter((r) => r.needsMapping).length,
  };
}

// ── Human decision transitions (pure; UI persists the result) ──────────────

export function approveRecord(
  r: LearnedRateRecord,
  approverUid: string,
  nowIso: string
): LearnedRateRecord {
  if (r.status !== 'pending') {
    throw new Error(`Only a pending rate can be approved (this one is ${r.status}).`);
  }
  if (!r.costCode) {
    throw new Error('Assign a cost code before approving — an unmapped rate is not a price book entry.');
  }
  if (!approverUid) throw new Error('Approver identity is required.');
  return {
    ...r,
    status: 'approved',
    needsMapping: false,
    approvedBy: approverUid,
    approvedAt: nowIso,
    rejectedBy: null,
    rejectedAt: null,
    rejectionReason: null,
  };
}

export function rejectRecord(
  r: LearnedRateRecord,
  rejecterUid: string,
  nowIso: string,
  reason?: string
): LearnedRateRecord {
  if (r.status !== 'pending') {
    throw new Error(`Only a pending rate can be rejected (this one is ${r.status}).`);
  }
  if (!rejecterUid) throw new Error('Rejecter identity is required.');
  return {
    ...r,
    status: 'rejected',
    rejectedBy: rejecterUid,
    rejectedAt: nowIso,
    rejectionReason: reason?.trim() || null,
    approvedBy: null,
    approvedAt: null,
  };
}

/** Human assigns (or corrects) the cost code on a pending record. */
export function assignCostCode(
  r: LearnedRateRecord,
  code: CostCodeLike
): LearnedRateRecord {
  if (r.status !== 'pending') {
    throw new Error(`Cost code can only change while pending (this one is ${r.status}).`);
  }
  return {
    ...r,
    costCode: code.code,
    costCodeItem: code.item,
    matchMethod: 'manual',
    matchScore: 1,
    needsMapping: false,
  };
}

// ── Price-book reference stats (approved only; reference, never auto-price) ─

const UNIT_ALIASES: Record<string, string> = {
  sf: 'sq ft', sqft: 'sq ft', 'sq. ft.': 'sq ft', 'square foot': 'sq ft', 'square feet': 'sq ft',
  lf: 'lin ft', lnft: 'lin ft', 'linear foot': 'lin ft', 'linear feet': 'lin ft',
  ea: 'each', unit: 'each', pc: 'each', pcs: 'each',
  hr: 'hour', hrs: 'hour', cy: 'cu yd', 'cubic yard': 'cu yd', 'cubic yards': 'cu yd',
  ls: 'lump sum', 'lump-sum': 'lump sum', lot: 'lump sum',
};

export function normalizeUnit(unit: string): string {
  const u = (unit || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return UNIT_ALIASES[u] || u;
}

export interface RateReference {
  costCode: string;
  costCodeItem: string | null;
  unit: string;
  count: number;
  min: number;
  median: number;
  max: number;
  latestApprovedAt: string | null;
  /** True when the newest approved rate is over 180 days old. */
  stale: boolean;
}

/**
 * Reference ranges from APPROVED records only, grouped by cost code + unit.
 * This is a lookup a human reads while estimating — it deliberately returns
 * a range with a sample count, not a single "the price", and nothing here
 * writes into an estimate.
 */
export function summarizeApprovedRates(records: LearnedRateRecord[], now: Date = new Date()): RateReference[] {
  const groups = new Map<string, LearnedRateRecord[]>();
  for (const r of records) {
    if (r.status !== 'approved' || !r.costCode) continue;
    const key = `${r.costCode}|${normalizeUnit(r.unit)}`;
    const arr = groups.get(key) || [];
    arr.push(r);
    groups.set(key, arr);
  }
  const out: RateReference[] = [];
  for (const arr of groups.values()) {
    const rates = arr.map((r) => r.unitRate).sort((a, b) => a - b);
    const mid = Math.floor(rates.length / 2);
    const median =
      rates.length % 2 === 1 ? rates[mid] : round2((rates[mid - 1] + rates[mid]) / 2);
    out.push({
      costCode: arr[0].costCode!,
      costCodeItem: arr[0].costCodeItem,
      unit: normalizeUnit(arr[0].unit),
      count: arr.length,
      min: rates[0],
      median,
      max: rates[rates.length - 1],
      latestApprovedAt:
        arr.map((r) => r.approvedAt).filter(Boolean).sort().pop() || null,
      stale: (() => {
        const latest = arr.map((r) => r.approvedAt).filter(Boolean).sort().pop();
        if (!latest) return true;
        return now.getTime() - new Date(latest).getTime() > 180 * 24 * 3600 * 1000;
      })(),
    });
  }
  return out.sort((a, b) => a.costCode.localeCompare(b.costCode));
}

/** Lookup for EstimateBuilder: reference range for a cost code + unit.
 * Returns null when no approved rate exists — caller shows nothing,
 * never a guessed price. */
export function findRateReference(
  refs: RateReference[], costCode: string | null | undefined, unit: string,
): RateReference | null {
  if (!costCode) return null;
  const u = normalizeUnit(unit);
  return refs.find((r) => r.costCode === costCode && r.unit === u) || null;
}
