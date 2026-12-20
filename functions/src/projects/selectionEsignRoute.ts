// Guarded e-sign approval for a grouped selection proposal (Dec 20 2026).
//
// Routes (all behind the /api auth gate in index.ts):
//   POST /api/projects/:projectId/selection-proposals
//        staff/designer create a proposal batch from selection ids +
//        option choices. Body money/identity is never trusted; every
//        selection is re-read and priced server-side.
//   GET  /api/projects/:projectId/selection-proposals[/:proposalId]
//        sanitized full-screen proposal view (client + staff/designer).
//   POST /api/projects/:projectId/selection-proposals/:proposalId/decision
//        owning CLIENT only: approve (optionally with per-item
//        reject/comment exceptions) / reject / comment, e-signed.
//   POST /api/projects/:projectId/selection-proposals/:proposalId/revoke
//        staff/designer withdraw a still-pending proposal.
//   POST /api/projects/:projectId/selection-proposals/:proposalId/reissue
//        staff/designer supersede a pending/expired/revoked proposal
//        with a new version snapshotting current selections (designer
//        edited while awaiting client) and re-notify the client(s).
//
// TWO-SIGNER (spouses): create accepts requiredSigners 1|2 (default 1).
// With 2, the first distinct owning-client approval is recorded as a
// partial signature (status awaiting_second_signature, selections do
// NOT transition, exceptions locked); a second DISTINCT owning client
// must approve the identical exceptions before anything approves.
// Either signer may reject the whole proposal; the same uid can never
// supply both signatures.
//
// Storage: projects/{pid}/selectionProposals/{id} plus an append-only
// audit subcollection .../selectionProposals/{id}/audit/{recordId}.
// Neither path has a firestore.rules match block, so the terminal
// `match /{document=**} { allow read, write: if false; }` denies every
// direct client read/write — these docs are Admin-SDK/API only, which
// is why the signature payload, signer email, IP and user-agent can
// live in the audit record and still be internal-only. No rules edit
// was needed (or made) for this feature.
//
// OVERAGE / CHANGE-ORDER GUARD (deliberate fail-closed): the single
// selection approve route (selectionApproveRoute.ts) owns overage CO
// minting (deterministic ids, revision suffixes, voided-CO handling).
// Duplicating that here would risk double COs, so a batch containing
// ANY selection whose chosen total exceeds its allowance is refused
// with 409 OVERAGE_REQUIRES_SINGLE_APPROVE naming the offending
// selection ids — staff route those through the existing single
// approve endpoint, which mints the CO. This route therefore never
// creates a change order and never bypasses one.
//
// Other guarantees:
//  - Signer uid/name/email come from the verified auth/profile, never
//    the body (body signer fields are ignored). Staff cannot sign for
//    the client: the decision route is client-role only.
//  - ESIGN consent + intent: approve/reject require consent:true,
//    intentAcknowledged:true and the exact current consentVersion;
//    the consent text hash is bound into the decision hash.
//  - Typed or drawn (PNG data URL, size/type/magic validated)
//    signature; only its SHA-256 leaves the audit record.
//  - SHA-256 over the canonical proposal snapshot (creation), and
//    over snapshot + decision + exceptions + signer + consent +
//    signature hash (decision). A selection changed after creation
//    makes the snapshot stale → 409, nothing transitions.
//  - Selections transition only from the fail-closed awaiting-client
//    state (same rule as the single approve route), never when
//    locked or in fulfillment (ordered/delivered/installed).
//  - Approval is NOT purchase authorization: approved selections are
//    stamped purchaseAuthorization:'not_authorized' (buildApprovalAudit).
//  - Reject/comment never approves. A comment leaves the proposal
//    pending; a reject exception leaves that selection unapproved.
//  - Legacy unsigned approvals are never retroactively "signed": an
//    already-approved selection with no e-sign marker blocks batch
//    creation (409 LEGACY_UNSIGNED_ALREADY_APPROVED).
//  - Idempotent replay: decisions (and keyed creates) carry an
//    idempotencyKey; same key + same payload returns the stored
//    outcome with replay:true and writes nothing; same key + a
//    different payload is 409. Audit records are tx.create()d with
//    deterministic ids — an existing record can never be rewritten.
//  - Workflow audit: created / decision (approve, reject, comment) /
//    revoked / expired records, each with actor, server time, IP,
//    user-agent. GET is read-only and writes no audit row.

import * as admin from 'firebase-admin';
import { createHash, randomUUID } from 'crypto';
import { requireRole } from '../middleware/rbac';
import { requireProjectAccess } from '../middleware/requireProjectAccess';
import { parseExpiryMs } from '../lib/expiry';
import {
  assertNotInFulfillment,
  buildApprovalAudit,
  mergeApprovalHistory,
  selectionItemsTotal,
} from './selectionApproveRoute';
import { selectionInternalRef } from './selectionInternal';

export const ESIGN_CONSENT_VERSION = 'selection-esign-v1';
export const ESIGN_CONSENT_TEXT =
  'I agree to use electronic records and an electronic signature for this ' +
  'selection proposal. By signing, I intend my typed or drawn signature to ' +
  'be my legal signature for the decision shown, including any item ' +
  'exceptions I selected. I understand that approving a selection is not ' +
  'purchase authorization and does not by itself authorize ordering.';
export const PURCHASE_AUTHORIZATION_NOTICE =
  'Approval is not purchase authorization. Ordering requires a separate ' +
  'staff authorization after approval.';

const MAX_BATCH_ITEMS = 50;
const MAX_COMMENT_CHARS = 2000;
const MAX_TYPED_SIGNATURE_CHARS = 100;
const MAX_DRAWN_SIGNATURE_BYTES = 200 * 1024;
const MIN_DRAWN_SIGNATURE_BYTES = 100;
const DEFAULT_EXPIRY_DAYS = 14;
const MAX_EXPIRY_DAYS = 30;
const APPROVED_STATES = new Set(['approved', 'pending_change_order']);

type DecisionKind = 'approve' | 'reject' | 'comment';
type ExceptionAction = 'reject' | 'comment';

function esignError(
  httpStatus: number,
  message: string,
  extra?: Record<string, any>,
): Error & { httpStatus: number; extra?: Record<string, any> } {
  return Object.assign(new Error(message), { httpStatus, extra });
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Deterministic JSON: object keys sorted recursively, undefined dropped. */
export function canonicalJson(value: any): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const cleanStr = (v: any, max: number): string | null => {
  if (typeof v !== 'string') return null;
  const s = v.trim().slice(0, max);
  return s || null;
};
const isValidId = (v: any): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(v);
const isValidIdempotencyKey = (v: any): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(v);

function clientIp(req: any): string | null {
  const direct = cleanStr(req?.ip, 64);
  if (direct) return direct;
  const fwd = req?.headers?.['x-forwarded-for'];
  const first = Array.isArray(fwd) ? fwd[0] : typeof fwd === 'string' ? fwd.split(',')[0] : null;
  return cleanStr(first, 64) || cleanStr(req?.socket?.remoteAddress, 64);
}

// ── Signature validation ────────────────────────────────────────────────────

export interface ValidatedSignature {
  type: 'typed' | 'drawn';
  /** Stored internal-only in the audit record; never returned by GET. */
  payload: string;
  signatureHash: string;
}

export function validateSignature(raw: any): ValidatedSignature {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw esignError(400, 'signature is required: {type:"typed",typedName} or {type:"drawn",dataUrl}');
  }
  if (raw.type === 'typed') {
    const typedName = cleanStr(raw.typedName, MAX_TYPED_SIGNATURE_CHARS);
    if (!typedName || typedName.length < 2 || !/[A-Za-z]/.test(typedName)) {
      throw esignError(400, 'typed signature must be a name of at least 2 characters');
    }
    if (typeof raw.typedName === 'string' && raw.typedName.trim().length > MAX_TYPED_SIGNATURE_CHARS) {
      throw esignError(400, 'typed signature is too long');
    }
    return {
      type: 'typed',
      payload: typedName,
      signatureHash: sha256Hex(canonicalJson({ type: 'typed', typedName })),
    };
  }
  if (raw.type === 'drawn') {
    const dataUrl = typeof raw.dataUrl === 'string' ? raw.dataUrl : '';
    const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
    if (!match) throw esignError(400, 'drawn signature must be a PNG data URL (data:image/png;base64,...)');
    let bytes: Buffer;
    try {
      bytes = Buffer.from(match[1], 'base64');
    } catch {
      throw esignError(400, 'drawn signature is not valid base64');
    }
    if (bytes.length < MIN_DRAWN_SIGNATURE_BYTES) {
      throw esignError(400, 'drawn signature is empty or too small');
    }
    if (bytes.length > MAX_DRAWN_SIGNATURE_BYTES) {
      throw esignError(400, 'drawn signature exceeds the 200KB limit');
    }
    // PNG magic — a renamed non-image must not pass as a signature.
    const pngMagic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (!pngMagic.every((b, i) => bytes[i] === b)) {
      throw esignError(400, 'drawn signature bytes are not a PNG image');
    }
    return { type: 'drawn', payload: dataUrl.trim(), signatureHash: sha256Hex(bytes) };
  }
  throw esignError(400, 'signature.type must be "typed" or "drawn"');
}

// ── Proposal snapshot ───────────────────────────────────────────────────────

interface SnapshotItem {
  /** Client-facing item shown in the full-screen proposal. */
  client: Record<string, any>;
  /** Canonical item bound into the snapshot hash (pricing-relevant). */
  canonical: Record<string, any>;
  overage: number;
}

function isAwaitingClient(sel: any): boolean {
  return sel?.clientApprovalStatus === 'Checking w/ Client'
    || ((sel?.clientApprovalStatus === undefined || sel?.clientApprovalStatus === null)
      && sel?.status === 'pending_approval');
}

function isAlreadyApproved(sel: any): boolean {
  return APPROVED_STATES.has(sel?.status) || sel?.clientApprovalStatus === 'Approved';
}

/**
 * Validate one selection for batching and build its snapshot item.
 * Throws esignError with a `blocked` entry on any guard failure; the
 * caller collects blocked entries across the batch so staff see every
 * problem at once. Pricing is from the stored doc only.
 */
function snapshotSelection(
  selectionId: string,
  optionId: string | null,
  sel: any,
): SnapshotItem {
  const block = (httpStatus: number, code: string, message: string): never => {
    throw esignError(httpStatus, message, { blocked: [{ selectionId, code, message }] });
  };
  if (!sel) block(404, 'SELECTION_NOT_FOUND', `Selection ${selectionId} not found`);
  // Fulfillment first (mirrors single approve: no replay past ordering).
  try {
    assertNotInFulfillment(sel, 'client', false, 'approved again');
  } catch (e: any) {
    block(409, 'IN_FULFILLMENT', e.message);
  }
  if (isAlreadyApproved(sel)) {
    const signed = typeof sel.esignProposalId === 'string' && sel.esignProposalId !== '';
    block(
      409,
      signed ? 'ALREADY_APPROVED' : 'LEGACY_UNSIGNED_ALREADY_APPROVED',
      signed
        ? `Selection ${selectionId} was already approved by e-sign proposal ${sel.esignProposalId}`
        : `Selection ${selectionId} is already approved without an e-signature (legacy unsigned) — it cannot be retroactively signed; reset it through the builder first if a signed approval is required`,
    );
  }
  if (sel.locked === true) block(403, 'LOCKED', `Selection ${selectionId} is locked`);
  if (!isAwaitingClient(sel)) {
    block(409, 'NOT_AWAITING_CLIENT', `Selection ${selectionId} is not awaiting client approval`);
  }
  const hasOptions = Array.isArray(sel.options) && sel.options.length > 0;
  const hasItems = Array.isArray(sel.items) && sel.items.length > 0;
  const legacyOptions = ((sel.clientApprovalStatus === undefined || sel.clientApprovalStatus === null)
      && sel.status === 'pending_approval')
    || (hasOptions && !hasItems);
  if (legacyOptions && !optionId) {
    block(400, 'OPTION_REQUIRED', `Selection ${selectionId} requires an optionId choice`);
  }
  let option: any = null;
  let total: number;
  if (optionId) {
    option = Array.isArray(sel.options) ? sel.options.find((o: any) => o?.id === optionId) : null;
    if (!option) block(404, 'OPTION_NOT_FOUND', `Option ${optionId} not found on selection ${selectionId}`);
    // Unknown price is not $0: a null/absent option price blocks signing
    // fail-closed (explicit $0 remains signable as a confirmed zero).
    if (typeof option.totalCost !== 'number' || !Number.isFinite(option.totalCost)) {
      block(409, 'UNKNOWN_PRICE', `Selection ${selectionId} has no confirmed price yet — pricing must be completed before e-sign approval`);
    }
    total = round2(option.totalCost);
  } else {
    if (sel.pricingState === 'unknown' || sel.pricingComplete === false) {
      block(409, 'UNKNOWN_PRICE', `Selection ${selectionId} has no confirmed price yet — pricing must be completed before e-sign approval`);
    }
    total = round2(selectionItemsTotal(sel));
  }
  const allowance = round2(Number(sel.allowanceAmount) || 0);
  const overage = round2(total - allowance);
  const items = (Array.isArray(sel.items) ? sel.items : [])
    .filter((i: any) => i && typeof i === 'object')
    .map((i: any) => ({
      id: i.id ?? null,
      productName: cleanStr(i.productName, 300),
      status: cleanStr(i.status, 60),
      totalCost: round2(Number(i.totalCost) || 0),
    }));
  const client: Record<string, any> = {
    selectionId,
    optionId: optionId ?? null,
    itemName: cleanStr(sel.itemName ?? sel.item, 300),
    room: cleanStr(sel.room ?? sel.roomName, 200),
    area: cleanStr(sel.area, 200),
    category: cleanStr(sel.category, 200),
    subcategory: cleanStr(sel.subcategory, 200),
    vendor: cleanStr(sel.vendor, 200),
    manufacturer: cleanStr(sel.manufacturer, 200),
    sku: cleanStr(sel.sku, 200),
    optionName: option ? cleanStr(option.name, 300) : null,
    optionDescription: option ? cleanStr(option.description, 1000) : null,
    imageUrl: cleanStr(option?.imageUrl ?? sel.imageUrl, 2000),
    allowanceAmount: allowance,
    selectedAmount: total,
    overageAmount: Math.max(0, overage),
    items,
  };
  const canonical: Record<string, any> = {
    ...client,
    unitPrice: typeof sel.unitPrice === 'number' ? round2(sel.unitPrice) : null,
    quantity: typeof sel.quantity === 'number' ? sel.quantity : null,
    optionTotalCost: option ? round2(Number(option.totalCost) || 0) : null,
    // Designer-edit versioning: any material edit bumps selectionVersion
    // (client edit paths), which stales an outstanding proposal even if
    // the priced fields happen to round-trip to the same values.
    // Omitted at 0 so pre-versioning proposal hashes still verify.
    selectionVersion: typeof sel.selectionVersion === 'number' && sel.selectionVersion > 0
      ? sel.selectionVersion : undefined,
  };
  return { client, canonical, overage };
}

function snapshotHashFor(
  projectId: string,
  title: string | null,
  items: SnapshotItem[],
  requiredSigners?: number,
): string {
  return sha256Hex(canonicalJson({
    projectId,
    title,
    consentVersion: ESIGN_CONSENT_VERSION,
    // Omitted for legacy proposals (created before two-signer) so their
    // stored hashes still verify; new proposals always bind the count.
    requiredSigners: requiredSigners === undefined ? undefined : requiredSigners,
    items: items.map((i) => i.canonical),
  }));
}

export const OPEN_PROPOSAL_STATUSES = new Set(['pending', 'awaiting_second_signature']);

/** Allowlist sanitizer for every proposal read — client and staff alike. */
export function sanitizeProposalForClient(id: string, p: any, nowMs: number = Date.now()): Record<string, any> {
  const rawStatus = String(p?.status || 'pending');
  const expiresMs = parseExpiryMs(p?.expiresAtIso);
  const status = OPEN_PROPOSAL_STATUSES.has(rawStatus) && (expiresMs === null || expiresMs < nowMs)
    ? 'expired'
    : rawStatus;
  const requiredSigners = p?.requiredSigners === 2 ? 2 : 1;
  // Signer uids/emails stay internal; names + dates are client-facing so
  // a spouse can see who already signed.
  const signatures = (Array.isArray(p?.signatures) ? p.signatures : []).map((s: any) => ({
    signerName: s?.signerName ?? null,
    signedAtIso: s?.signedAtIso ?? null,
  }));
  const items = (Array.isArray(p?.items) ? p.items : []).map((i: any) => ({
    selectionId: i?.selectionId ?? null,
    optionId: i?.optionId ?? null,
    itemName: i?.itemName ?? null,
    room: i?.room ?? null,
    area: i?.area ?? null,
    category: i?.category ?? null,
    subcategory: i?.subcategory ?? null,
    vendor: i?.vendor ?? null,
    manufacturer: i?.manufacturer ?? null,
    sku: i?.sku ?? null,
    optionName: i?.optionName ?? null,
    optionDescription: i?.optionDescription ?? null,
    imageUrl: i?.imageUrl ?? null,
    allowanceAmount: typeof i?.allowanceAmount === 'number' ? i.allowanceAmount : null,
    selectedAmount: typeof i?.selectedAmount === 'number' ? i.selectedAmount : null,
    overageAmount: typeof i?.overageAmount === 'number' ? i.overageAmount : null,
    items: (Array.isArray(i?.items) ? i.items : []).map((x: any) => ({
      id: x?.id ?? null,
      productName: x?.productName ?? null,
      status: x?.status ?? null,
      totalCost: typeof x?.totalCost === 'number' ? x.totalCost : null,
    })),
  }));
  return {
    id,
    projectId: p?.projectId ?? null,
    title: p?.title ?? null,
    status,
    items,
    itemCount: items.length,
    totalAllowanceAmount: typeof p?.totalAllowanceAmount === 'number' ? p.totalAllowanceAmount : null,
    totalSelectedAmount: typeof p?.totalSelectedAmount === 'number' ? p.totalSelectedAmount : null,
    totalOverageAmount: typeof p?.totalOverageAmount === 'number' ? p.totalOverageAmount : null,
    consentVersion: ESIGN_CONSENT_VERSION,
    consentText: ESIGN_CONSENT_TEXT,
    purchaseAuthorizationNotice: PURCHASE_AUTHORIZATION_NOTICE,
    snapshotHash: p?.snapshotHash ?? null,
    createdByName: p?.createdByName ?? null,
    createdAtIso: p?.createdAtIso ?? null,
    expiresAtIso: p?.expiresAtIso ?? null,
    decision: p?.decision ?? null,
    decidedAtIso: p?.decidedAtIso ?? null,
    signerName: p?.signerName ?? null,
    decisionHash: p?.decisionHash ?? null,
    exceptions: Array.isArray(p?.exceptions) ? p.exceptions : [],
    approvedSelectionIds: Array.isArray(p?.approvedSelectionIds) ? p.approvedSelectionIds : [],
    commentCount: Number(p?.commentCount) || 0,
    lastCommentAtIso: p?.lastCommentAtIso ?? null,
    requiredSigners,
    signatures,
    signaturesReceived: signatures.length,
    // First signer's locked exceptions, so the second signer sees and
    // confirms exactly the same carve-outs.
    pendingExceptions: status === 'awaiting_second_signature' && Array.isArray(p?.pendingExceptions)
      ? p.pendingExceptions : [],
    awaitingSecondSignature: status === 'awaiting_second_signature',
    version: typeof p?.version === 'number' ? p.version : 1,
    supersedesProposalId: p?.supersedesProposalId ?? null,
    supersededByProposalId: p?.supersededByProposalId ?? null,
  };
}

// ── Route registration ──────────────────────────────────────────────────────

const requireProposalCreator = requireRole('admin', 'gc', 'projectManager', 'designer');
const requireProposalReader = requireRole('admin', 'gc', 'projectManager', 'designer', 'client');
const requireProposalSigner = requireRole('client');

export function registerSelectionEsignRoutes(
  app: any,
  db: admin.firestore.Firestore,
): void {
  const proposalsRef = (projectId: string) =>
    db.collection('projects').doc(projectId).collection('selectionProposals');
  const selectionRef = (projectId: string, selectionId: string) =>
    db.collection('projects').doc(projectId).collection('selections').doc(selectionId);

  const actorOf = (req: any) => ({
    uid: String(req.user.uid),
    name: cleanStr(req.userProfile?.name || req.user?.name, 200),
    email: cleanStr(req.user?.email || req.userProfile?.email, 320),
    role: String(req.userRole || req.projectRole || req.userProfile?.role || ''),
  });

  const auditRecord = (
    req: any,
    fields: Record<string, any>,
  ): Record<string, any> => ({
    ...fields,
    actorIp: clientIp(req),
    actorUserAgent: cleanStr(req?.headers?.['user-agent'], 512),
    recordedAtIso: new Date().toISOString(),
    recordedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  const sendError = (res: any, e: any, fallback: string) => {
    if (e && typeof e.httpStatus === 'number') {
      return res.status(e.httpStatus).json({ error: e.message, ...(e.extra || {}) });
    }
    console.error('[selection-esign] error:', e?.message || e);
    return res.status(500).json({ error: fallback });
  };

  // ── Create proposal batch ────────────────────────────────────────────────
  app.post(
    '/api/projects/:projectId/selection-proposals',
    requireProposalCreator,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const projectId = String(req.params.projectId);
        const actor = actorOf(req);
        const title = cleanStr(req.body?.title, 300);
        const rawItems = req.body?.items;
        if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_BATCH_ITEMS) {
          throw esignError(400, `items must be an array of 1–${MAX_BATCH_ITEMS} {selectionId, optionId?} choices`);
        }
        const choices: Array<{ selectionId: string; optionId: string | null }> = [];
        const seen = new Set<string>();
        for (const raw of rawItems) {
          if (!raw || typeof raw !== 'object' || !isValidId(raw.selectionId)) {
            throw esignError(400, 'each item requires a valid selectionId');
          }
          if (seen.has(raw.selectionId)) {
            throw esignError(400, `duplicate selectionId in batch: ${raw.selectionId}`);
          }
          seen.add(raw.selectionId);
          const optionId = raw.optionId === undefined || raw.optionId === null || raw.optionId === ''
            ? null
            : isValidId(raw.optionId) ? raw.optionId : undefined;
          if (optionId === undefined) throw esignError(400, `invalid optionId for selection ${raw.selectionId}`);
          choices.push({ selectionId: raw.selectionId, optionId });
        }
        const expiresInDaysRaw = req.body?.expiresInDays;
        const expiresInDays = expiresInDaysRaw === undefined ? DEFAULT_EXPIRY_DAYS : Number(expiresInDaysRaw);
        if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > MAX_EXPIRY_DAYS) {
          throw esignError(400, `expiresInDays must be an integer 1–${MAX_EXPIRY_DAYS}`);
        }
        const idempotencyKey = req.body?.idempotencyKey;
        if (idempotencyKey !== undefined && !isValidIdempotencyKey(idempotencyKey)) {
          throw esignError(400, 'idempotencyKey must be 8–128 chars of [A-Za-z0-9_-]');
        }
        const requiredSignersRaw = req.body?.requiredSigners;
        const requiredSigners = requiredSignersRaw === undefined ? 1 : Number(requiredSignersRaw);
        if (requiredSigners !== 1 && requiredSigners !== 2) {
          throw esignError(400, 'requiredSigners must be 1 or 2 (2 = both spouses must sign)');
        }
        const proposalId = idempotencyKey
          ? `prop-${sha256Hex(`${projectId}:${actor.uid}:${idempotencyKey}`).slice(0, 40)}`
          : `prop-${randomUUID()}`;
        const proposalRef = proposalsRef(projectId).doc(proposalId);

        const outcome = await db.runTransaction(async (tx: any) => {
          const existingSnap = await tx.get(proposalRef);
          if (existingSnap.exists) {
            // Keyed-create replay: return the stored proposal even if
            // its selections have since been decided/approved — the
            // stored item choices are the payload identity.
            const existing = existingSnap.data() || {};
            const storedChoices = (Array.isArray(existing.items) ? existing.items : [])
              .map((i: any) => ({ selectionId: i?.selectionId, optionId: i?.optionId ?? null }));
            const samePayload = existing.createdByUid === actor.uid
              && (existing.title ?? null) === title
              && (existing.requiredSigners === 2 ? 2 : 1) === requiredSigners
              && canonicalJson(storedChoices) === canonicalJson(choices);
            if (samePayload) return { proposal: existing, replay: true };
            throw esignError(409, 'idempotencyKey was already used for a different proposal', {
              code: 'IDEMPOTENCY_KEY_REUSED',
            });
          }
          const selSnaps = await Promise.all(
            choices.map((c) => tx.get(selectionRef(projectId, c.selectionId))),
          );
          const blocked: any[] = [];
          const items: SnapshotItem[] = [];
          choices.forEach((choice, idx) => {
            const snap = selSnaps[idx];
            try {
              items.push(snapshotSelection(
                choice.selectionId,
                choice.optionId,
                snap.exists ? snap.data() : null,
              ));
            } catch (e: any) {
              if (Array.isArray(e?.extra?.blocked)) blocked.push(...e.extra.blocked);
              else throw e;
            }
          });
          if (blocked.length > 0) {
            const first = blocked[0];
            throw esignError(
              blocked.length === 1 && first.code === 'LOCKED' ? 403 : 409,
              'One or more selections cannot be added to an e-sign proposal',
              { code: first.code, blocked },
            );
          }
          const overageItems = items.filter((i) => i.overage > 0);
          if (overageItems.length > 0) {
            throw esignError(
              409,
              'Selections over their allowance cannot be batch e-signed — approve each through the single selection approve route so its overage change order is created',
              {
                code: 'OVERAGE_REQUIRES_SINGLE_APPROVE',
                blocked: overageItems.map((i) => ({
                  selectionId: i.client.selectionId,
                  code: 'OVERAGE_REQUIRES_SINGLE_APPROVE',
                  overageAmount: i.overage,
                })),
              },
            );
          }
          const snapshotHash = snapshotHashFor(projectId, title, items, requiredSigners);
          const now = new Date();
          const projectOrgId = typeof req.project?.data?.orgId === 'string' && req.project.data.orgId
            ? req.project.data.orgId : null;
          const proposal: Record<string, any> = {
            projectId,
            // Tenancy inheritance from the parent project (never body).
            ...(projectOrgId ? { orgId: projectOrgId } : {}),
            title,
            status: 'pending',
            items: items.map((i) => i.client),
            itemCount: items.length,
            totalAllowanceAmount: round2(items.reduce((s, i) => s + i.client.allowanceAmount, 0)),
            totalSelectedAmount: round2(items.reduce((s, i) => s + i.client.selectedAmount, 0)),
            totalOverageAmount: 0,
            snapshotHash,
            consentVersion: ESIGN_CONSENT_VERSION,
            createdByUid: actor.uid,
            createdByName: actor.name,
            createdByRole: actor.role,
            createdAtIso: now.toISOString(),
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            expiresAtIso: new Date(now.getTime() + expiresInDays * 24 * 3600 * 1000).toISOString(),
            decision: null,
            decidedAtIso: null,
            signerName: null,
            decisionHash: null,
            exceptions: [],
            approvedSelectionIds: [],
            commentCount: 0,
            lastCommentAtIso: null,
            requiredSigners,
            signatures: [],
            version: 1,
            supersedesProposalId: null,
            supersededByProposalId: null,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          };
          tx.create(proposalRef, proposal);
          tx.create(
            proposalRef.collection('audit').doc('created'),
            auditRecord(req, {
              action: 'created',
              proposalId,
              projectId,
              actorUid: actor.uid,
              actorName: actor.name,
              actorEmail: actor.email,
              actorRole: actor.role,
              snapshotHash,
              selectionIds: choices.map((c) => c.selectionId),
              expiresAtIso: proposal.expiresAtIso,
            }),
          );
          return { proposal, replay: false };
        });

        return res.status(outcome.replay ? 200 : 201).json({
          ...sanitizeProposalForClient(proposalId, outcome.proposal),
          replay: outcome.replay,
        });
      } catch (e: any) {
        return sendError(res, e, 'Failed to create selection proposal');
      }
    },
  );

  // ── List + get (sanitized, read-only) ────────────────────────────────────
  app.get(
    '/api/projects/:projectId/selection-proposals',
    requireProposalReader,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const projectId = String(req.params.projectId);
        const snap = await proposalsRef(projectId).get();
        const rows = snap.docs
          .map((d: any) => sanitizeProposalForClient(d.id, d.data() || {}))
          .sort((a: any, b: any) => String(b.createdAtIso || '').localeCompare(String(a.createdAtIso || '')))
          .slice(0, 100);
        return res.json(rows);
      } catch (e: any) {
        return sendError(res, e, 'Failed to list selection proposals');
      }
    },
  );

  app.get(
    '/api/projects/:projectId/selection-proposals/:proposalId',
    requireProposalReader,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const projectId = String(req.params.projectId);
        const proposalId = String(req.params.proposalId);
        if (!isValidId(proposalId)) throw esignError(404, 'Proposal not found');
        const snap = await proposalsRef(projectId).doc(proposalId).get();
        if (!snap.exists) throw esignError(404, 'Proposal not found');
        return res.json(sanitizeProposalForClient(proposalId, snap.data() || {}));
      } catch (e: any) {
        return sendError(res, e, 'Failed to load selection proposal');
      }
    },
  );

  // ── Client decision: approve (+exceptions) / reject / comment ───────────
  app.post(
    '/api/projects/:projectId/selection-proposals/:proposalId/decision',
    requireProposalSigner,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const projectId = String(req.params.projectId);
        const proposalId = String(req.params.proposalId);
        if (!isValidId(proposalId)) throw esignError(404, 'Proposal not found');
        const signer = actorOf(req);
        const decision = req.body?.decision as DecisionKind;
        if (!['approve', 'reject', 'comment'].includes(decision)) {
          throw esignError(400, 'decision must be "approve", "reject", or "comment"');
        }
        const comment = cleanStr(req.body?.comment, MAX_COMMENT_CHARS);
        if (typeof req.body?.comment === 'string' && req.body.comment.trim().length > MAX_COMMENT_CHARS) {
          throw esignError(400, 'comment is too long');
        }
        if (decision === 'comment' && !comment) {
          throw esignError(400, 'a comment decision requires a comment');
        }
        const idempotencyKey = req.body?.idempotencyKey;
        if (!isValidIdempotencyKey(idempotencyKey)) {
          throw esignError(400, 'idempotencyKey is required (8–128 chars of [A-Za-z0-9_-])');
        }
        // Exceptions: grouped approval with per-item carve-outs.
        const rawExceptions = req.body?.exceptions === undefined ? [] : req.body.exceptions;
        if (!Array.isArray(rawExceptions)) throw esignError(400, 'exceptions must be an array');
        if (rawExceptions.length > 0 && decision !== 'approve') {
          throw esignError(400, 'exceptions are only allowed with an approve decision');
        }
        const exceptions: Array<{ selectionId: string; action: ExceptionAction; comment: string | null }> = [];
        const exceptionSeen = new Set<string>();
        for (const raw of rawExceptions) {
          if (!raw || typeof raw !== 'object' || !isValidId(raw.selectionId)
            || !['reject', 'comment'].includes(raw.action)) {
            throw esignError(400, 'each exception requires a selectionId and action "reject" or "comment"');
          }
          if (exceptionSeen.has(raw.selectionId)) {
            throw esignError(400, `duplicate exception for selection ${raw.selectionId}`);
          }
          exceptionSeen.add(raw.selectionId);
          const exComment = cleanStr(raw.comment, MAX_COMMENT_CHARS);
          if (raw.action === 'comment' && !exComment) {
            throw esignError(400, `comment exception for ${raw.selectionId} requires a comment`);
          }
          exceptions.push({ selectionId: raw.selectionId, action: raw.action, comment: exComment });
        }
        exceptions.sort((a, b) => a.selectionId.localeCompare(b.selectionId));

        // Signature + ESIGN consent/intent. Comment may be unsigned;
        // approve/reject are signed decisions and fail closed without
        // consent, intent, the current consent version, and a valid
        // typed/drawn signature.
        let signature: ValidatedSignature | null = null;
        if (decision === 'approve' || decision === 'reject' || req.body?.signature !== undefined) {
          signature = validateSignature(req.body?.signature);
        }
        if (decision === 'approve' || decision === 'reject') {
          if (req.body?.consent !== true || req.body?.intentAcknowledged !== true) {
            throw esignError(400, 'consent and intentAcknowledged must both be true to sign', {
              code: 'ESIGN_CONSENT_REQUIRED',
              consentVersion: ESIGN_CONSENT_VERSION,
            });
          }
          if (req.body?.consentVersion !== ESIGN_CONSENT_VERSION) {
            throw esignError(409, 'consentVersion does not match the current consent text — reload the proposal', {
              code: 'ESIGN_CONSENT_VERSION_MISMATCH',
              consentVersion: ESIGN_CONSENT_VERSION,
            });
          }
          if (!signer.name || !signer.email) {
            throw esignError(409, 'signer name/email are missing from the authenticated profile — complete the profile before signing', {
              code: 'SIGNER_PROFILE_INCOMPLETE',
            });
          }
        }

        const payloadHash = sha256Hex(canonicalJson({
          decision,
          comment,
          exceptions,
          signatureHash: signature?.signatureHash ?? null,
          consentVersion: decision === 'comment' ? null : ESIGN_CONSENT_VERSION,
        }));
        const auditId = `decision-${sha256Hex(`${signer.uid}:${idempotencyKey}`).slice(0, 40)}`;
        const proposalRef = proposalsRef(projectId).doc(proposalId);
        const auditRef = proposalRef.collection('audit').doc(auditId);

        const outcome = await db.runTransaction(async (tx: any) => {
          const [proposalSnap, auditSnap] = await Promise.all([tx.get(proposalRef), tx.get(auditRef)]);
          if (!proposalSnap.exists) throw esignError(404, 'Proposal not found');
          const proposal = proposalSnap.data() || {};

          // Idempotent replay wins over every state check: the stored
          // outcome is returned and nothing is written again.
          if (auditSnap.exists) {
            const prior = auditSnap.data() || {};
            if (prior.payloadHash !== payloadHash || prior.actorUid !== signer.uid) {
              throw esignError(409, 'idempotencyKey was already used for a different decision', {
                code: 'IDEMPOTENCY_KEY_REUSED',
              });
            }
            return { proposal, replay: true, priorDecision: prior.decision as string };
          }

          if (!OPEN_PROPOSAL_STATUSES.has(proposal.status)) {
            throw esignError(409, `Proposal is ${proposal.status || 'not pending'} and can no longer be decided`, {
              code: 'PROPOSAL_NOT_PENDING',
              status: proposal.status ?? null,
            });
          }
          const requiredSigners = proposal.requiredSigners === 2 ? 2 : 1;
          const priorSignatures: any[] = Array.isArray(proposal.signatures) ? proposal.signatures : [];
          const alreadySigned = priorSignatures.some((s) => s?.signerUid === signer.uid);
          if (decision !== 'comment' && alreadySigned) {
            throw esignError(409, 'You have already signed this proposal — the second signature must come from the other client', {
              code: 'ALREADY_SIGNED_AWAITING_SECOND',
            });
          }
          if (decision === 'approve' && priorSignatures.length > 0) {
            const locked = Array.isArray(proposal.pendingExceptions) ? proposal.pendingExceptions : [];
            if (canonicalJson(locked) !== canonicalJson(exceptions)) {
              throw esignError(409, 'The first signer approved with specific item exceptions — the second signature must approve the same exceptions, or reject the proposal', {
                code: 'EXCEPTIONS_LOCKED_BY_FIRST_SIGNER',
                pendingExceptions: locked,
              });
            }
          }
          const expiresMs = parseExpiryMs(proposal.expiresAtIso);
          const now = new Date();
          if (expiresMs === null || expiresMs < now.getTime()) {
            // Commit the expiry transition + audit, then report 410 —
            // throwing here would roll the writes back.
            tx.update(proposalRef, {
              status: 'expired',
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
            tx.create(
              proposalRef.collection('audit').doc('expired'),
              auditRecord(req, {
                action: 'expired',
                proposalId,
                projectId,
                actorUid: signer.uid,
                actorName: signer.name,
                actorEmail: signer.email,
                actorRole: signer.role,
                snapshotHash: proposal.snapshotHash ?? null,
                expiresAtIso: proposal.expiresAtIso ?? null,
              }),
            );
            return { expired: true as const };
          }

          const storedItems: any[] = Array.isArray(proposal.items) ? proposal.items : [];
          const storedIds = new Set(storedItems.map((i) => i?.selectionId));
          for (const ex of exceptions) {
            if (!storedIds.has(ex.selectionId)) {
              throw esignError(400, `exception selection ${ex.selectionId} is not part of this proposal`);
            }
          }
          if (decision === 'approve' && exceptions.length >= storedItems.length) {
            throw esignError(400, 'at least one selection must be approved — use reject to decline the whole proposal');
          }

          // Re-read every selection and re-derive the snapshot: any
          // pricing/option/item change since creation (or a guard now
          // failing, incl. a legacy unsigned approval landing in the
          // meantime) fails closed with nothing transitioned.
          const selSnaps = await Promise.all(
            storedItems.map((i) => tx.get(selectionRef(projectId, String(i.selectionId)))),
          );
          const currentItems: SnapshotItem[] = [];
          const blocked: any[] = [];
          storedItems.forEach((stored, idx) => {
            const snap = selSnaps[idx];
            try {
              currentItems.push(snapshotSelection(
                String(stored.selectionId),
                stored.optionId ?? null,
                snap.exists ? snap.data() : null,
              ));
            } catch (e: any) {
              if (Array.isArray(e?.extra?.blocked)) blocked.push(...e.extra.blocked);
              else throw e;
            }
          });
          if (blocked.length > 0) {
            throw esignError(409, 'One or more selections changed since this proposal was created', {
              code: blocked[0].code,
              blocked,
            });
          }
          if (currentItems.some((i) => i.overage > 0)) {
            throw esignError(409, 'A selection is now over its allowance — it must go through the single selection approve route', {
              code: 'OVERAGE_REQUIRES_SINGLE_APPROVE',
            });
          }
          const currentHash = snapshotHashFor(
            projectId, proposal.title ?? null, currentItems, proposal.requiredSigners,
          );
          if (currentHash !== proposal.snapshotHash) {
            throw esignError(409, 'Proposal is stale — a selection changed after it was created. Ask the builder to reissue it.', {
              code: 'PROPOSAL_STALE',
            });
          }

          const decidedAtIso = now.toISOString();
          const exceptionById = new Map(exceptions.map((e) => [e.selectionId, e]));
          const approvedIds: string[] = [];
          // First of two required signatures: record only, transition
          // nothing. The proposal stays open for the other spouse.
          const isPartialSignature = decision === 'approve'
            && requiredSigners === 2 && priorSignatures.length === 0;
          const signatureRecord = {
            signerUid: signer.uid,
            signerName: signer.name,
            signedAtIso: decidedAtIso,
            signatureHash: signature?.signatureHash ?? null,
          };
          const decisionHash = sha256Hex(canonicalJson({
            snapshotHash: proposal.snapshotHash,
            decision,
            exceptions,
            comment,
            signerUid: signer.uid,
            consentVersion: decision === 'comment' ? null : ESIGN_CONSENT_VERSION,
            consentTextHash: decision === 'comment' ? null : sha256Hex(ESIGN_CONSENT_TEXT),
            signatureHash: signature?.signatureHash ?? null,
            // Final two-signer hash binds BOTH signatures; omitted for
            // single-signer so the original hash formula is unchanged.
            coSigners: priorSignatures.length > 0
              ? priorSignatures.map((s) => ({ signerUid: s.signerUid, signatureHash: s.signatureHash ?? null }))
              : undefined,
            decidedAtIso,
          }));

          // Selection transitions. Comment and a partial (first of two)
          // signature transition NOTHING.
          if (decision !== 'comment' && !isPartialSignature) {
            const internalSnaps = await Promise.all(
              storedItems.map((i) => tx.get(selectionInternalRef(db, projectId, String(i.selectionId)))),
            );
            storedItems.forEach((stored, idx) => {
              const selectionId = String(stored.selectionId);
              const sel = selSnaps[idx].data() || {};
              const internal = internalSnaps[idx].exists ? internalSnaps[idx].data() || {} : {};
              const exception = exceptionById.get(selectionId);
              const selRef = selectionRef(projectId, selectionId);
              if (decision === 'approve' && !exception) {
                approvedIds.push(selectionId);
                const audit = buildApprovalAudit(
                  { ...sel, approvalHistory: mergeApprovalHistory(internal.approvalHistory, sel.approvalHistory) },
                  { approvedBy: signer.uid, approvedByName: signer.name || '' },
                  decidedAtIso,
                );
                const { approvalHistory, ...auditMain } = audit;
                tx.set(
                  selectionInternalRef(db, projectId, selectionId),
                  {
                    approvedByEmail: signer.email,
                    approvalHistory,
                    esign: {
                      proposalId,
                      decisionHash,
                      signatureHash: signature?.signatureHash ?? null,
                      signedAtIso: decidedAtIso,
                      signatures: [...priorSignatures, signatureRecord],
                    },
                  },
                  { merge: true },
                );
                tx.update(selRef, {
                  ...auditMain,
                  ...(Object.prototype.hasOwnProperty.call(sel, 'approvalHistory')
                    ? { approvalHistory: admin.firestore.FieldValue.delete() }
                    : {}),
                  approvedBy: signer.uid,
                  approvedByName: signer.name,
                  approvedByRole: 'client',
                  approvedAt: admin.firestore.FieldValue.serverTimestamp(),
                  clientApprovalStatus: 'Approved',
                  status: 'approved',
                  changeOrderId: null,
                  approvedOverage: 0,
                  purchaseAuthorization: 'not_authorized',
                  purchaseAuthorizedBy: null,
                  purchaseAuthorizedAt: null,
                  esignProposalId: proposalId,
                  esignSignerNames: [...priorSignatures.map((s) => s.signerName), signer.name],
                  esignDecision: 'approved',
                  esignDecisionHash: decisionHash,
                  esignDecidedAtIso: decidedAtIso,
                  ...(stored.optionId ? { selectedOptionId: stored.optionId } : {}),
                  ...(Array.isArray(sel.items)
                    ? { items: sel.items.map((i: any) => (i?.status === 'proposed' ? { ...i, status: 'approved' } : i)) }
                    : {}),
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                });
              } else if (decision === 'reject' || exception?.action === 'reject') {
                // Rejected (whole proposal or one exception): back to
                // builder review, never approved, purchase stays
                // unauthorized, items stay proposed.
                tx.update(selRef, {
                  clientApprovalStatus: 'Checking w/ Builder',
                  purchaseAuthorization: 'not_authorized',
                  purchaseAuthorizedBy: null,
                  purchaseAuthorizedAt: null,
                  // NOT esignProposalId: that marker means "approved by
                  // e-sign" for the legacy-unsigned guard; a rejection
                  // must not make a later unsigned approval look signed.
                  lastEsignProposalId: proposalId,
                  esignDecision: 'rejected',
                  esignDecisionHash: decisionHash,
                  esignDecidedAtIso: decidedAtIso,
                  esignComment: exception?.comment ?? comment,
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                });
              } else if (exception?.action === 'comment') {
                // Comment exception: selection stays awaiting the
                // client; only the comment stamp lands.
                tx.update(selRef, {
                  lastEsignProposalId: proposalId,
                  esignDecision: 'commented',
                  esignComment: exception.comment,
                  esignDecidedAtIso: decidedAtIso,
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                });
              }
            });
          }

          const nextStatus = decision === 'comment'
            ? proposal.status
            : isPartialSignature
              ? 'awaiting_second_signature'
              : decision === 'reject'
                ? 'rejected'
                : exceptions.length > 0 ? 'approved_with_exceptions' : 'approved';
          const proposalUpdate: Record<string, any> = decision === 'comment'
            ? {
                commentCount: (Number(proposal.commentCount) || 0) + 1,
                lastCommentAtIso: decidedAtIso,
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              }
            : isPartialSignature
              ? {
                  status: nextStatus,
                  signatures: [signatureRecord],
                  pendingExceptions: exceptions,
                  pendingComment: comment,
                  signerName: signer.name,
                  firstDecisionHash: decisionHash,
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                }
              : {
                  status: nextStatus,
                  decision,
                  decidedAtIso,
                  signerName: signer.name,
                  decisionHash,
                  exceptions,
                  approvedSelectionIds: approvedIds,
                  signatures: decision === 'approve'
                    ? [...priorSignatures, signatureRecord]
                    : priorSignatures,
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                };
          tx.update(proposalRef, proposalUpdate);
          tx.create(auditRef, auditRecord(req, {
            action: decision === 'comment' ? 'commented'
              : isPartialSignature ? 'signed_partial'
                : decision === 'reject' ? 'rejected' : 'approved',
            proposalId,
            projectId,
            actorUid: signer.uid,
            actorName: signer.name,
            actorEmail: signer.email,
            actorRole: signer.role,
            decision,
            comment,
            exceptions,
            approvedSelectionIds: approvedIds,
            snapshotHash: proposal.snapshotHash,
            decisionHash,
            payloadHash,
            consentVersion: decision === 'comment' ? null : ESIGN_CONSENT_VERSION,
            consentTextHash: decision === 'comment' ? null : sha256Hex(ESIGN_CONSENT_TEXT),
            consent: decision === 'comment' ? null : true,
            intentAcknowledged: decision === 'comment' ? null : true,
            requiredSigners,
            signaturesReceived: decision === 'approve'
              ? priorSignatures.length + 1 : priorSignatures.length,
            signatureType: signature?.type ?? null,
            // Internal-only (audit subcollection is rules-denied):
            signaturePayload: signature?.payload ?? null,
            signatureHash: signature?.signatureHash ?? null,
            decidedAtIso,
          }));
          return {
            proposal: { ...proposal, ...proposalUpdate },
            replay: false,
            priorDecision: decision as string,
          };
        });

        if ((outcome as any).expired) {
          return res.status(410).json({
            error: 'Proposal has expired — ask the builder to reissue it',
            code: 'PROPOSAL_EXPIRED',
          });
        }
        const done = outcome as { proposal: any; replay: boolean; priorDecision: string };
        return res.json({
          ...sanitizeProposalForClient(proposalId, done.proposal),
          replay: done.replay,
        });
      } catch (e: any) {
        return sendError(res, e, 'Failed to record proposal decision');
      }
    },
  );

  // ── Revoke (staff/designer, pending only, idempotent) ────────────────────
  app.post(
    '/api/projects/:projectId/selection-proposals/:proposalId/revoke',
    requireProposalCreator,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const projectId = String(req.params.projectId);
        const proposalId = String(req.params.proposalId);
        if (!isValidId(proposalId)) throw esignError(404, 'Proposal not found');
        const actor = actorOf(req);
        const reason = cleanStr(req.body?.reason, 500);
        const proposalRef = proposalsRef(projectId).doc(proposalId);
        const outcome = await db.runTransaction(async (tx: any) => {
          const snap = await tx.get(proposalRef);
          if (!snap.exists) throw esignError(404, 'Proposal not found');
          const proposal = snap.data() || {};
          if (proposal.status === 'revoked') return { proposal, replay: true };
          if (!OPEN_PROPOSAL_STATUSES.has(proposal.status)) {
            throw esignError(409, `Proposal is ${proposal.status} and cannot be revoked`, {
              code: 'PROPOSAL_NOT_PENDING',
            });
          }
          const update = {
            status: 'revoked',
            revokedAtIso: new Date().toISOString(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          };
          tx.update(proposalRef, update);
          tx.create(
            proposalRef.collection('audit').doc('revoked'),
            auditRecord(req, {
              action: 'revoked',
              proposalId,
              projectId,
              actorUid: actor.uid,
              actorName: actor.name,
              actorEmail: actor.email,
              actorRole: actor.role,
              reason,
              snapshotHash: proposal.snapshotHash ?? null,
            }),
          );
          return { proposal: { ...proposal, ...update }, replay: false };
        });
        return res.json({
          ...sanitizeProposalForClient(proposalId, outcome.proposal),
          replay: outcome.replay,
        });
      } catch (e: any) {
        return sendError(res, e, 'Failed to revoke selection proposal');
      }
    },
  );

  // ── Reissue (staff/designer): designer edited while awaiting client ────
  // Supersedes the old proposal with version+1 snapshotting CURRENT
  // selections and re-notifies every owning client (in-app/email/push,
  // never SMS). Any partial signature on the old version is discarded —
  // changed content needs fresh signatures from all required signers.
  app.post(
    '/api/projects/:projectId/selection-proposals/:proposalId/reissue',
    requireProposalCreator,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const projectId = String(req.params.projectId);
        const proposalId = String(req.params.proposalId);
        if (!isValidId(proposalId)) throw esignError(404, 'Proposal not found');
        const actor = actorOf(req);
        const reason = cleanStr(req.body?.reason, 500);
        const notify = req.body?.notify !== false;
        const expiresInDaysRaw = req.body?.expiresInDays;
        const expiresInDays = expiresInDaysRaw === undefined ? DEFAULT_EXPIRY_DAYS : Number(expiresInDaysRaw);
        if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > MAX_EXPIRY_DAYS) {
          throw esignError(400, `expiresInDays must be an integer 1–${MAX_EXPIRY_DAYS}`);
        }
        const oldRef = proposalsRef(projectId).doc(proposalId);
        const outcome = await db.runTransaction(async (tx: any) => {
          const oldSnap = await tx.get(oldRef);
          if (!oldSnap.exists) throw esignError(404, 'Proposal not found');
          const old = oldSnap.data() || {};
          if (old.status === 'superseded' && old.supersededByProposalId) {
            const nextSnap = await tx.get(proposalsRef(projectId).doc(String(old.supersededByProposalId)));
            if (nextSnap.exists) {
              return {
                proposal: nextSnap.data() || {},
                proposalId: String(old.supersededByProposalId),
                replay: true,
                notifiedCount: 0,
              };
            }
          }
          // Decided proposals are signed records — never reissuable, even
          // after their expiry time passes.
          const reissuable = OPEN_PROPOSAL_STATUSES.has(old.status)
            || old.status === 'expired' || old.status === 'revoked';
          if (!reissuable) {
            throw esignError(409, `Proposal is ${old.status} and cannot be reissued`, {
              code: 'PROPOSAL_NOT_REISSUABLE',
              status: old.status ?? null,
            });
          }
          const choices = (Array.isArray(old.items) ? old.items : []).map((i: any) => ({
            selectionId: String(i.selectionId),
            optionId: i.optionId ?? null,
          }));
          if (choices.length === 0) throw esignError(409, 'Proposal has no items to reissue');
          const selSnaps = await Promise.all(
            choices.map((c) => tx.get(selectionRef(projectId, c.selectionId))),
          );
          const blocked: any[] = [];
          const items: SnapshotItem[] = [];
          choices.forEach((choice, idx) => {
            try {
              items.push(snapshotSelection(
                choice.selectionId, choice.optionId,
                selSnaps[idx].exists ? selSnaps[idx].data() : null,
              ));
            } catch (e: any) {
              if (Array.isArray(e?.extra?.blocked)) blocked.push(...e.extra.blocked);
              else throw e;
            }
          });
          if (blocked.length > 0) {
            throw esignError(409, 'One or more selections cannot be reissued', {
              code: blocked[0].code, blocked,
            });
          }
          if (items.some((i) => i.overage > 0)) {
            throw esignError(409, 'A selection is now over its allowance — approve it through the single selection approve route', {
              code: 'OVERAGE_REQUIRES_SINGLE_APPROVE',
            });
          }
          const requiredSigners = old.requiredSigners === 2 ? 2 : 1;
          const version = (typeof old.version === 'number' ? old.version : 1) + 1;
          const title = old.title ?? null;
          const snapshotHash = snapshotHashFor(projectId, title, items, requiredSigners);
          const now = new Date();
          const newId = `prop-${randomUUID()}`;
          const newRef = proposalsRef(projectId).doc(newId);
          const proposal: Record<string, any> = {
            projectId,
            ...(typeof old.orgId === 'string' && old.orgId ? { orgId: old.orgId } : {}),
            title,
            status: 'pending',
            items: items.map((i) => i.client),
            itemCount: items.length,
            totalAllowanceAmount: round2(items.reduce((s, i) => s + i.client.allowanceAmount, 0)),
            totalSelectedAmount: round2(items.reduce((s, i) => s + i.client.selectedAmount, 0)),
            totalOverageAmount: 0,
            snapshotHash,
            consentVersion: ESIGN_CONSENT_VERSION,
            createdByUid: actor.uid,
            createdByName: actor.name,
            createdByRole: actor.role,
            createdAtIso: now.toISOString(),
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            expiresAtIso: new Date(now.getTime() + expiresInDays * 24 * 3600 * 1000).toISOString(),
            decision: null,
            decidedAtIso: null,
            signerName: null,
            decisionHash: null,
            exceptions: [],
            approvedSelectionIds: [],
            commentCount: 0,
            lastCommentAtIso: null,
            requiredSigners,
            signatures: [],
            version,
            supersedesProposalId: proposalId,
            supersededByProposalId: null,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          };
          // Resolve re-notify recipients BEFORE any write (Firestore
          // transactions require all reads first). Uids come only from
          // the project + linked contacts; body recipients never trusted.
          const notifyTargets: Array<{ uid: string; ref: any }> = [];
          if (notify) {
            const projectSnap = await tx.get(db.collection('projects').doc(projectId));
            const project = projectSnap.exists ? projectSnap.data() || {} : {};
            const clientUids = new Set<string>();
            for (const key of ['clientUid', 'clientUserId']) {
              if (typeof project[key] === 'string' && project[key]) clientUids.add(project[key]);
            }
            const contactIds = new Set<string>();
            const rawIds = project.clientIds;
            const idList = Array.isArray(rawIds) ? rawIds.map(String)
              : typeof rawIds === 'string'
                ? (() => { try { const p = JSON.parse(rawIds); return Array.isArray(p) ? p.map(String) : rawIds.split(',').map((s: string) => s.trim()); } catch { return rawIds.split(',').map((s: string) => s.trim()); } })()
                : [];
            idList.filter(Boolean).forEach((id) => contactIds.add(id));
            for (const key of ['clientId', 'clientContactId']) {
              if (typeof project[key] === 'string' && project[key]) contactIds.add(project[key]);
            }
            const contactSnaps = await Promise.all(
              [...contactIds].map((id) => tx.get(db.collection('contacts').doc(id))),
            );
            contactSnaps.forEach((snap: any) => {
              const linked = snap.exists ? snap.data()?.linkedUserId : null;
              if (typeof linked === 'string' && linked) clientUids.add(linked);
            });
            for (const uid of clientUids) {
              const ref = db.collection('notifications')
                .doc(`selprop-${sha256Hex(`${newId}:${uid}`).slice(0, 40)}`);
              const existing = await tx.get(ref);
              if (!existing.exists) notifyTargets.push({ uid, ref });
            }
          }
          tx.create(newRef, proposal);
          tx.create(newRef.collection('audit').doc('created'), auditRecord(req, {
            action: 'created',
            proposalId: newId,
            projectId,
            actorUid: actor.uid,
            actorName: actor.name,
            actorEmail: actor.email,
            actorRole: actor.role,
            snapshotHash,
            selectionIds: choices.map((c) => c.selectionId),
            expiresAtIso: proposal.expiresAtIso,
            version,
            supersedesProposalId: proposalId,
            reason,
          }));
          tx.update(oldRef, {
            status: 'superseded',
            supersededByProposalId: newId,
            supersededAtIso: now.toISOString(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          tx.create(oldRef.collection('audit').doc('superseded'), auditRecord(req, {
            action: 'superseded',
            proposalId,
            projectId,
            actorUid: actor.uid,
            actorName: actor.name,
            actorEmail: actor.email,
            actorRole: actor.role,
            supersededByProposalId: newId,
            version,
            reason,
            discardedSignatures: Array.isArray(old.signatures) ? old.signatures.length : 0,
          }));
          // Clear the designer-edit re-notify flag the edit paths stamp.
          choices.forEach((c) => {
            tx.update(selectionRef(projectId, c.selectionId), {
              needsReNotify: false,
              lastProposalVersion: version,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          });
          let notifiedCount = 0;
          for (const { uid, ref } of notifyTargets) {
            tx.create(ref, {
              userId: uid,
              kind: 'selection_proposal_reissued',
              title: 'Updated selections need your signature',
              body: `${title || 'Selection proposal'} was updated (version ${version}) and needs a fresh signature.`,
              link: '/client-portal/selections',
              projectId,
              fromUserName: actor.name,
              channels: { inApp: true, email: true, sms: false, push: true },
              emailSubject: 'Updated selections need your signature',
              emailBody: `${title || 'A selection proposal'} was updated (version ${version}). Please review and sign the updated version in your client portal. Any earlier signature on the old version no longer applies.`,
              hidden: false,
              read: false,
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
            });
            notifiedCount += 1;
          }
          return { proposal, proposalId: newId, replay: false, notifiedCount };
        });
        return res.status(outcome.replay ? 200 : 201).json({
          ...sanitizeProposalForClient(outcome.proposalId, outcome.proposal),
          replay: outcome.replay,
          supersededProposalId: proposalId,
          notifiedCount: outcome.notifiedCount,
        });
      } catch (e: any) {
        return sendError(res, e, 'Failed to reissue selection proposal');
      }
    },
  );
}
