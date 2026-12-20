// Purchase Order generation + send route.
//
// generatePo()  — called from awardBidRoute after a bid is awarded.
//                 Creates projects/{projectId}/purchaseOrders/{poId}.
//
// POST /api/projects/:projectId/purchase-orders/:poId/send
//   — sends the PO to the vendor via SendGrid with a signing link.
//
// PO lifecycle: draft → sent → signed | void

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { Resend } from 'resend';
import { requireBidsStaff } from '../middleware/rbac';
import { requireProjectAccess } from '../middleware/requireProjectAccess';
import { isPoSigner, isGcOrAdmin, filterPurchaseOrdersForRole } from '../middleware/projectScope';
import {
  dollarsToCents, evaluatePoBudget, loadProjectBudgetInputs,
  VOID_PO_STATUSES, type PoBudgetCheck,
} from '../budget/poBudget';
import { resolveOrgIdForWrite } from '../lib/tenantAuth';

export interface GeneratePoInput {
  projectId: string;
  bidId: string;
  bid: any;                       // raw Firestore bid document data
  awardedSubUid: string | null;
  awardedByUid?: string | null;   // audit: who finalized the award
}

export interface GeneratePoResult {
  poId: string;
  poNumber: string;
  /** True when a live PO for this bid already existed and was reused —
   *  re-running award/PO generation never creates a duplicate PO. */
  existing: boolean;
  budgetStatus: string | null;    // poBudget status, null = unknown
  budgetSlotId: string | null;
}

const VOIDED_PO_STATUSES = new Set(['void', 'voided', 'cancelled', 'canceled']);

export interface PurchaseOrder {
  poNumber: string;
  orgId?: string;
  projectId: string;
  projectName: string;
  vendorId: string | null;
  vendorName: string;
  vendorEmail: string;
  trade: string;
  description: string;
  amount: number;
  bidId: string;
  status: 'draft' | 'sent' | 'signed' | 'void';
  lineItems: any[];
  createdAt: admin.firestore.FieldValue;
  sentAt: null;
  signedAt: null;
  signedByName: null;
  signedByEmail: null;
  notes: string;
  // Budget tie (budget/poBudget.ts): integer cents + resolved
  // tradeBudgets slot + commitment state decremented by matched
  // AP invoices. Null slot = no/ambiguous budget line (unknown,
  // never $0) — see budgetCheck.status.
  amountCents: number | null;
  costCode: string | null;
  budgetSlotId: string | null;
  budgetCheck: (PoBudgetCheck & { checkedAt: string }) | null;
  invoicedCents: number;
  paidCents: number;
  matchedInvoiceIds: string[];
  remainingCommitmentCents: number | null;
  overInvoicedCents: number;
  // Audit stamps: this PO exists because a bid was awarded, by whom.
  source: 'bid_award';
  createdByUid: string | null;
  awardedSubUid: string | null;
}

/**
 * Deterministic PO doc id for a bid award. Revision 1 is the first PO;
 * a voided PO (deselect) keeps its id forever (audit), so a re-award
 * mints the next revision id instead of resurrecting the void doc.
 */
export function bidPoDocId(bidId: string, revision = 1): string {
  const clean = String(bidId).replace(/[^A-Za-z0-9_-]/g, '_');
  return revision <= 1 ? `bid-${clean}` : `bid-${clean}-r${revision}`;
}

/**
 * Creates a Purchase Order document in Firestore when a bid is awarded.
 * Idempotent per bid — transactionally (Dec 17 NO-GO: the old
 * query-then-add raced; two concurrent awards could both see "no PO"
 * and both add, double-committing the budget). Now the bidId query,
 * the budget snapshot reads, and the create all run in ONE transaction
 * writing a DETERMINISTIC doc id: concurrent transactions contend on
 * that doc, Firestore retries the loser, and its re-run query finds
 * the winner's live PO and returns it as `existing`. A live legacy PO
 * (random id, pre-deterministic) is likewise found by the query and
 * reused. A voided PO (e.g. from a deselect) does not block a fresh
 * PO on re-award — it takes the next revision id.
 */
export async function generatePo(
  db: admin.firestore.Firestore,
  input: GeneratePoInput,
): Promise<GeneratePoResult> {
  const { projectId, bidId, bid, awardedSubUid } = input;

  // Resolve project name
  let projectName = bid.projectName || '';
  if (!projectName) {
    try {
      const proj = await db.collection('projects').doc(projectId).get();
      projectName = (proj.data() as any)?.name || projectId;
    } catch { /* ignore */ }
  }

  // Resolve vendor email from contacts collection if not on bid
  let vendorEmail = bid.subEmail || bid.vendorEmail || '';
  if (!vendorEmail && awardedSubUid) {
    try {
      const userSnap = await db.collection('users').doc(awardedSubUid).get();
      vendorEmail = (userSnap.data() as any)?.email || '';
    } catch { /* ignore */ }
  }
  if (!vendorEmail && bid.subContactId) {
    try {
      const contactSnap = await db.collection('contacts').doc(bid.subContactId).get();
      vendorEmail = (contactSnap.data() as any)?.email || '';
    } catch { /* ignore */ }
  }

  const poOrgId = await resolveOrgIdForWrite(db as any, { projectId, uid: input.awardedByUid });
  const trade = bid.trade || 'general';
  const amount = bid.totalAmount ?? bid.amount ?? 0;
  const amountCents = dollarsToCents(amount);
  const costCode = typeof bid.costCode === 'string' && bid.costCode.trim()
    ? bid.costCode.trim() : null;

  const posCol = db.collection('projects').doc(projectId).collection('purchaseOrders');

  const result = await db.runTransaction(async (tx: any): Promise<GeneratePoResult> => {
    // Idempotency read INSIDE the transaction (was: query, then add,
    // outside any transaction — the race this fixes).
    const existingSnap = await tx.get(posCol.where('bidId', '==', bidId));
    const existingIds = new Set<string>();
    for (const doc of existingSnap.docs) {
      existingIds.add(doc.id);
      const data = doc.data() as any;
      if (!VOIDED_PO_STATUSES.has(String(data.status || '').toLowerCase())) {
        return {
          poId: doc.id,
          poNumber: String(data.poNumber || doc.id),
          existing: true,
          budgetStatus: data.budgetCheck?.status ?? null,
          budgetSlotId: data.budgetSlotId ?? null,
        };
      }
    }

    // Deterministic id, revision-suffixed past voided POs. The
    // candidate doc is also read directly: a cleaned-id collision
    // (bid "a/b" vs "a_b") or a doc whose bidId field was stripped
    // must never be overwritten — skip to the next revision. A live
    // doc at the candidate id for THIS bid (query raced a legacy
    // write) is reused, not duplicated.
    let poRef: any = null;
    for (let revision = 1; revision <= 100; revision++) {
      const candidateId = bidPoDocId(bidId, revision);
      if (existingIds.has(candidateId)) continue; // voided PO keeps its id
      const candidateRef = posCol.doc(candidateId);
      const candidateSnap = await tx.get(candidateRef);
      if (!candidateSnap.exists) {
        poRef = candidateRef;
        break;
      }
      const data = candidateSnap.data() as any;
      if (data.bidId === bidId
        && !VOIDED_PO_STATUSES.has(String(data.status || '').toLowerCase())) {
        return {
          poId: candidateId,
          poNumber: String(data.poNumber || candidateId),
          existing: true,
          budgetStatus: data.budgetCheck?.status ?? null,
          budgetSlotId: data.budgetSlotId ?? null,
        };
      }
      // Voided (bidId stripped) or another bid's collision: next revision.
    }
    if (!poRef) {
      throw new Error(`Too many prior purchase orders for bid ${bidId} — reconcile before re-awarding`);
    }

    // Budget snapshot at award, read in the same transaction so the
    // check and the commitment it describes commit atomically.
    // Warning only here — the award already happened and the PO is a
    // draft; the BLOCK (GC override with reason) is at send/issue. A
    // failed snapshot never blocks PO generation; budgetCheck stays
    // null (unknown).
    let budgetCheck: PurchaseOrder['budgetCheck'] = null;
    try {
      const inputs = await loadProjectBudgetInputs(db, projectId, tx);
      const check = evaluatePoBudget(inputs.slots, inputs.pos, inputs.apInvoices, {
        id: poRef.id, trade, costCode, amount, amountCents, status: 'draft',
      });
      budgetCheck = { ...check, checkedAt: new Date().toISOString() };
    } catch (e: any) {
      console.warn('[generatePo] budget snapshot failed (non-blocking):', e?.message || e);
    }

    const timestamp = Date.now();
    const poNumber = `PO-${projectId.slice(0, 6).toUpperCase()}-${trade.toUpperCase().replace(/\s+/g, '-').slice(0, 12)}-${timestamp.toString().slice(-5)}`;

    const po: PurchaseOrder = {
      poNumber,
      ...(poOrgId ? { orgId: poOrgId } : {}),
      projectId,
      projectName,
      vendorId: awardedSubUid || bid.subContactId || null,
      vendorName: bid.subName || bid.subCompany || bid.vendorName || 'Unknown Vendor',
      vendorEmail,
      trade,
      description: bid.description || bid.scope || `${trade} work for ${projectName}`,
      amount,
      amountCents,
      costCode,
      budgetSlotId: budgetCheck?.slotId ?? null,
      budgetCheck,
      invoicedCents: 0,
      paidCents: 0,
      matchedInvoiceIds: [],
      remainingCommitmentCents: amountCents,
      overInvoicedCents: 0,
      bidId,
      status: 'draft',
      lineItems: Array.isArray(bid.lineItems) ? bid.lineItems : [],
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      sentAt: null,
      signedAt: null,
      signedByName: null,
      signedByEmail: null,
      notes: '',
      source: 'bid_award',
      createdByUid: input.awardedByUid || null,
      awardedSubUid: awardedSubUid || null,
    };

    tx.set(poRef, po);
    return {
      poId: poRef.id,
      poNumber,
      existing: false,
      budgetStatus: budgetCheck?.status ?? null,
      budgetSlotId: budgetCheck?.slotId ?? null,
    };
  });

  if (!result.existing) {
    console.log(`[generatePo] Created PO ${result.poNumber} (${result.poId}) for project ${projectId}, bid ${bidId}`);
  }
  return result;
}

/**
 * Registers PO-related routes on the Express app.
 */
export function registerPoRoutes(
  app: Express,
  db: admin.firestore.Firestore,
) {
  // GET /api/projects/:projectId/purchase-orders
  // POs carry vendor pricing: project staff read all, a sub reads only
  // POs naming them, client/designer get 403 — the same
  // filterPurchaseOrdersForRole the top-level PO routes apply. (This
  // route previously returned every PO, amounts included, to ANY
  // project member, client included.)
  app.get('/api/projects/:projectId/purchase-orders', requireProjectAccess, async (req: any, res: any) => {
    if (filterPurchaseOrdersForRole(req.projectRole, req.user.uid, []) === null) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }
    try {
      const snap = await db
        .collection('projects').doc(req.params.projectId)
        .collection('purchaseOrders')
        .orderBy('createdAt', 'desc')
        .get();

      const rows = filterPurchaseOrdersForRole(
        req.projectRole,
        req.user.uid,
        snap.docs.map(d => ({ id: d.id, ...d.data() })),
      ) || [];
      // The internal budget never reaches the vendor: a sub sees their
      // PO and its commitment state, not the baseline, the over-budget
      // check, or the GC's override reason.
      if (req.projectRole === 'sub') {
        return res.json(rows.map((po: any) => {
          const { budgetCheck, budgetOverride, budgetAck, budgetSlotId, ...rest } = po;
          return rest;
        }));
      }
      return res.json(rows);
    } catch (e: any) {
      console.error('[PO list]', e);
      return res.status(500).json({ error: e?.message || 'Internal error' });
    }
  });

  // POST /api/projects/:projectId/purchase-orders/:poId/send
  // Email the PO to the vendor with a link to acknowledge/sign.
  //
  // Audit fix (2026-07-05): the previous handler did its own role check by
  // re-verifying the Bearer token — that bypassed the /api authMiddleware
  // req.user propagation and didn't check project ownership. Consolidated
  // onto requireBidsStaff + requireProjectAccess.
  app.post('/api/projects/:projectId/purchase-orders/:poId/send', requireBidsStaff, requireProjectAccess, async (req: any, res: any) => {
    try {
      const decoded = req.user; // populated by authMiddleware

      const { projectId, poId } = req.params;
      const poRef = db.collection('projects').doc(projectId).collection('purchaseOrders').doc(poId);

      // Issue gate + claim in ONE transaction: the budget check reads
      // the slot/POs/invoices and the draft→sent claim writes in the
      // same transaction, so two POs on one line cannot both pass
      // against the same remaining money and a double-click cannot
      // double-claim. Gates on first issue (draft → sent):
      //   unpriced        → 422 for everyone (fix the amount first)
      //   over budget     → GC/admin override WITH reason, stamped
      //   no/ambiguous    → GC/admin acknowledgment only (a PM cannot
      //     budget line     sidestep the gate via an unmatched trade);
      //                     unknown is never treated as $0
      // Re-sends of an already-issued PO skip the gate (already
      // counted pending/committed) and never overwrite the override.
      const claim = await db.runTransaction(async (tx: any) => {
        const poSnap = await tx.get(poRef);
        if (!poSnap.exists) return { code: 404, body: { error: 'PO not found' } };
        const po = poSnap.data() as any;
        if (VOID_PO_STATUSES.has(String(po.status || '').toLowerCase())) {
          return { code: 410, body: { error: 'This PO has been voided' } };
        }
        if (!po.vendorEmail) {
          return { code: 400, body: { error: 'No vendor email on file — add one before sending' } };
        }
        if (String(po.status || 'draft').toLowerCase() !== 'draft') {
          return { code: 200, body: null, po, budgetCheck: null, budgetOverride: null, alreadyIssued: true };
        }
        const inputs = await loadProjectBudgetInputs(db, projectId, tx);
        const budgetCheck = evaluatePoBudget(
          inputs.slots, inputs.pos, inputs.apInvoices, { id: poId, ...po },
        );
        const gc = isGcOrAdmin(req.userProfile?.role);
        if (budgetCheck.status === 'unpriced') {
          return { code: 422, body: {
            error: 'This PO has no amount — price it before issuing.',
            code: 'PO_UNPRICED', budgetCheck,
          } };
        }
        let budgetOverride: Record<string, any> | null = null;
        let budgetAck: Record<string, any> | null = null;
        if (budgetCheck.status === 'over') {
          const reason = String(req.body?.overrideReason || '').trim();
          if (!reason || !gc) {
            return { code: 422, body: {
              error: 'This PO puts its trade over budget — GC/admin override with a reason is required to issue it.',
              code: 'PO_OVER_BUDGET', budgetCheck,
            } };
          }
          budgetOverride = {
            reason: reason.slice(0, 500),
            byUid: decoded?.uid || null,
            at: new Date().toISOString(),
            overByCents: budgetCheck.overByCents,
            budgetCents: budgetCheck.budgetCents,
          };
        } else if (budgetCheck.status === 'no_budget_line'
          || budgetCheck.status === 'ambiguous_budget_line') {
          if (!gc) {
            return { code: 422, body: {
              error: 'No budget line matches this trade — a GC/admin must issue this PO (or add the trade to the budget baseline first).',
              code: 'PO_NO_BUDGET_LINE', budgetCheck,
            } };
          }
          budgetAck = {
            status: budgetCheck.status,
            byUid: decoded?.uid || null,
            at: new Date().toISOString(),
          };
        }
        tx.update(poRef, {
          status: 'sent',
          sentAt: admin.firestore.FieldValue.serverTimestamp(),
          sentByUid: decoded?.uid || null,
          budgetSlotId: budgetCheck.slotId,
          budgetCheck: { ...budgetCheck, checkedAt: new Date().toISOString() },
          // Clear whichever stamp does not apply, so a re-issue never
          // carries a stale override/ack from an earlier claim.
          budgetOverride: budgetOverride ?? admin.firestore.FieldValue.delete(),
          budgetAck: budgetAck ?? admin.firestore.FieldValue.delete(),
        });
        return { code: 200, body: null, po, budgetCheck, budgetOverride, alreadyIssued: false };
      });
      if (claim.code !== 200) return res.status(claim.code).json(claim.body);
      const po = claim.po;
      const budgetCheck: PoBudgetCheck | null = claim.budgetCheck;
      const budgetOverride = claim.budgetOverride;

      const appBaseUrl = process.env.APP_BASE_URL || 'https://skyelineos.web.app';
      const poLink = `${appBaseUrl}/subcontractor-portal/purchase-orders/${poId}`;

      // Email AFTER the transactional claim. If the send fails, the
      // claim is reverted to draft so the PO is not left "sent" to a
      // vendor who never got it (a re-send of an already-issued PO
      // keeps its status — only this call's claim reverts).
      try {
      const resendApiKey = process.env.RESEND_API_KEY;
      if (resendApiKey) {
        const resend = new Resend(resendApiKey);
        const { error: resendError } = await resend.emails.send({
          from: 'Skyeline Homes <tyler@skyelinehomes.com>',
          to: po.vendorEmail,
          subject: `Purchase Order ${po.poNumber} — ${po.projectName}`,
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
              <h2 style="color: #2c3e50;">Purchase Order — ${po.poNumber}</h2>
              <p>Hi ${po.vendorName},</p>
              <p>Skyeline Homes has issued you a Purchase Order for the following work:</p>
              <table style="width:100%; border-collapse:collapse; margin: 16px 0;">
                <tr style="background:#f8f9fa;">
                  <td style="padding:8px; border:1px solid #dee2e6;"><strong>Project</strong></td>
                  <td style="padding:8px; border:1px solid #dee2e6;">${po.projectName}</td>
                </tr>
                <tr>
                  <td style="padding:8px; border:1px solid #dee2e6;"><strong>Trade</strong></td>
                  <td style="padding:8px; border:1px solid #dee2e6;">${po.trade}</td>
                </tr>
                <tr style="background:#f8f9fa;">
                  <td style="padding:8px; border:1px solid #dee2e6;"><strong>Amount</strong></td>
                  <td style="padding:8px; border:1px solid #dee2e6;"><strong>$${Number(po.amount).toLocaleString('en-US', { minimumFractionDigits: 2 })}</strong></td>
                </tr>
                <tr>
                  <td style="padding:8px; border:1px solid #dee2e6;"><strong>Description</strong></td>
                  <td style="padding:8px; border:1px solid #dee2e6;">${po.description}</td>
                </tr>
              </table>
              <p>Please review and acknowledge this Purchase Order by clicking the link below:</p>
              <p style="margin: 24px 0;">
                <a href="${poLink}" style="background:#2c3e50; color:white; padding:12px 24px; text-decoration:none; border-radius:4px; display:inline-block;">
                  Review &amp; Sign PO
                </a>
              </p>
              <p style="color:#666; font-size:12px;">
                Questions? Reply to this email or contact Tyler at Skyeline Homes.<br/>
                PO Number: ${po.poNumber}
              </p>
            </div>
          `,
        });
        if (resendError) throw new Error(resendError.message);
      } else {
        console.warn('[PO send] RESEND_API_KEY not set — email skipped');
      }
      } catch (emailErr) {
        if (!claim.alreadyIssued) {
          // Revert ONLY this call's claim, transactionally: if the
          // vendor already signed (or staff voided) in the seconds
          // since the claim, that state wins and nothing reverts.
          await db.runTransaction(async (tx: any) => {
            const snap = await tx.get(poRef);
            const cur = snap.data() as any;
            if (snap.exists && cur.status === 'sent'
              && cur.sentByUid === (decoded?.uid || null)) {
              tx.update(poRef, {
                status: 'draft', sentAt: null, sentByUid: null,
                budgetCheck: admin.firestore.FieldValue.delete(),
                budgetOverride: admin.firestore.FieldValue.delete(),
                budgetAck: admin.firestore.FieldValue.delete(),
              });
            }
          }).catch(() => { /* claim stays sent; staff can re-send */ });
        }
        throw emailErr;
      }

      return res.json({
        ok: true, poNumber: po.poNumber, sentTo: po.vendorEmail,
        ...(budgetCheck ? { budgetCheck } : {}),
        ...(budgetOverride ? { budgetOverride } : {}),
      });
    } catch (e: any) {
      console.error('[PO send]', e);
      return res.status(500).json({ error: e?.message || 'Internal error' });
    }
  });

  // POST /api/projects/:projectId/purchase-orders/:poId/acknowledge
  // Vendor acknowledges/signs the PO. Behind the /api auth gate, but that
  // alone let ANY signed-in user forge a vendor signature by naming a
  // projectId/poId and putting any signerName/signerEmail in the body.
  // Now only the intended signer may sign:
  //   * caller uid named on the PO (isPoSigner), or
  //   * caller verified email == PO vendorEmail (vendorId is often a
  //     contact id, not an auth uid, on bid-generated POs), or
  //   * admin/gc recording on the vendor's behalf (signedOnBehalf: true).
  // Signer identity is derived from the verified token/profile, never
  // from the request body.
  app.post('/api/projects/:projectId/purchase-orders/:poId/acknowledge', async (req: any, res: any) => {
    try {
      const { projectId, poId } = req.params;
      const uid: string = req.user?.uid || '';
      if (!uid) return res.status(401).json({ error: 'Sign in required' });
      const callerEmail = String(req.user?.email || req.userProfile?.email || '').trim().toLowerCase();
      const emailVerified = req.user?.email_verified === true;

      const poRef = db.collection('projects').doc(projectId).collection('purchaseOrders').doc(poId);
      const result = await db.runTransaction(async (tx: any) => {
        const poSnap = await tx.get(poRef);
        if (!poSnap.exists) return { code: 404, body: { error: 'PO not found' } };
        const po = poSnap.data() as any;
        if (po.status === 'void') return { code: 410, body: { error: 'This PO has been voided' } };

        const vendorEmail = String(po.vendorEmail || '').trim().toLowerCase();
        const isSigner = isPoSigner(po, uid)
          || (emailVerified && !!vendorEmail && callerEmail === vendorEmail);
        const onBehalf = !isSigner && isGcOrAdmin(req.userProfile?.role);
        if (!isSigner && !onBehalf) {
          return { code: 403, body: { error: 'Only the vendor on this purchase order may sign it' } };
        }
        if (po.status === 'signed') return { code: 200, body: { ok: true, alreadySigned: true } };

        tx.update(poRef, {
          status: 'signed',
          signedAt: admin.firestore.FieldValue.serverTimestamp(),
          signedByUid: uid,
          signedByName: req.userProfile?.name || req.user?.name || po.vendorName,
          signedByEmail: callerEmail || po.vendorEmail,
          signedOnBehalf: onBehalf,
        });
        return { code: 200, body: { ok: true, poNumber: po.poNumber } };
      });
      return res.status(result.code).json(result.body);
    } catch (e: any) {
      console.error('[PO acknowledge]', e);
      return res.status(500).json({ error: e?.message || 'Internal error' });
    }
  });
}
