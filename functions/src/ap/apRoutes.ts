// AP (Accounts Payable) Routes
// =============================
//
// Express routes for the AP email invoice scanning system.
//
// One registration function:
//
//   registerApRoutes(app, db)
//     — POST /api/ap/scan                admin-only manual scan trigger
//     — GET  /api/ap/invoices            paginated invoice list with filters
//     — PATCH /api/ap/invoices/:id       update job / trade / status
//     — GET  /api/ap/summary             aggregate totals by job and trade
//     Registered AFTER the /api auth middleware gate.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { scanInvoices } from './invoiceEmailScanner';
import { extractInvoiceFromStoragePath } from './pdfExtractor';
import { isGcOrAdmin } from '../middleware/projectScope';
import {
  assignExpenseToDrawPeriod,
  removeExpenseFromOpenDrawPeriod,
} from '../expenses/drawRoutes';
import {
  attributeByJobName,
  resolveApProjectId,
  type ProjectRef,
} from './projectAttribution';
import { recomputePoCommitment, VOID_PO_STATUSES } from '../budget/poBudget';
import { financialOrgScope, financialRowInOrg, resolveOrgIdForWrite, requestedOrgIdFromReq, TenantAuthError } from '../lib/tenantAuth';

/** All projects as {id, name} refs for AP attribution resolution. */
async function fetchProjectRefs(
  db: FirebaseFirestore.Firestore,
): Promise<ProjectRef[]> {
  const snap = await db.collection('projects').get();
  return snap.docs.map((d) => {
    const data = d.data() as any;
    return { id: d.id, name: String(data?.name || data?.projectName || '') };
  });
}

// ── Types ────────────────────────────────────────────────────────────────────

interface InvoiceFilter {
  status?: string;
  jobName?: string;
  trade?: string;
  confidence?: string;
  page?: number;
  limit?: number;
}

// ── Authenticated routes ─────────────────────────────────────────────────────

export function registerApRoutes(
  app: Express,
  db: FirebaseFirestore.Firestore,
): void {
  // ── POST /api/ap/ocr-backfill — re-extract amounts from existing PDF attachments ──
  // Uses deterministic PDF text-layer extraction (pdf-parse). No AI calls.
  // Falls back to null when PDF has no text layer (image-only scans).
  app.post('/api/ap/ocr-backfill', requireApAdmin, async (req: any, res: any) => {
    try {
      const snap = await db.collection('ap_invoices').get();
      const ocrScope = await financialOrgScope(db as any, req.user?.uid || '', requestedOrgIdFromReq(req));
      const candidates = snap.docs.filter((d) => financialRowInOrg({ id: d.id, ...d.data() }, ocrScope.orgId, ocrScope.projectOrgById)).filter((d) => {
        const inv = d.data();
        const amt = Number(inv.amount);
        return (amt === 0 || !inv.amount) && (inv.attachmentPaths || []).length > 0;
      });

      let updated = 0;
      let failed  = 0;
      const errors: string[] = [];

      for (const doc of candidates) {
        const inv = doc.data();
        const paths: string[] = inv.attachmentPaths || [];
        const pdfPath = paths.find((p: string) => /\.(pdf|jpg|jpeg|png)$/i.test(p));
        if (!pdfPath) { failed += 1; continue; }

        try {
          const extracted = await extractInvoiceFromStoragePath(pdfPath, admin.storage());
          if (!extracted || !extracted.amount) { failed += 1; continue; }

          const patch: Record<string, any> = { updatedAt: FieldValue.serverTimestamp() };
          patch.amount = extracted.amount;
          if (extracted.invoiceDate && !inv.invoiceDate) patch.invoiceDate = extracted.invoiceDate;
          if (extracted.dueDate     && !inv.dueDate)     patch.dueDate     = extracted.dueDate;
          if (extracted.vendor      && extracted.vendor !== inv.vendor) patch.vendor = extracted.vendor;

          await doc.ref.update(patch);
          updated += 1;
        } catch (err: any) {
          errors.push(`${doc.id}: ${err?.message}`);
          failed += 1;
        }
      }

      return res.json({ ok: true, candidates: candidates.length, updated, failed, errors });
    } catch (e: any) {
      if (e instanceof TenantAuthError) return res.status(403).json({ error: e.message });
      return res.status(500).json({ error: e.message });
    }
  });

  // ── POST /api/ap/backfill — historical scan (configurable lookback) ──────────
  // Body: { lookbackDays: number }  e.g. 90 for 3 months, 365 for a year
  app.post('/api/ap/backfill', requireApAdmin, async (req: any, res: any) => {
    const lookbackDays = Math.min(Number(req.body?.lookbackDays) || 90, 730);
    // Return immediately — scan runs async inside the function timeout window
    res.json({ ok: true, message: `Backfill started for ${lookbackDays} days. Invoices will appear in ap_invoices as they are processed.`, lookbackDays });
    scanInvoices(db, { lookbackDays }).catch((e: any) =>
      console.error('[apRoutes] backfill error:', e?.message),
    );
  });

  // ── POST /api/ap/scan — manual trigger ────────────────────────────────────
  // Admin only. Triggers the same Gmail scan logic the scheduled function uses.
  app.post('/api/ap/scan', requireApAdmin, async (_req: any, res: any) => {
    try {
      const result = await scanInvoices(db);
      return res.json({ ok: true, ...result });
    } catch (e: any) {
      console.error('[apRoutes] scan error:', e?.message);
      return res.status(500).json({ error: e?.message || 'Scan failed' });
    }
  });

  // ── GET /api/ap/invoices — paginated list with filters ────────────────────
  app.get('/api/ap/invoices', requireApStaff, async (req: any, res: any) => {
    try {
      const { status, jobName, projectId, trade, confidence, page = '1', limit: limitStr = '50' } =
        req.query as Record<string, string>;
      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const pageSize = Math.min(200, Math.max(1, parseInt(limitStr, 10) || 50));

      let q: FirebaseFirestore.Query = db
        .collection('ap_invoices')
        .orderBy('createdAt', 'desc');

      if (status) q = q.where('status', '==', status);
      if (jobName) q = q.where('jobName', '==', jobName);
      if (projectId) q = q.where('projectId', '==', projectId);
      if (trade) q = q.where('trade', '==', trade);
      if (confidence) q = q.where('confidence', '==', confidence);

      // Firestore doesn't support true pagination with offset on filtered queries easily;
      // we pull with a reasonable limit and return the page slice.
      const snap = await q.limit(pageSize * pageNum + 1).get();
      const scope = await financialOrgScope(db as any, req.user.uid, requestedOrgIdFromReq(req));
      const allDocs = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .filter((r: any) => financialRowInOrg(r, scope.orgId, scope.projectOrgById));
      const total = snap.size < pageSize * pageNum + 1 ? allDocs.length : null; // null = "more exist"
      const start = (pageNum - 1) * pageSize;
      const paged = allDocs.slice(start, start + pageSize);

      return res.json({
        invoices: paged,
        page: pageNum,
        pageSize,
        hasMore: allDocs.length > start + pageSize,
        total: snap.size,
      });
    } catch (e: any) {
      console.error('[apRoutes] list invoices error:', e?.message);
      if (e instanceof TenantAuthError) return res.status(403).json({ error: e.message });
      return res.status(500).json({ error: 'Failed to fetch invoices' });
    }
  });

  // ── PATCH /api/ap/invoices/:id — update job / trade / status ─────────────
  app.patch('/api/ap/invoices/:id', requireApStaff, async (req: any, res: any) => {
    const { id } = req.params;
    const { jobName, projectId: projectIdInput, trade, status, notes, paymentStatus, paidDate, paidAmount,
      lienWaiverReceived, lienWaiverRef, lienWaiverOverrideReason, poId: poIdInput, paymentLog } = req.body || {};
    // PO match: a project-subcollection PO id, or null to unmatch.
    // Matching decrements the PO's remaining commitment
    // (budget/poBudget.ts); the invoice must be assigned to the PO's
    // job first — money is never matched across jobs or guessed.
    if (poIdInput !== undefined && poIdInput !== null
      && (typeof poIdInput !== 'string' || !poIdInput.trim())) {
      return res.status(400).json({ error: 'poId must be a non-empty string or null (null unmatches)' });
    }
    if (projectIdInput !== undefined && projectIdInput !== null
      && (typeof projectIdInput !== 'string' || !projectIdInput.trim())) {
      return res.status(400).json({ error: 'projectId must be a non-empty string or null (null unassigns)' });
    }

    // Inline Action Center payment log: a historical fact (who actually
    // paid, when, how much), not a new payment authorization. It never
    // sets lienWaiverReceived — a missing waiver stays missing and keeps
    // surfacing until the real waiver arrives.
    let log: { date: string; payer: 'skyeline' | 'homeowner' | 'other'; amount: number; notes: string; waiverMissingAcknowledged: boolean } | null = null;
    if (paymentLog !== undefined) {
      if (paymentStatus !== undefined || paidDate !== undefined || paidAmount !== undefined || lienWaiverReceived !== undefined) {
        return res.status(400).json({ error: 'Send paymentLog on its own — not with paymentStatus/paidDate/paidAmount/lienWaiverReceived' });
      }
      const date = String(paymentLog?.date || '').trim();
      const payer = String(paymentLog?.payer || '').trim().toLowerCase();
      const amount = Number(paymentLog?.amount);
      const notes = String(paymentLog?.notes || '').trim().slice(0, 1000);
      const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
      const realDate = dm && (() => { const d = new Date(Date.UTC(+dm[1], +dm[2] - 1, +dm[3])); return d.getUTCFullYear() === +dm[1] && d.getUTCMonth() === +dm[2] - 1 && d.getUTCDate() === +dm[3]; })();
      if (!realDate) return res.status(400).json({ error: 'paymentLog.date must be a real YYYY-MM-DD date' });
      if (!['skyeline', 'homeowner', 'other'].includes(payer)) {
        return res.status(400).json({ error: 'paymentLog.payer must be skyeline, homeowner, or other' });
      }
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ error: 'paymentLog.amount must be greater than 0' });
      }
      log = { date, payer: payer as any, amount: Math.round(amount * 100) / 100, notes, waiverMissingAcknowledged: paymentLog?.waiverMissingAcknowledged === true };
    }

    const patch: Record<string, any> = { updatedAt: FieldValue.serverTimestamp() };

    if (jobName !== undefined) patch.jobName = jobName || null;
    if (trade !== undefined) patch.trade = trade;
    if (status !== undefined) {
      const validStatuses = ['auto_approved', 'pending_review', 'approved', 'rejected'];
      if (!validStatuses.includes(status)) {
        return res.status(400).json({ error: `Invalid status: ${status}` });
      }
      patch.status = status;
      if (status === 'approved' || status === 'rejected') {
        patch.reviewedBy = req.user?.uid || 'web';
        patch.reviewedAt = Timestamp.now();
      }
    }
    if (notes !== undefined) patch.aiNotes = notes;
    // Lien waiver on file (Tyler rule Dec 9, 2026: waiver for EVERY invoice).
    if (lienWaiverReceived !== undefined) {
      patch.lienWaiverReceived = lienWaiverReceived === true;
      if (patch.lienWaiverReceived) {
        patch.lienWaiverReceivedAt = FieldValue.serverTimestamp();
        patch.lienWaiverReceivedBy = req.user?.uid || null;
      }
    }
    if (lienWaiverRef !== undefined) {
      patch.lienWaiverRef = String(lienWaiverRef || '').slice(0, 500) || null;
    }
    // Payment status (tracked separately from review status)
    if (paymentStatus !== undefined) {
      const validPayment = ['paid', 'unpaid', 'partial'];
      if (!validPayment.includes(paymentStatus)) {
        return res.status(400).json({ error: `Invalid paymentStatus: ${paymentStatus}` });
      }
      patch.paymentStatus = paymentStatus;
      // Only overwrite when the caller actually sent the field — the AP
      // UI marks paid with a date but no amount, and wiping a recorded
      // paidAmount to null loses what was really paid. Un-marking paid
      // clears both (stale paid fields on an unpaid invoice lie);
      // partial keeps them (a partial payment's date/amount are real).
      if (paidDate !== undefined) patch.paidDate = paidDate || null;
      else if (paymentStatus === 'unpaid') patch.paidDate = null;
      if (paidAmount !== undefined) patch.paidAmount = paidAmount ?? null;
      else if (paymentStatus === 'unpaid') patch.paidAmount = null;
    }

    if (Object.keys(patch).length <= 1 && projectIdInput === undefined && poIdInput === undefined && !log) {
      return res.status(400).json({ error: 'Nothing to update' });
    }

    try {
      const ref = db.collection('ap_invoices').doc(id);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: 'Invoice not found' });

      // ── Project attribution (projectId stamp) ─────────────────────────
      // Explicit projectId wins (validated against a real project doc);
      // a jobName stamps only on an unambiguous name match; ambiguous
      // stays unassigned (projectId null), never guessed. An update that
      // touches neither still heals a legacy invoice: an existing stamp
      // syncs jobName to the project's current name (rename-proof), and
      // an unstamped invoice with an unambiguous jobName gets stamped.
      const inv0 = snap.data() as any;
      if (paymentStatus === 'unpaid') {
        // Undo clears payer/share so a later mark-paid bills correctly;
        // log history is preserved as voided, never counted again.
        patch.paymentPayer = null;
        patch.skyelinePaidAmount = null;
        patch.paymentNotes = null;
        patch.lastPayment = null;
        const priorLogs = Array.isArray(inv0.paymentLogs) ? inv0.paymentLogs : [];
        if (priorLogs.length) patch.voidedPaymentLogs = FieldValue.arrayUnion(...priorLogs);
        patch.paymentLogs = [];
      }
      let effectivePaymentStatus: string | undefined = paymentStatus;
      let skyelinePaidTotal: number | null = null;
      if (log) {
        const scope = await financialOrgScope(db as any, req.user?.uid || '', requestedOrgIdFromReq(req));
        if (!financialRowInOrg({ id, ...inv0 }, scope.orgId, scope.projectOrgById)) {
          return res.status(403).json({ error: 'Invoice is outside your organization' });
        }
        const invoiceAmount = Number(inv0.amount);
        if (!Number.isFinite(invoiceAmount) || invoiceAmount <= 0) {
          return res.status(422).json({ error: 'Invoice amount is unknown — set it before logging a payment' });
        }
        const priorPaid = inv0.paymentStatus === 'paid' && inv0.paidAmount == null
          ? invoiceAmount : Math.max(0, Number(inv0.paidAmount) || 0);
        const outstanding = Math.round((invoiceAmount - priorPaid) * 100) / 100;
        if (outstanding <= 0) return res.status(409).json({ error: 'Invoice is already paid in full' });
        if (log.amount > outstanding + 0.005) {
          return res.status(422).json({ error: `Payment exceeds the ${outstanding.toFixed(2)} still outstanding` });
        }
        if (inv0.lienWaiverReceived !== true) {
          if (!log.waiverMissingAcknowledged) {
            return res.status(422).json({
              error: 'Lien waiver is still missing — acknowledge that logging this payment does not record a waiver.',
              code: 'LIEN_WAIVER_MISSING_ACK_REQUIRED',
            });
          }
          // Same control as the mark-paid override: GC/admin only, with a
          // recorded reason (the notes), never a bare checkbox by a PM.
          if (!isGcOrAdmin(req.userProfile?.role || req.user?.role) || !log.notes) {
            return res.status(422).json({
              error: 'Lien waiver required before payment — record the waiver first, or GC/admin log it with notes explaining why.',
              code: 'LIEN_WAIVER_REQUIRED',
            });
          }
        }
        const priorLogs = Array.isArray(inv0.paymentLogs) ? inv0.paymentLogs : [];
        skyelinePaidTotal = Math.round((priorLogs
          .filter((e: any) => e?.payer === 'skyeline')
          .reduce((sum: number, e: any) => sum + (Number(e?.amount) || 0), 0)
          + (log.payer === 'skyeline' ? log.amount : 0)) * 100) / 100;
        patch.skyelinePaidAmount = skyelinePaidTotal;
        const cumulative = Math.round((priorPaid + log.amount) * 100) / 100;
        effectivePaymentStatus = cumulative >= invoiceAmount - 0.005 ? 'paid' : 'partial';
        const entry = {
          date: log.date, payer: log.payer, amount: log.amount, notes: log.notes || null,
          recordedBy: req.user?.uid || null, recordedAt: Timestamp.now(),
          source: 'action_center',
        };
        patch.paymentStatus = effectivePaymentStatus;
        patch.paidAmount = cumulative;
        patch.paidDate = inv0.paidDate && String(inv0.paidDate) > log.date ? inv0.paidDate : log.date;
        patch.paymentPayer = log.payer;
        patch.paymentNotes = log.notes || null;
        patch.lastPayment = entry;
        patch.paymentLogs = FieldValue.arrayUnion(entry);
        if (inv0.lienWaiverReceived !== true) {
          patch.lienWaiverMissingAcknowledgedBy = req.user?.uid || null;
          patch.lienWaiverMissingAcknowledgedAt = FieldValue.serverTimestamp();
        }
      }
      let effectiveProjectId: string | null =
        typeof inv0.projectId === 'string' && inv0.projectId.trim()
          ? inv0.projectId.trim() : null;
      let effectiveProjectExists = false;
      let attributionJobName: string | null =
        jobName !== undefined ? (jobName || null) : (inv0.jobName || null);

      if (projectIdInput !== undefined
        && typeof projectIdInput === 'string' && projectIdInput.trim()) {
        const pid = projectIdInput.trim();
        const projSnap = await db.collection('projects').doc(pid).get();
        if (!projSnap.exists) {
          return res.status(400).json({ error: `Unknown projectId: ${pid}` });
        }
        const projData = projSnap.data() as any;
        const projName = String(projData?.name || projData?.projectName || pid);
        if (jobName !== undefined && jobName
          && String(jobName).trim().toLowerCase() !== projName.trim().toLowerCase()) {
          return res.status(400).json({
            error: `jobName "${jobName}" does not match project "${projName}" — send one or the other`,
          });
        }
        patch.projectId = pid;
        patch.projectIdSource = 'explicit';
        patch.jobName = projName;
        effectiveProjectId = pid;
        effectiveProjectExists = true;
        attributionJobName = projName;
      } else if (jobName !== undefined
        || (projectIdInput !== undefined && !jobName)) {
        // jobName assignment (or explicit unassign with no jobName):
        // resolve the name; null/ambiguous/unmatched → unassigned.
        if (projectIdInput !== undefined && jobName === undefined) {
          patch.projectId = null;
          patch.projectIdSource = null;
          patch.jobName = null;
          effectiveProjectId = null;
          attributionJobName = null;
        } else {
          const attr = attributeByJobName(jobName, await fetchProjectRefs(db));
          patch.jobName = attr.jobName;
          patch.projectId = attr.projectId;
          patch.projectIdSource = attr.source;
          effectiveProjectId = attr.projectId;
          effectiveProjectExists = !!attr.projectId;
          attributionJobName = attr.jobName;
        }
      } else if (effectiveProjectId) {
        const projSnap = await db.collection('projects').doc(effectiveProjectId).get();
        if (projSnap.exists) {
          const projData = projSnap.data() as any;
          const projName = String(
            projData?.name || projData?.projectName || attributionJobName || effectiveProjectId,
          );
          effectiveProjectExists = true;
          attributionJobName = projName;
          if (inv0.jobName !== projName) patch.jobName = projName;
        }
        // Dangling stamp: keep it visible as-is; paid flow below will
        // not create an expense under a deleted project.
      } else if (attributionJobName) {
        const attr = attributeByJobName(attributionJobName, await fetchProjectRefs(db));
        if (attr.projectId) {
          patch.projectId = attr.projectId;
          patch.projectIdSource = attr.source;
          patch.jobName = attr.jobName;
          effectiveProjectId = attr.projectId;
          effectiveProjectExists = true;
          attributionJobName = attr.jobName;
        }
        // Ambiguous/unmatched legacy name: leave unstamped — the
        // ledger/cashWIP unassigned bucket already shows it.
      }

      // ── Paid-invoice reassignment guard ───────────────────────────────
      // A paid invoice's auto-expense (and possibly its draw billing)
      // lives under its current project. Moving/unassigning it here
      // would split the books: ledger follows the expense, cash/WIP and
      // summary follow the stamp. Require un-marking paid first (which
      // unbills an open draw), then reassign, then re-mark paid.
      // Assigning a paid invoice that was unassigned/ambiguous is the
      // opposite case: no expense exists yet, so bill it now.
      let billNow = false;
      const attributionTouched = projectIdInput !== undefined || jobName !== undefined;
      if (inv0.paymentStatus === 'paid' && attributionTouched) {
        const priorStamp = typeof inv0.projectId === 'string' && inv0.projectId.trim()
          ? inv0.projectId.trim() : null;
        if (priorStamp && effectiveProjectId !== priorStamp) {
          return res.status(409).json({
            error: 'Invoice is paid and billed under its current job — un-mark paid first, then reassign.',
            code: 'PAID_INVOICE_REASSIGN',
          });
        }
        if (!priorStamp && inv0.jobName) {
          const prior = attributeByJobName(inv0.jobName, await fetchProjectRefs(db));
          if (prior.projectId && effectiveProjectId !== prior.projectId) {
            return res.status(409).json({
              error: 'Invoice is paid and billed under its current job — un-mark paid first, then reassign.',
              code: 'PAID_INVOICE_REASSIGN',
            });
          }
        }
        if (effectiveProjectId && effectiveProjectId !== priorStamp) billNow = true;
      }

      // ── Lien-waiver pay gate ──────────────────────────────────────────
      // No invoice transitions to paid (or partial) without a lien waiver
      // on file. GC/admin may override with a recorded reason; the
      // override is stamped on the invoice, never silent.
      if (!log && (paymentStatus === 'paid' || paymentStatus === 'partial')) {
        const waiverOnFile = patch.lienWaiverReceived === true
          || (patch.lienWaiverReceived === undefined && inv0.lienWaiverReceived === true);
        if (!waiverOnFile) {
          const reason = String(lienWaiverOverrideReason || '').trim();
          if (!reason || !isGcOrAdmin(req.userProfile?.role || req.user?.role)) {
            return res.status(422).json({
              error: 'Lien waiver required before payment — record the waiver first, or GC/admin override with a reason.',
              code: 'LIEN_WAIVER_REQUIRED',
            });
          }
          patch.lienWaiverOverrideReason = reason.slice(0, 500);
          patch.lienWaiverOverrideBy = req.user?.uid || null;
          patch.lienWaiverOverrideAt = FieldValue.serverTimestamp();
        }
      }
      // ── PO match ──────────────────────────────────────────────────────
      const priorMatchedPoId = typeof inv0.matchedPoId === 'string' && inv0.matchedPoId
        ? inv0.matchedPoId : null;
      const priorMatchedProjectId = typeof inv0.matchedProjectId === 'string' && inv0.matchedProjectId
        ? inv0.matchedProjectId : null;
      if (poIdInput !== undefined) {
        if (poIdInput === null) {
          patch.matchedPoId = null;
          patch.matchedProjectId = null;
        } else {
          const poId = poIdInput.trim();
          if (!effectiveProjectId || !effectiveProjectExists) {
            return res.status(400).json({
              error: 'Assign this invoice to a job before matching it to a purchase order.',
              code: 'PO_MATCH_NO_JOB',
            });
          }
          const poSnap = await db.collection('projects').doc(effectiveProjectId)
            .collection('purchaseOrders').doc(poId).get();
          if (!poSnap.exists) {
            return res.status(400).json({
              error: 'Purchase order not found on this job — only bid-award POs on the assigned job can be matched.',
              code: 'PO_MATCH_NOT_FOUND',
            });
          }
          if (String((poSnap.data() as any)?.status || '').toLowerCase() === 'draft') {
            return res.status(409).json({
              error: 'This purchase order has not been issued yet — send it before matching invoices to it.',
              code: 'PO_MATCH_DRAFT',
            });
          }
          if (VOID_PO_STATUSES.has(String((poSnap.data() as any)?.status || '').toLowerCase())) {
            return res.status(409).json({
              error: 'This purchase order has been voided — it cannot take invoices.',
              code: 'PO_MATCH_VOID',
            });
          }
          patch.matchedPoId = poId;
          patch.matchedProjectId = effectiveProjectId;
        }
      } else if (priorMatchedPoId && attributionTouched
        && effectiveProjectId !== priorMatchedProjectId) {
        // Moving a matched invoice to another job would leave the old
        // PO decremented by another job's invoice. Unmatch first.
        return res.status(409).json({
          error: 'Invoice is matched to a purchase order on its current job — unmatch it first, then reassign.',
          code: 'PO_MATCHED_REASSIGN',
        });
      }

      await ref.update(patch);

      // ── PO commitment decrement ───────────────────────────────────────
      // Recompute every PO this invoice touches (old + new match) from
      // all invoices matched to it. Runs on ANY patch to a matched
      // invoice (pay, un-pay, reject, unmatch) so the decrement always
      // reverses cleanly. Non-fatal like the auto-expense below, but
      // surfaced as a warning — a stale commitment must never be silent.
      let poMatch: Record<string, any> | null = null;
      let poWarning: string | null = null;
      {
        const targets = new Map<string, string>();
        if (priorMatchedPoId && priorMatchedProjectId) {
          targets.set(priorMatchedPoId, priorMatchedProjectId);
        }
        const nextMatchedPoId = patch.matchedPoId !== undefined
          ? patch.matchedPoId : priorMatchedPoId;
        if (nextMatchedPoId && effectiveProjectId) {
          targets.set(nextMatchedPoId, effectiveProjectId);
        }
        for (const [targetPoId, targetProjectId] of targets) {
          try {
            const commitment = await recomputePoCommitment(db, targetProjectId, targetPoId);
            if (commitment && targetPoId === nextMatchedPoId) {
              poMatch = { poId: targetPoId, projectId: targetProjectId, ...commitment };
              if (commitment.overInvoicedCents > 0) {
                poWarning = 'Matched invoices exceed this purchase order amount — '
                  + 'the overage is flagged on the PO (change order or wrong PO?).';
              }
            }
          } catch (poErr: any) {
            console.error('[apRoutes] PO commitment recompute failed:', poErr?.message);
            poWarning = 'Invoice updated, but the purchase order commitment could not be '
              + 'recomputed — re-save the match to retry.';
          }
        }
      }

      // ── Auto-create expense record when marked paid ───────────────────────────
      // Writes to projects/{projectId}/expenses/ap-{id} so it shows up in job
      // financials AND assigns it to its draw period — before Dec 17, 2026
      // AP-paid invoices created an expense that no draw ever billed.
      const storedPayer = patch.paymentPayer ?? inv0.paymentPayer ?? null;
      const storedSkyelineTotal = skyelinePaidTotal
        ?? (typeof inv0.skyelinePaidAmount === 'number' ? inv0.skyelinePaidAmount : null);
      // Homeowner/other-paid (stored or just logged) never creates a
      // Skyeline expense/draw — not via log, job assignment, or re-mark.
      // Split payments bill only Skyeline's logged share.
      const billableSkyeline = storedSkyelineTotal != null
        ? storedSkyelineTotal
        : (storedPayer && storedPayer !== 'skyeline' ? 0 : null);
      let expenseWarning: string | null = effectivePaymentStatus === 'paid' && billableSkyeline === 0
        ? `Paid by ${storedPayer === 'homeowner' ? 'the homeowner' : 'someone other than Skyeline'} — logged on the invoice; no Skyeline expense or draw billing was created.`
        : null;
      if ((effectivePaymentStatus === 'paid' || billNow) && billableSkyeline !== 0) {
        const inv = snap.data() as any;
        // Stamped/explicit project wins; a name alone only resolves when
        // unambiguous (attribution above). The old limit(1) name query
        // billed whichever duplicate-name project Firestore returned
        // first — ambiguous now creates no expense until assigned.
        const projectId = effectiveProjectExists ? effectiveProjectId : null;
        if (!projectId) {
          expenseWarning = effectiveProjectId
            ? 'Paid, but its stamped job no longer exists — no expense/draw created. Reassign it to a job.'
            : 'Paid, but not assigned to a job (or the job name is ambiguous) — no expense/draw created. Assign it to a job.';
          console.warn(`[apRoutes] invoice ${id}: ${expenseWarning}`);
        }
        if (projectId) {
          try {
            const effectiveJobName = attributionJobName || projectId;
            {
              const effectiveAmount = Number(billableSkyeline != null && billableSkyeline > 0 ? billableSkyeline : (paidAmount || inv.amount || 0));
              const effectiveTrade  = (trade !== undefined ? trade : inv.trade) as string || 'Other';
              // Map AP trade to expense category
              const tradeToCategory: Record<string, string> = {
                Framing: 'labor', Concrete: 'labor', Electrical: 'subcontractor',
                Plumbing: 'subcontractor', HVAC: 'subcontractor', Roofing: 'subcontractor',
                Drywall: 'labor', Flooring: 'subcontractor', Painting: 'subcontractor',
                Landscaping: 'subcontractor', Cabinets: 'subcontractor', Countertops: 'materials',
                Windows: 'materials', Doors: 'materials', Insulation: 'materials',
                Excavation: 'subcontractor', Foundation: 'labor', Masonry: 'labor',
                Tile: 'subcontractor', Hardware: 'materials', Materials: 'materials',
                Subcontractor: 'subcontractor', 'Professional Services': 'fees',
              };
              const category = tradeToCategory[effectiveTrade] || 'other';

              const expensesCol = db
                .collection('projects').doc(projectId)
                .collection('expenses');
              const effectiveDate =
                log?.date || paidDate || inv.paidDate || inv.invoiceDate ||
                new Date().toISOString().slice(0, 10);

              // Idempotency: deterministic expense id `ap-{invoiceId}` so a
              // double-click / retry can never create two expenses. Legacy
              // expenses (random id, apInvoiceId stamp) are found by query
              // and reused — re-marking paid then self-heals their missing
              // draw assignment instead of duplicating them.
              let expenseId = `ap-${id}`;
              let expenseAmount = effectiveAmount;
              let expenseDate = effectiveDate;
              let existingDrawPeriodId: string | null = null;
              const deterministic = await expensesCol.doc(expenseId).get();
              if (deterministic.exists) {
                const existing = deterministic.data() as any;
                expenseAmount = Number(existing.amount) || effectiveAmount;
                expenseDate = existing.date || effectiveDate;
                existingDrawPeriodId = existing.drawPeriodId || null;
              } else {
                const legacy = await expensesCol
                  .where('apInvoiceId', '==', id)
                  .limit(1)
                  .get();
                if (!legacy.empty) {
                  const existing = legacy.docs[0].data() as any;
                  expenseId = legacy.docs[0].id;
                  expenseAmount = Number(existing.amount) || effectiveAmount;
                  expenseDate = existing.date || effectiveDate;
                  existingDrawPeriodId = existing.drawPeriodId || null;
                } else {
                  try {
                    const autoExpenseOrgId = await resolveOrgIdForWrite(db as any, { projectId, uid: req.user?.uid, requestedOrgId: requestedOrgIdFromReq(req) });
                    await expensesCol.doc(expenseId).create({
                      ...(autoExpenseOrgId ? { orgId: autoExpenseOrgId } : {}),
                      apInvoiceId: id,               // link back to AP record
                      projectId,
                      projectName: effectiveJobName,
                      vendor: inv.vendor || 'Unknown',
                      amount: effectiveAmount,
                      date: effectiveDate,
                      category,
                      tradeCategory: effectiveTrade,
                      description: `Invoice from ${inv.vendor || inv.fromName || 'vendor'} — ${effectiveTrade}`,
                      receiptStoragePath: (inv.attachmentPaths || [])[0] || null,
                      receiptImageUrl: null,
                      status: 'reconciled',           // already paid
                      qboTransactionId: null,
                      qboMatchedAt: null,
                      qboSynced: false,
                      qboSyncError: null,
                      capturedBy: req.user?.uid || 'ap_auto',
                      capturedAt: Timestamp.now(),
                      notes: `Auto-created from AP invoice ${id}${log ? `; payment logged from Action Center (${log.payer})${log.notes ? `: ${log.notes}` : ''}` : ''}`,
                      lineItems: [],
                      source: 'ap_invoice',
                    });
                  } catch (createErr: any) {
                    // Lost a create race — the other writer's doc is the
                    // expense; fall through to draw assignment with it.
                    if (!(createErr?.code === 6 ||
                      /already exists/i.test(String(createErr?.message || '')))) {
                      throw createErr;
                    }
                    const raced = await expensesCol.doc(expenseId).get();
                    const existing = (raced.data() || {}) as any;
                    expenseAmount = Number(existing.amount) || effectiveAmount;
                    expenseDate = existing.date || effectiveDate;
                  }
                }
              }

              // Already billed in a period that still lists it → keep that
              // assignment (guards double-count if a closed period the
              // expense rolled out of is ever reopened by hand).
              if (existingDrawPeriodId) {
                const periodSnap = await db
                  .collection('projects').doc(projectId)
                  .collection('drawPeriods').doc(existingDrawPeriodId)
                  .get();
                const ids = (periodSnap.data() as any)?.expenseIds;
                if (Array.isArray(ids) && ids.includes(expenseId)) {
                  return res.json({ ok: true, id, patch, ...(poMatch ? { poMatch } : {}), ...(poWarning ? { poWarning } : {}) });
                }
              }

              // Bill it: assign to the draw period for its date. Closed
              // (already-sent) periods are never mutated — the expense
              // rolls into the next open period instead.
              const assignment = await assignExpenseToDrawPeriod(
                db,
                projectId,
                expenseId,
                expenseDate,
                expenseAmount,
                effectiveJobName,
              );
              await expensesCol.doc(expenseId).update({
                drawPeriodId: assignment.periodId,
                drawAssignmentDeferredFrom: assignment.deferredFromPeriodId,
              });
            }
          } catch (expErr: any) {
            // Non-fatal — AP record is already updated, just log
            console.error('[apRoutes] auto-expense creation failed:', expErr?.message);
          }
        }
      }

      // ── Un-marking paid unbills from an OPEN draw ─────────────────────────
      // A paid-by-mistake invoice must not stay in a draw that hasn't been
      // sent yet. A submitted/paid draw is never mutated — the expense
      // keeps its stamp and a human corrects the sent draw.
      if (paymentStatus === 'unpaid') {
        const projectId = effectiveProjectExists ? effectiveProjectId : null;
        if (projectId) {
          try {
            {
              const expensesCol = db
                .collection('projects').doc(projectId)
                .collection('expenses');
              let expenseSnap = await expensesCol.doc(`ap-${id}`).get();
              if (!expenseSnap.exists) {
                const legacy = await expensesCol
                  .where('apInvoiceId', '==', id)
                  .limit(1)
                  .get();
                expenseSnap = legacy.empty ? expenseSnap : legacy.docs[0];
              }
              const expense = expenseSnap.exists
                ? (expenseSnap.data() as any)
                : null;
              if (expense?.drawPeriodId) {
                const result = await removeExpenseFromOpenDrawPeriod(
                  db,
                  projectId,
                  expense.drawPeriodId,
                  expenseSnap.id,
                  Number(expense.amount) || 0,
                );
                if (result === 'removed' || result === 'not-present') {
                  await expensesCol.doc(expenseSnap.id).update({
                    drawPeriodId: null,
                    drawAssignmentDeferredFrom: null,
                  });
                } else {
                  console.warn(
                    `[apRoutes] invoice ${id} un-marked paid but expense ` +
                    `${expenseSnap.id} is in closed draw ${expense.drawPeriodId} — ` +
                    'sent draw needs manual correction',
                  );
                }
              }
            }
          } catch (expErr: any) {
            console.error('[apRoutes] unbill on un-pay failed:', expErr?.message);
          }
        }
      }

      return res.json({ ok: true, id, patch, ...(expenseWarning ? { warning: expenseWarning } : {}), ...(poMatch ? { poMatch } : {}), ...(poWarning ? { poWarning } : {}) });
    } catch (e: any) {
      console.error('[apRoutes] patch invoice error:', e?.message);
      return res.status(500).json({ error: 'Failed to update invoice' });
    }
  });

  // ── GET /api/ap/summary — aggregate totals by job and trade ──────────────
  app.get('/api/ap/summary', requireApStaff, async (req: any, res: any) => {
    try {
      const [snap, projectRefs] = await Promise.all([
        db
          .collection('ap_invoices')
          .where('status', 'in', ['auto_approved', 'approved', 'pending_review'])
          .get(),
        fetchProjectRefs(db),
      ]);
      const projectNameById = new Map(projectRefs.map((p) => [p.id, p.name]));

      // Keyed by resolved projectId when stamped/unambiguous so two
      // same-name projects never merge; unassigned keeps its raw name.
      const byJob: Record<string, { job: string; projectId: string | null; total: number; unpaidTotal: number; paidTotal: number; count: number; unpaidCount: number; paidCount: number; byTrade: Record<string, number> }> = {};
      const byTrade: Record<string, { total: number; count: number }> = {};
      let grandTotal = 0;
      let outstandingTotal = 0;  // unpaid + partial
      let paidThisMonth = 0;
      let thisMonthTotal = 0;
      let pendingCount = 0;
      let unpaidCount = 0;
      let paidCount = 0;
      const now = new Date();
      const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

      const scope = await financialOrgScope(db as any, req.user.uid, requestedOrgIdFromReq(req));
      for (const d of snap.docs) {
        const inv = d.data() as any;
        if (!financialRowInOrg(inv, scope.orgId, scope.projectOrgById)) continue;
        const amt = Number(inv.amount) || 0;
        const resolvedId = resolveApProjectId(inv, projectRefs);
        const stamped = typeof inv.projectId === 'string' && inv.projectId.trim();
        const job = resolvedId
          ? (projectNameById.get(resolvedId) || resolvedId)
          : stamped
            ? 'Unassigned' // dangling stamp: never fall back to stale name
            : (inv.jobName || 'Unassigned');
        const jobKey = resolvedId ? `id:${resolvedId}` : `name:${job}`;
        const trade = inv.trade || 'Other';
        const paymentStatus = inv.paymentStatus || 'unpaid';

        grandTotal += amt;
        if (inv.invoiceDate?.startsWith(currentMonth)) thisMonthTotal += amt;
        if (inv.status === 'pending_review') pendingCount += 1;

        // Payment tracking
        if (paymentStatus === 'paid') {
          paidCount += 1;
          if (inv.paidDate?.startsWith(currentMonth)) paidThisMonth += amt;
        } else {
          unpaidCount += 1;
          outstandingTotal += amt;
        }

        // By job
        if (!byJob[jobKey]) byJob[jobKey] = { job, projectId: resolvedId, total: 0, unpaidTotal: 0, paidTotal: 0, count: 0, unpaidCount: 0, paidCount: 0, byTrade: {} };
        byJob[jobKey].total += amt;
        byJob[jobKey].count += 1;
        byJob[jobKey].byTrade[trade] = (byJob[jobKey].byTrade[trade] || 0) + amt;
        if (paymentStatus === 'paid') {
          byJob[jobKey].paidTotal += amt;
          byJob[jobKey].paidCount += 1;
        } else {
          byJob[jobKey].unpaidTotal += amt;
          byJob[jobKey].unpaidCount += 1;
        }

        // By trade
        if (!byTrade[trade]) byTrade[trade] = { total: 0, count: 0 };
        byTrade[trade].total += amt;
        byTrade[trade].count += 1;
      }

      const topTrade = Object.entries(byTrade).sort(([, a], [, b]) => b.total - a.total)[0];

      return res.json({
        grandTotal,
        outstandingTotal,
        paidThisMonth,
        thisMonthTotal,
        pendingCount,
        unpaidCount,
        paidCount,
        topTrade: topTrade ? { trade: topTrade[0], total: topTrade[1].total } : null,
        byJob: Object.values(byJob)
          .sort((a, b) => b.unpaidTotal - a.unpaidTotal),
        byTrade: Object.entries(byTrade)
          .map(([trade, v]) => ({ trade, ...v }))
          .sort((a, b) => b.total - a.total),
      });
    } catch (e: any) {
      console.error('[apRoutes] summary error:', e?.message);
      if (e instanceof TenantAuthError) return res.status(403).json({ error: e.message });
      return res.status(500).json({ error: 'Failed to compute summary' });
    }
  });
}

// ── Role middleware ───────────────────────────────────────────────────────────
// These run after the global /api authMiddleware gate (which sets req.userProfile).

function requireApAdmin(req: any, res: any, next: any): void {
  const role = req.userProfile?.role || req.user?.role;
  if (role !== 'admin') {
    res.status(403).json({ error: 'Admin only' });
    return;
  }
  next();
}

function requireApStaff(req: any, res: any, next: any): void {
  const role = req.userProfile?.role || req.user?.role;
  const allowed = ['admin', 'gc', 'projectManager'];
  if (!allowed.includes(role)) {
    res.status(403).json({ error: 'Staff access required' });
    return;
  }
  next();
}
