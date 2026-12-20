// AI invoice reading — human-review queue (feat/70-ai).
//
// Extracted invoices (analyzeBill OCR, Gmail scanner, AI Inbox) land HERE
// first as `pending_review`. Nothing reaches `ap_invoices` — the payable
// ledger — until a human approves (optionally after editing the extracted
// fields). Reject creates nothing. This replaces the scanner's old
// high-confidence `auto_approved` direct-to-ledger write.
//
// Dedupe: vendor + invoiceNumber + amount (all three required) → sha256
// dedupeKey. The queue doc id is derived from the key, so re-scanning the
// same invoice is an atomic no-op, and approval creates the AP invoice
// under a key-derived id so a double-approve / duplicate extraction can
// never create two payables. Extractions missing an invoice number cannot
// be deduped reliably and are queued without a key (human decides).
//
// Job attribution: never guessed. An explicit projectId is verified
// against live projects; a jobName stamps projectId only on an unambiguous
// single-project name match (projectAttribution). Unknown stays unknown
// (projectId: null) through approval — staff assign later via the existing
// PATCH /api/ap/invoices/:id.
//
// Routes (staff: admin/gc — money review, PM excluded like other financials):
//   POST  /api/ap/review-queue              intake an extraction → pending_review
//   GET   /api/ap/review-queue?status=      list (default pending_review)
//   PATCH /api/ap/review-queue/:id          edit extracted fields (pending only)
//   POST  /api/ap/review-queue/:id/approve  edits optional → creates AP invoice
//   POST  /api/ap/review-queue/:id/reject   creates nothing

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { createHash } from 'crypto';
import { attributeByJobName, type ProjectRef } from './projectAttribution';
import { resolveOrgIdForWrite, financialOrgScope, financialRowInOrg, requestedOrgIdFromReq, TenantAuthError } from '../lib/tenantAuth';

export const REVIEW_QUEUE_COLLECTION = 'invoice_review_queue';

export type ReviewStatus = 'pending_review' | 'approved' | 'rejected';

/** Extraction shapes we accept: analyzeBill, scanner classifier, AI Inbox. */
export interface ExtractedInvoiceInput {
  vendor?: string | null;
  vendorName?: string | null;
  invoiceNumber?: string | null;
  amount?: number | null;
  amountUsd?: number | null;
  invoiceDate?: string | null;
  billDate?: string | null;
  documentDate?: string | null;
  dueDate?: string | null;
  jobName?: string | null;
  projectReference?: string | null;
  projectId?: string | null;
  trade?: string | null;
  category?: string | null;
  confidence?: string | number | null;
  description?: string | null;
  summary?: string | null;
  notes?: string | null;
  aiNotes?: string | null;
  attachmentPaths?: string[];
  lineItems?: Array<Record<string, any>>;
  // Provenance (scanner / inbox)
  gmailMessageId?: string | null;
  gmailThreadId?: string | null;
  subject?: string | null;
  fromEmail?: string | null;
  fromName?: string | null;
  rawBodySnippet?: string | null;
}

export interface NormalizedExtraction {
  vendor: string | null;
  invoiceNumber: string | null;
  amount: number | null;
  invoiceDate: string | null;
  dueDate: string | null;
  jobName: string | null;
  projectId: string | null;
  trade: string;
  confidence: string;
  description: string | null;
  aiNotes: string;
  attachmentPaths: string[];
  lineItems: Array<Record<string, any>>;
}

const EDITABLE_KEYS = [
  'vendor', 'invoiceNumber', 'amount', 'invoiceDate', 'dueDate',
  'jobName', 'projectId', 'trade', 'description',
] as const;

function cleanStr(v: any, max = 300): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().slice(0, max);
  return s || null;
}

function cleanAmount(v: any): number | null {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100) / 100;
}

function cleanDate(v: any): string | null {
  const s = cleanStr(v, 40);
  if (!s) return null;
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

export function normalizeExtraction(input: ExtractedInvoiceInput): NormalizedExtraction {
  const conf = input.confidence;
  return {
    vendor: cleanStr(input.vendor ?? input.vendorName),
    invoiceNumber: cleanStr(input.invoiceNumber, 80),
    amount: cleanAmount(input.amount ?? input.amountUsd),
    invoiceDate: cleanDate(input.invoiceDate ?? input.billDate ?? input.documentDate),
    dueDate: cleanDate(input.dueDate),
    jobName: cleanStr(input.jobName ?? input.projectReference),
    projectId: cleanStr(input.projectId, 120),
    trade: cleanStr(input.trade ?? input.category, 80) || 'Other',
    confidence:
      typeof conf === 'number'
        ? conf >= 0.85 ? 'high' : conf >= 0.5 ? 'medium' : 'low'
        : cleanStr(conf, 20) || 'low',
    description: cleanStr(input.description ?? input.summary, 500),
    aiNotes: cleanStr(input.aiNotes ?? input.notes, 1000) || '',
    attachmentPaths: Array.isArray(input.attachmentPaths)
      ? input.attachmentPaths.filter((p) => typeof p === 'string').slice(0, 20)
      : [],
    lineItems: Array.isArray(input.lineItems) ? input.lineItems.slice(0, 100) : [],
  };
}

/** sha256 over normalized vendor|invoice#|amount-cents; null if any part missing. */
export function invoiceDedupeKey(
  vendor: string | null,
  invoiceNumber: string | null,
  amount: number | null,
): string | null {
  if (!vendor || !invoiceNumber || amount == null) return null;
  const v = vendor.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const inv = invoiceNumber.toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (!v || !inv) return null;
  const cents = Math.round(amount * 100);
  return createHash('sha256').update(`${v}|${inv}|${cents}`).digest('hex');
}

// 128-bit prefix keeps ids short:
// "ap_approve:q_" + 32 hex = 45 bytes.
export function queueDocIdForKey(dedupeKey: string): string {
  return `q_${dedupeKey.slice(0, 32)}`;
}
export function apDocIdForKey(dedupeKey: string): string {
  return `ap_${dedupeKey.slice(0, 32)}`;
}

async function fetchProjectRefs(db: admin.firestore.Firestore): Promise<ProjectRef[]> {
  const snap = await db.collection('projects').get();
  return snap.docs.map((d) => {
    const data = d.data() as any;
    return { id: d.id, name: String(data?.name || data?.projectName || '') };
  });
}

/**
 * Resolve job attribution without guessing. Explicit projectId must exist;
 * jobName stamps only on unambiguous match; otherwise projectId stays null.
 * Throws {code:'bad_request'} on an unknown explicit projectId.
 */
export async function resolveJobAttribution(
  db: admin.firestore.Firestore,
  fields: { projectId: string | null; jobName: string | null },
): Promise<{ projectId: string | null; jobName: string | null; projectIdSource: string | null }> {
  const projects = await fetchProjectRefs(db);
  if (fields.projectId) {
    const match = projects.find((p) => p.id === fields.projectId);
    if (!match) {
      throw Object.assign(new Error(`Unknown projectId: ${fields.projectId}`), { code: 'bad_request' });
    }
    return { projectId: match.id, jobName: match.name || fields.jobName, projectIdSource: 'explicit' };
  }
  const attr = attributeByJobName(fields.jobName, projects);
  return { projectId: attr.projectId, jobName: attr.jobName, projectIdSource: attr.source };
}

export interface EnqueueResult {
  id: string;
  status: ReviewStatus;
  duplicate: boolean;
  duplicateOf?: 'queue' | 'ap_invoice';
  apInvoiceId?: string;
  dedupeKey: string | null;
}

/**
 * Intake one extraction into the review queue. Reused by the Gmail scanner
 * and the intake route; analyzeBill/AI-Inbox callers post the same shape.
 * A duplicate (same vendor+invoice#+amount) returns the existing item
 * instead of queueing a second copy; a previously REJECTED item is
 * re-queued as pending_review with the fresh extraction (a human may have
 * rejected a bad read, not the invoice itself).
 */
export async function enqueueExtractedInvoice(
  db: admin.firestore.Firestore,
  input: ExtractedInvoiceInput,
  source: string,
): Promise<EnqueueResult> {
  const x = normalizeExtraction(input);
  const dedupeKey = invoiceDedupeKey(x.vendor, x.invoiceNumber, x.amount);
  const attribution = await resolveJobAttribution(db, x);
  const now = admin.firestore.FieldValue.serverTimestamp();
  const queueOrgId = attribution.projectId
    ? await resolveOrgIdForWrite(db as any, { projectId: attribution.projectId }) : undefined;

  const doc: Record<string, any> = {
    ...(queueOrgId ? { orgId: queueOrgId } : {}),
    status: 'pending_review' as ReviewStatus,
    source,
    vendor: x.vendor,
    invoiceNumber: x.invoiceNumber,
    amount: x.amount,
    invoiceDate: x.invoiceDate,
    dueDate: x.dueDate,
    jobName: attribution.jobName,
    projectId: attribution.projectId, // null = unknown, never guessed
    projectIdSource: attribution.projectIdSource,
    trade: x.trade,
    confidence: x.confidence,
    description: x.description,
    aiNotes: x.aiNotes,
    attachmentPaths: x.attachmentPaths,
    lineItems: x.lineItems,
    dedupeKey,
    gmailMessageId: cleanStr(input.gmailMessageId, 120),
    gmailThreadId: cleanStr(input.gmailThreadId, 120),
    subject: cleanStr(input.subject, 500),
    fromEmail: cleanStr(input.fromEmail, 200),
    fromName: cleanStr(input.fromName, 200),
    rawBodySnippet: cleanStr(input.rawBodySnippet, 500),
    apInvoiceId: null,
    reviewedBy: null,
    reviewedAt: null,
    rejectReason: null,
    updatedAt: now,
  };

  if (!dedupeKey) {
    const ref = db.collection(REVIEW_QUEUE_COLLECTION).doc();
    await ref.set({ ...doc, createdAt: now });
    return { id: ref.id, status: 'pending_review', duplicate: false, dedupeKey: null };
  }

  // Already a payable? (approved earlier, possibly via legacy path)
  const apSnap = await db.collection('ap_invoices').doc(apDocIdForKey(dedupeKey)).get();
  const apByKey = apSnap.exists ? null : await db.collection('ap_invoices')
    .where('dedupeKey', '==', dedupeKey).limit(1).get();
  if (apSnap.exists || (apByKey && !apByKey.empty)) {
    const existingApId = apSnap.exists ? apSnap.id : apByKey!.docs[0].id;
    return {
      id: queueDocIdForKey(dedupeKey), status: 'approved', duplicate: true,
      duplicateOf: 'ap_invoice', apInvoiceId: existingApId, dedupeKey,
    };
  }

  const ref = db.collection(REVIEW_QUEUE_COLLECTION).doc(queueDocIdForKey(dedupeKey));
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      const existing = snap.data() as any;
      if (existing.status === 'rejected') {
        tx.set(ref, { ...doc, createdAt: existing.createdAt || now, requeuedAt: now });
        return { id: ref.id, status: 'pending_review' as ReviewStatus, duplicate: false, dedupeKey };
      }
      return {
        id: ref.id, status: existing.status as ReviewStatus, duplicate: true,
        duplicateOf: 'queue' as const, apInvoiceId: existing.apInvoiceId || undefined, dedupeKey,
      };
    }
    tx.set(ref, { ...doc, createdAt: now });
    return { id: ref.id, status: 'pending_review' as ReviewStatus, duplicate: false, dedupeKey };
  });
}

/** Apply human edits to a normalized field set; returns merged fields. */
function applyEdits(base: Record<string, any>, edits: any): Record<string, any> {
  const merged = { ...base };
  if (!edits || typeof edits !== 'object') return merged;
  for (const k of EDITABLE_KEYS) {
    if (!(k in edits)) continue;
    if (k === 'amount') merged.amount = cleanAmount(edits.amount);
    else if (k === 'invoiceDate' || k === 'dueDate') merged[k] = cleanDate(edits[k]);
    else merged[k] = cleanStr(edits[k], k === 'description' ? 500 : 300);
  }
  return merged;
}

/** 409 if the (possibly edited) dedupe key already exists elsewhere. */
async function assertNoDedupeCollision(
  db: admin.firestore.Firestore,
  selfId: string,
  dedupeKey: string | null,
): Promise<void> {
  if (!dedupeKey) return;
  const [queueSnap, apSnap] = await Promise.all([
    db.collection(REVIEW_QUEUE_COLLECTION).where('dedupeKey', '==', dedupeKey).limit(5).get(),
    db.collection('ap_invoices').where('dedupeKey', '==', dedupeKey).limit(1).get(),
  ]);
  const clash = queueSnap.docs.find(
    (d) => d.id !== selfId && (d.data() as any).status !== 'rejected',
  );
  if (clash || !apSnap.empty) {
    throw Object.assign(
      new Error('Duplicate invoice: same vendor, invoice number, and amount already exists.'),
      { code: 'conflict' },
    );
  }
}

export interface ApproveResult { apInvoiceId: string; alreadyApproved: boolean }

/**
 * Human approval — the ONLY path from extraction to payable. Applies any
 * edits, validates vendor + positive amount, then in one transaction marks
 * the queue item approved and creates the AP invoice (status 'approved',
 * paymentStatus 'unpaid', projectId possibly null = job unknown).
 * Idempotent: re-approving returns the original AP invoice id.
 */
export async function approveQueueItem(
  db: admin.firestore.Firestore,
  id: string,
  reviewerUid: string,
  edits?: any,
): Promise<ApproveResult> {
  const ref = db.collection(REVIEW_QUEUE_COLLECTION).doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('Review item not found'), { code: 'not_found' });
  const item = snap.data() as any;
  if (item.status === 'approved' && item.apInvoiceId) {
    return { apInvoiceId: item.apInvoiceId, alreadyApproved: true };
  }
  if (item.status !== 'pending_review') {
    throw Object.assign(new Error(`Cannot approve a ${item.status} item`), { code: 'conflict' });
  }

  // Edits/attribution derive from this read; the transaction re-checks
  // status, so a concurrent PATCH between read and commit can be
  // overwritten by the approver's view — acceptable: the approver is the
  // human deciding the final values (Claude check F5, accepted).
  const merged = applyEdits(item, edits);
  if (!merged.vendor) throw Object.assign(new Error('vendor is required to approve'), { code: 'bad_request' });
  if (merged.amount == null) throw Object.assign(new Error('a positive amount is required to approve'), { code: 'bad_request' });
  const attribution = await resolveJobAttribution(db, {
    projectId: merged.projectId ?? null,
    jobName: merged.jobName ?? null,
  });
  const dedupeKey = invoiceDedupeKey(merged.vendor, merged.invoiceNumber, merged.amount);
  await assertNoDedupeCollision(db, id, dedupeKey);

  // Deterministic AP id in both cases — key-derived, or queue-id-derived
  // for keyless items — so tx.create() atomically blocks a double-payable
  // even under concurrent approvals (Claude check F1).
  const apRef = dedupeKey
    ? db.collection('ap_invoices').doc(apDocIdForKey(dedupeKey))
    : db.collection('ap_invoices').doc(`apq_${id}`);
  const now = admin.firestore.FieldValue.serverTimestamp();
  const apOrgId = attribution.projectId
    ? await resolveOrgIdForWrite(db as any, { projectId: attribution.projectId }) : undefined;

  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(ref);
    const cur = fresh.data() as any;
    if (cur.status === 'approved' && cur.apInvoiceId) return; // raced approve
    if (cur.status !== 'pending_review') {
      throw Object.assign(new Error(`Cannot approve a ${cur.status} item`), { code: 'conflict' });
    }
    // create() (not set) so a key-derived AP id can never overwrite an
    // existing payable — the atomic half of dedupe.
    tx.create(apRef, {
      ...(apOrgId ? { orgId: apOrgId } : {}),
      vendor: merged.vendor,
      invoiceNumber: merged.invoiceNumber ?? null,
      amount: merged.amount,
      invoiceDate: merged.invoiceDate ?? null,
      dueDate: merged.dueDate ?? null,
      jobName: attribution.jobName,
      projectId: attribution.projectId,
      projectIdSource: attribution.projectIdSource,
      trade: merged.trade || 'Other',
      confidence: item.confidence || 'low',
      status: 'approved',
      paymentStatus: 'unpaid',
      paidDate: null,
      paidAmount: null,
      aiNotes: item.aiNotes || '',
      description: merged.description ?? null,
      lineItems: item.lineItems || [],
      attachmentPaths: item.attachmentPaths || [],
      dedupeKey,
      source: item.source || 'review_queue',
      reviewQueueId: id,
      gmailMessageId: item.gmailMessageId ?? null,
      gmailThreadId: item.gmailThreadId ?? null,
      subject: item.subject ?? null,
      fromEmail: item.fromEmail ?? null,
      fromName: item.fromName ?? null,
      rawBodySnippet: item.rawBodySnippet ?? null,
      reviewedBy: reviewerUid,
      reviewedAt: admin.firestore.Timestamp.now(),
      createdAt: now,
      updatedAt: now,
    });
    tx.update(ref, {
      status: 'approved',
      vendor: merged.vendor,
      invoiceNumber: merged.invoiceNumber ?? null,
      amount: merged.amount,
      invoiceDate: merged.invoiceDate ?? null,
      dueDate: merged.dueDate ?? null,
      jobName: attribution.jobName,
      projectId: attribution.projectId,
      projectIdSource: attribution.projectIdSource,
      trade: merged.trade || 'Other',
      description: merged.description ?? null,
      dedupeKey,
      apInvoiceId: apRef.id,
      reviewedBy: reviewerUid,
      reviewedAt: admin.firestore.Timestamp.now(),
      updatedAt: now,
    });
  });

  const after = await ref.get();
  return { apInvoiceId: (after.data() as any).apInvoiceId, alreadyApproved: false };
}

export async function rejectQueueItem(
  db: admin.firestore.Firestore,
  id: string,
  reviewerUid: string,
  reason?: string,
): Promise<{ alreadyRejected: boolean }> {
  const ref = db.collection(REVIEW_QUEUE_COLLECTION).doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('Review item not found'), { code: 'not_found' });
  const item = snap.data() as any;
  if (item.status === 'rejected') return { alreadyRejected: true };
  if (item.status !== 'pending_review') {
    throw Object.assign(new Error(`Cannot reject a ${item.status} item`), { code: 'conflict' });
  }
  await ref.update({
    status: 'rejected',
    rejectReason: cleanStr(reason, 500),
    reviewedBy: reviewerUid,
    reviewedAt: admin.firestore.Timestamp.now(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return { alreadyRejected: false };
}

function requireReviewStaff(req: any, res: any, next: any): void {
  const role = String(req.userProfile?.role || req.user?.role || '').toLowerCase();
  if (role !== 'admin' && role !== 'gc') {
    res.status(403).json({ error: 'Admin/GC access required for invoice review' });
    return;
  }
  next();
}

function sendError(res: any, e: any): any {
  if (e instanceof TenantAuthError) return res.status(403).json({ error: e.message });
  if (e?.code === 'bad_request') return res.status(400).json({ error: e.message });
  if (e?.code === 'not_found') return res.status(404).json({ error: e.message });
  if (e?.code === 'conflict' || e?.code === 6) {
    return res.status(409).json({ error: e?.code === 6 ? 'Duplicate invoice already exists.' : e.message });
  }
  console.error('[invoiceReviewQueue] error:', e);
  return res.status(500).json({ error: e?.message || 'Internal error' });
}

export function registerInvoiceReviewRoutes(app: Express, db: admin.firestore.Firestore): void {
  // Intake: an extraction (analyzeBill / AI Inbox shape) → pending_review.
  app.post('/api/ap/review-queue', requireReviewStaff, async (req: any, res: any) => {
    try {
      const body = req.body || {};
      const extraction = body.extraction && typeof body.extraction === 'object' ? body.extraction : body;
      const result = await enqueueExtractedInvoice(db, extraction, cleanStr(body.source, 60) || 'manual_intake');
      return res.status(result.duplicate ? 200 : 201).json({ ok: true, ...result });
    } catch (e: any) {
      return sendError(res, e);
    }
  });

  app.get('/api/ap/review-queue', requireReviewStaff, async (req: any, res: any) => {
    try {
      const status = cleanStr(req.query?.status, 40) || 'pending_review';
      if (!['pending_review', 'approved', 'rejected'].includes(status)) {
        return res.status(400).json({ error: `Invalid status: ${status}` });
      }
      const limit = Math.min(200, Math.max(1, parseInt(req.query?.limit, 10) || 100));
      const snap = await db
        .collection(REVIEW_QUEUE_COLLECTION)
        .where('status', '==', status)
        .orderBy('createdAt', 'desc')
        .limit(limit)
        .get();
      const scope = await financialOrgScope(db as any, req.user?.uid || '', requestedOrgIdFromReq(req));
      const items = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .filter((row: any) => financialRowInOrg(row, scope.orgId, scope.projectOrgById));
      return res.json({ ok: true, items });
    } catch (e: any) {
      return sendError(res, e);
    }
  });

  // Edit extracted fields while pending (does not approve).
  app.patch('/api/ap/review-queue/:id', requireReviewStaff, async (req: any, res: any) => {
    try {
      const ref = db.collection(REVIEW_QUEUE_COLLECTION).doc(req.params.id);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: 'Review item not found' });
      const item = snap.data() as any;
      if (item.status !== 'pending_review') {
        return res.status(409).json({ error: `Cannot edit a ${item.status} item` });
      }
      const merged = applyEdits(item, req.body || {});
      const attribution = await resolveJobAttribution(db, {
        projectId: merged.projectId ?? null,
        jobName: merged.jobName ?? null,
      });
      const dedupeKey = invoiceDedupeKey(merged.vendor, merged.invoiceNumber, merged.amount);
      await assertNoDedupeCollision(db, req.params.id, dedupeKey);
      await ref.update({
        vendor: merged.vendor ?? null,
        invoiceNumber: merged.invoiceNumber ?? null,
        amount: merged.amount ?? null,
        invoiceDate: merged.invoiceDate ?? null,
        dueDate: merged.dueDate ?? null,
        jobName: attribution.jobName,
        projectId: attribution.projectId,
        projectIdSource: attribution.projectIdSource,
        trade: merged.trade || 'Other',
        description: merged.description ?? null,
        dedupeKey,
        editedBy: req.user?.uid || 'web',
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      const after = await ref.get();
      return res.json({ ok: true, item: { id: after.id, ...after.data() } });
    } catch (e: any) {
      return sendError(res, e);
    }
  });

  app.post('/api/ap/review-queue/:id/approve', requireReviewStaff, async (req: any, res: any) => {
    try {
      const result = await approveQueueItem(db, req.params.id, req.user?.uid || 'web', req.body?.edits);
      return res.json({ ok: true, ...result });
    } catch (e: any) {
      return sendError(res, e);
    }
  });

  app.post('/api/ap/review-queue/:id/reject', requireReviewStaff, async (req: any, res: any) => {
    try {
      const result = await rejectQueueItem(db, req.params.id, req.user?.uid || 'web', req.body?.reason);
      return res.json({ ok: true, ...result });
    } catch (e: any) {
      return sendError(res, e);
    }
  });
}
