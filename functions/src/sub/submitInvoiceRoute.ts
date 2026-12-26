// POST /api/sub/invoices/submit
//
// Sub self-service invoice / pay-application submission. The sub picks one
// of their AWARDED projects in the portal, enters invoice number / amount /
// percent complete / description, optionally attaches a PDF, and the GC
// sees the bill land in the existing /financials/* Bills page with a
// submittedBy:'sub' marker for the filter chip.
//
// Why a server endpoint instead of letting the client write to /financials
// directly?
//   1. Server verifies the sub is actually AWARDED on the project they're
//      billing — checked against bids where subContactId === this contact
//      AND status === 'awarded' AND projectId matches.
//   2. Server verifies request.auth.uid === contact.linkedUserId so a sub
//      can't submit invoices on someone else's behalf.
//   3. Server enforces the financials shape so GC-side Bills.tsx keeps
//      working without per-row defensive code (vendor non-empty, amount > 0,
//      submittedBy:'sub', status:'unpaid').
//
// Auth: inherits /api authMiddleware from Stream 1 — req.user.uid is set.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { resolveOrgIdForWrite } from '../lib/tenantAuth';
import { createHash } from 'crypto';
import { fireTriggerForMany } from '../notifications/fireTrigger';
import { resolveAudience } from '../notifications/audienceResolvers';

/**
 * Deterministic id for a portal sub invoice, shared by the financials
 * bill and its AP mirror. Scoped to sub + project + invoice number
 * (hashed, so punctuation variants cannot collide): a retry or double
 * submit hits create() ALREADY_EXISTS instead of booking the same bill
 * twice, and the same invoice number on a different project is a
 * different invoice. Pre-existing portal bills used random financials
 * ids, so a retry of one of those can still duplicate once.
 */
export function portalInvoiceId(subContactId: string, projectId: string, invoiceNumber: string): string {
  const hash = createHash('sha256')
    .update(`${subContactId}\n${projectId}\n${String(invoiceNumber).trim()}`)
    .digest('hex')
    .slice(0, 32);
  return `portal-${hash}`;
}

/**
 * Fire the catalog's `sub_invoice_submitted` trigger (TODO since
 * Dispatch 6 — staff were never told a portal invoice landed, so it
 * sat unreviewed in Bills). Audience is admin/GC only: the template
 * carries the amount, and D-001 keeps PMs out of financials. The
 * submitter is excluded. Best-effort: caller catches, a notification
 * failure never fails the submission.
 */
export async function notifySubInvoiceSubmitted(
  db: admin.firestore.Firestore,
  input: {
    projectId: string;
    projectName: string;
    subName: string;
    amount: number;
    submitterUid: string;
  },
): Promise<string[]> {
  const recipients = (await resolveAudience(db, 'admin_gc', {
    projectId: input.projectId,
  })).filter((uid) => uid && uid !== input.submitterUid);
  if (!recipients.length) return [];
  await fireTriggerForMany(
    {
      db,
      triggerKey: 'sub_invoice_submitted',
      audience: 'team',
      projectId: input.projectId,
      fromUserName: input.subName || undefined,
      variables: {
        subName: input.subName || 'A subcontractor',
        projectName: input.projectName || 'a project',
        amount: input.amount.toFixed(2),
        link: '/bills',
      },
    },
    recipients,
  );
  return recipients;
}

interface SubmitPayload {
  subContactId: string;
  projectId: string;
  invoiceNumber: string;
  amount: number;
  percentComplete: number;      // 0..100
  description?: string;
  attachmentUrl?: string;
  storagePath?: string;         // projects/{projectId}/sub-invoices/{subContactId}/{uuid}.{ext}
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
  poId?: string;                 // PO this invoice bills against (verified server-side)
  lienWaiverSignedName?: string; // typed signature in portal
  lienWaiverType?: string;       // conditional | unconditional
}

const MAX_BYTES = 10 * 1024 * 1024; // 10MB
const ALLOWED_MIME_PREFIXES = ['image/'];
const ALLOWED_MIME_EXACT = new Set(['application/pdf']);

function isMimeAllowed(mime: string): boolean {
  if (!mime) return true; // attachment optional
  if (ALLOWED_MIME_EXACT.has(mime)) return true;
  return ALLOWED_MIME_PREFIXES.some(p => mime.startsWith(p));
}

async function isSubAwardedOnProject(
  db: admin.firestore.Firestore,
  subContactId: string,
  subUserUid: string,
  projectId: string,
): Promise<boolean> {
  // Two shapes of "awarded": bids/{} with subContactId or submittedByUid.
  // Match either, scoped to this project and status=awarded.
  const byContact = await db
    .collection('bids')
    .where('subContactId', '==', subContactId)
    .where('projectId', '==', projectId)
    .where('status', '==', 'awarded')
    .limit(1)
    .get();
  if (!byContact.empty) return true;
  const byUid = await db
    .collection('bids')
    .where('submittedByUid', '==', subUserUid)
    .where('projectId', '==', projectId)
    .where('status', '==', 'awarded')
    .limit(1)
    .get();
  return !byUid.empty;
}

export function registerSubmitInvoiceRoute(
  app: Express,
  db: admin.firestore.Firestore,
) {
  app.post('/api/sub/invoices/submit', async (req: any, res: any) => {
    try {
      // req.user is set by /api authMiddleware (Stream 1).
      const uid: string | undefined = req.user?.uid;
      if (!uid) return res.status(401).json({ error: 'Sign in required' });

      const data = req.body as SubmitPayload;

      // ── Shape validation ──────────────────────────────────────────────
      if (!data?.subContactId || !data?.projectId || !data?.invoiceNumber) {
        return res.status(400).json({ error: 'Missing subContactId, projectId, or invoiceNumber' });
      }
      const amount = Number(data.amount);
      if (!isFinite(amount) || amount <= 0) {
        return res.status(400).json({ error: 'amount must be a positive number' });
      }
      const pct = Number(data.percentComplete);
      if (!isFinite(pct) || pct < 0 || pct > 100) {
        return res.status(400).json({ error: 'percentComplete must be 0..100' });
      }
      // Attachment metadata, if provided, must be sane.
      if (data.attachmentUrl) {
        if (typeof data.sizeBytes === 'number' && data.sizeBytes > MAX_BYTES) {
          return res.status(400).json({ error: `Attachment too large — max ${MAX_BYTES / 1024 / 1024}MB` });
        }
        if (!isMimeAllowed(data.mimeType || '')) {
          return res.status(400).json({ error: 'Attachment must be PDF or image' });
        }
        if (data.storagePath) {
          const expectedPrefix = `projects/${data.projectId}/sub-invoices/${data.subContactId}/`;
          if (!data.storagePath.startsWith(expectedPrefix)) {
            return res.status(400).json({
              error: 'storagePath must live under projects/{projectId}/sub-invoices/{subContactId}/',
            });
          }
        }
      }

      // ── Ownership: caller controls this contact ───────────────────────
      const contactSnap = await db.collection('contacts').doc(data.subContactId).get();
      if (!contactSnap.exists) return res.status(404).json({ error: 'Contact not found' });
      const contact = contactSnap.data() as any;
      if (contact.linkedUserId !== uid) {
        return res.status(403).json({ error: 'You can only submit invoices for your own contact' });
      }
      const subContactName: string = contact.name || contact.companyName || 'Subcontractor';

      // ── Project membership: sub must be AWARDED on this project ──────
      const awarded = await isSubAwardedOnProject(db, data.subContactId, uid, data.projectId);
      if (!awarded) {
        return res.status(403).json({
          error: 'You can only submit invoices for projects where your bid has been awarded',
        });
      }

      // Resolve project name for the bill row (GC dashboard friendly).
      let projectName = '';
      try {
        const projSnap = await db.collection('projects').doc(data.projectId).get();
        if (projSnap.exists) projectName = (projSnap.data() as any)?.name || '';
      } catch { /* non-fatal */ }

      // ── Write to /financials so GC's Bills page picks it up ──────────
      const now = FieldValue.serverTimestamp();
      const billDoc: Record<string, any> = {
        type: 'bill',
        vendor: subContactName,
        invoiceNumber: String(data.invoiceNumber).trim(),
        amount,
        percentComplete: pct,
        description: data.description || '',
        status: 'unpaid',
        projectId: data.projectId,
        projectName,
        submittedBy: 'sub',
        subContactId: data.subContactId,
        submittedByUid: uid,
        createdAt: now,
        createdBy: uid,
        category: 'subcontractor',
      };
      if (data.attachmentUrl) {
        billDoc.attachmentUrl = data.attachmentUrl;
        billDoc.imageUrl = data.attachmentUrl;     // mirror so Bills.tsx preview works unchanged
        billDoc.storagePath = data.storagePath || '';
        billDoc.attachmentMime = data.mimeType || '';
        billDoc.attachmentSize = data.sizeBytes || 0;
        billDoc.attachmentName = data.fileName || '';
      }
      // ── PO verification + signed lien waiver (invoice-builder gates) ──
      // Optional on the wire for older clients, but without both the
      // invoice can never enter a client invoice build — flagged, not
      // silently accepted as clean.
      let poVerified = false;
      let poAmount: number | null = null;
      if (data.poId) {
        const poSnap = await db.collection('projects').doc(data.projectId)
          .collection('purchaseOrders').doc(String(data.poId)).get();
        if (!poSnap.exists) return res.status(400).json({ error: 'Purchase order not found on this project' });
        const po = poSnap.data() as any;
        const st = String(po.status || '').toLowerCase();
        if (st === 'draft' || ['void','voided','cancelled','canceled'].includes(st)) {
          return res.status(409).json({ error: 'Purchase order is not issued/active' });
        }
        // PO must belong to this sub (vendorId is contact id or uid).
        if (po.vendorId && po.vendorId !== data.subContactId && po.vendorId !== uid) {
          return res.status(403).json({ error: 'That purchase order belongs to another vendor' });
        }
        poAmount = typeof po.amount === 'number' ? po.amount
          : typeof po.amountCents === 'number' ? po.amountCents / 100 : null;
        poVerified = poAmount !== null;
      }
      const waiverSigned = !!(data.lienWaiverSignedName
        && String(data.lienWaiverSignedName).trim().length >= 3
        && ['conditional', 'unconditional'].includes(String(data.lienWaiverType || 'conditional')));
      billDoc.poId = data.poId || null;
      billDoc.poVerified = poVerified;
      billDoc.lienWaiverSigned = waiverSigned;
      billDoc.lienWaiverType = waiverSigned ? String(data.lienWaiverType || 'conditional') : null;
      billDoc.builderReady = poVerified && waiverSigned;

      const invoiceOrgId = await resolveOrgIdForWrite(db as any, { projectId: data.projectId });
      if (invoiceOrgId) billDoc.orgId = invoiceOrgId;
      // Deterministic id + create(): a retry/double-submit of the same
      // invoice number on this project is a 409, never a second bill.
      const invoiceId = portalInvoiceId(data.subContactId, data.projectId, billDoc.invoiceNumber);
      const ref = db.collection('financials').doc(invoiceId);
      try {
        await ref.create(billDoc);
      } catch (e: any) {
        if (e?.code === 6 || /already exists/i.test(String(e?.message || ''))) {
          return res.status(409).json({
            error: 'This invoice number was already submitted for this project. If it needs a correction, contact the GC instead of resubmitting.',
          });
        }
        throw e;
      }

      // Mirror into AP so the client invoice builder sees one clean queue.
      const apId = invoiceId;
      try {
        await db.collection('ap_invoices').doc(apId).create({
          vendor: subContactName, invoiceNumber: billDoc.invoiceNumber,
          amount, trade: 'Subcontractor', status: 'pending_review',
          paymentStatus: 'unpaid', projectId: data.projectId,
          jobName: projectName || null, source: 'portal_sub',
          subContactId: data.subContactId, financialsId: ref.id,
          matchedPoId: data.poId || null,
          matchedProjectId: data.poId ? data.projectId : null,
          lienWaiverReceived: waiverSigned,
          lienWaiverRef: waiverSigned
            ? `portal-signed:${String(data.lienWaiverSignedName).trim()}:${billDoc.lienWaiverType}` : null,
          ...(invoiceOrgId ? { orgId: invoiceOrgId } : {}),
          attachmentPaths: data.storagePath ? [data.storagePath] : [],
          createdAt: now, updatedAt: now,
        });
      } catch (e: any) {
        if (!(e?.code === 6 || /already exists/i.test(String(e?.message || '')))) throw e;
      }

      // Tell admin/GC a portal invoice landed (best-effort).
      try {
        await notifySubInvoiceSubmitted(db, {
          projectId: data.projectId,
          projectName,
          subName: subContactName,
          amount,
          submitterUid: uid,
        });
      } catch (e: any) {
        console.warn('[submitInvoice] sub_invoice_submitted notify failed (non-blocking):', e?.message || e);
      }

      return res.json({
        ok: true,
        financialsId: ref.id,
        invoiceNumber: billDoc.invoiceNumber,
        amount,
        projectName,
        builderReady: billDoc.builderReady,
        missing: [
          ...(poVerified ? [] : ['po']),
          ...(waiverSigned ? [] : ['lien_waiver']),
        ],
      });
    } catch (err: any) {
      console.error('[submitInvoice] failed', err);
      return res.status(500).json({ error: err?.message || 'Invoice submission failed' });
    }
  });
}
