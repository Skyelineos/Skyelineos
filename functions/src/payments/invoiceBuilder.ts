// Client invoice builder — Tyler Dec 17, 2026.
//
// Fast path: sub invoices already in SkyelineOS (AP, incl. portal-submitted)
// feed the OPEN draw period, which IS the invoice build in progress. The
// client can watch it build; Tyler clicks Submit and everything in it is
// encapsulated into an immutable snapshot on the client invoice
// (deterministic inv-{drawPeriodId}, payments/clientInvoice.ts) and the
// draw closes. No parallel billing system.
//
// A sub invoice is eligible only when ALL gates pass:
//   assigned to this project, approved, signed lien waiver on file,
//   matched to a PO on this project, PO amount verified (cumulative
//   matched invoices do not exceed the PO), not already billed.
// Ineligible items are returned with reasons — never silently dropped,
// never guessed. Contract fee % is read from the project/period; unknown
// fee blocks submit until Tyler sets it (0 is a valid explicit choice).

import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { dollarsToCents, centsToDollars, invoiceIdForDraw } from './clientInvoice';
import { poAmountCents, VOID_PO_STATUSES } from '../budget/poBudget';
import { resolveOrgIdForWrite } from '../lib/tenantAuth';

export interface BuilderLine {
  apInvoiceId: string;
  vendor: string;
  trade: string;
  invoiceNumber: string;
  amountCents: number;
  poId: string;
  poAmountCents: number | null;
  lienWaiverRef: string | null;
  attachmentPaths: string[];
}

export interface Eligibility {
  eligible: boolean;
  reasons: string[];
  line: BuilderLine | null;
}

export function evaluateApInvoice(
  id: string,
  inv: any,
  projectId: string,
  po: any | null,
  poInvoicedCents: number | null,
): Eligibility {
  const reasons: string[] = [];
  if (!inv) return { eligible: false, reasons: ['not_found'], line: null };
  if (inv.projectId !== projectId) reasons.push('wrong_project');
  if (!['approved', 'auto_approved'].includes(String(inv.status || ''))) {
    reasons.push('not_approved');
  }
  if (inv.lienWaiverReceived !== true) reasons.push('lien_waiver_missing');
  if (!inv.matchedPoId || inv.matchedProjectId !== projectId) {
    reasons.push('po_not_matched');
  } else if (!po) {
    reasons.push('po_not_found');
  } else {
    const st = String(po.status || '').toLowerCase();
    if (st === 'draft') reasons.push('po_not_issued');
    if (VOID_PO_STATUSES.has(st)) reasons.push('po_void');
    const poAmt = poAmountCents(po);
    if (poAmt === null) reasons.push('po_amount_unknown');
    else if (poInvoicedCents === null) reasons.push('po_invoiced_unknown');
    else if (poInvoicedCents > poAmt) reasons.push('over_po_amount');
  }
  if (inv.clientInvoiceId || inv.billedAt) reasons.push('already_billed');
  const amountCents = dollarsToCents(Number(inv.amount));
  if (!(amountCents > 0)) reasons.push('amount_unknown');
  const line: BuilderLine = {
    apInvoiceId: id,
    vendor: String(inv.vendor || inv.fromName || 'Vendor'),
    trade: String(inv.trade || 'Other'),
    invoiceNumber: String(inv.invoiceNumber || ''),
    amountCents,
    poId: String(inv.matchedPoId || ''),
    poAmountCents: po ? poAmountCents(po) : null,
    lienWaiverRef: inv.lienWaiverRef ? String(inv.lienWaiverRef) : null,
    attachmentPaths: Array.isArray(inv.attachmentPaths) ? inv.attachmentPaths.map(String) : [],
  };
  return { eligible: reasons.length === 0, reasons, line };
}

export interface BuilderTotals {
  subtotalCents: number;
  feePct: number | null;
  feeCents: number | null;
  adminCents: number;
  totalCents: number | null;
}

export function builderTotals(
  lines: BuilderLine[],
  feePct: number | null,
  adminCents: number,
): BuilderTotals {
  const subtotalCents = lines.reduce((s, l) => s + l.amountCents, 0);
  const adminSafe = Number.isSafeInteger(adminCents) && adminCents >= 0 ? adminCents : 0;
  if (feePct === null || !Number.isFinite(feePct) || feePct < 0 || feePct > 100) {
    return { subtotalCents, feePct: null, feeCents: null, adminCents: adminSafe, totalCents: null };
  }
  const feeCents = Math.round((subtotalCents * feePct) / 100);
  return {
    subtotalCents, feePct, feeCents, adminCents: adminSafe,
    totalCents: subtotalCents + feeCents + adminSafe,
  };
}

/** Contract fee % from project, then period override. Null = unknown. */
export function resolveFeePct(project: any, period: any): number | null {
  for (const v of [period?.builderFeePct, project?.contractorFeePct]) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100) return v;
  }
  return null;
}

export function resolveAdminCents(project: any, period: any): number {
  for (const v of [period?.builderAdminCents, project?.adminFeeCents]) {
    if (Number.isSafeInteger(v) && v >= 0) return v;
  }
  return 0;
}

/** Client-safe line: vendor/trade/amount + waiver on file. No PO amount,
 *  no internal refs beyond the sub invoice number they are paying for. */
export function clientLine(l: BuilderLine) {
  return {
    vendor: l.vendor, trade: l.trade, invoiceNumber: l.invoiceNumber,
    amountCents: l.amountCents, amount: centsToDollars(l.amountCents),
    lienWaiverOnFile: true,
  };
}

export interface SubmitBuildResult {
  ok: boolean; code?: string; error?: string;
  invoiceId?: string; totals?: BuilderTotals; snapshot?: any;
}

/**
 * Encapsulate the open build: one transaction re-checks every gate,
 * creates the client invoice with an immutable snapshot, stamps each AP
 * invoice billed, and closes the draw period as submitted. Any gate
 * failure aborts the whole submit — a partial encapsulation never lands.
 */
export async function submitInvoiceBuild(
  db: admin.firestore.Firestore,
  projectId: string,
  periodId: string,
  uid: string,
  feePctInput?: number | null,
  adminCentsInput?: number | null,
): Promise<SubmitBuildResult> {
  const periodRef = db.collection('projects').doc(projectId)
    .collection('drawPeriods').doc(periodId);
  const invoiceId = invoiceIdForDraw(periodId);
  const invoiceRef = db.collection('projects').doc(projectId)
    .collection('clientInvoices').doc(invoiceId);
  const projectRef = db.collection('projects').doc(projectId);

  const builderOrgId = await resolveOrgIdForWrite(db as any, { projectId, uid });
  return db.runTransaction(async (tx): Promise<SubmitBuildResult> => {
    const [periodSnap, projectSnap, invoiceSnap] = await Promise.all([
      tx.get(periodRef), tx.get(projectRef), tx.get(invoiceRef),
    ]);
    if (!periodSnap.exists) return { ok: false, code: 'not_found', error: 'Invoice build not found' };
    const period = periodSnap.data() as any;
    if (period.status !== 'open') {
      return invoiceSnap.exists
        ? { ok: true, code: 'already_submitted', invoiceId, snapshot: (invoiceSnap.data() as any)?.snapshot ?? null }
        : { ok: false, code: 'not_open', error: `Build is ${period.status}, not open` };
    }
    if (invoiceSnap.exists) return { ok: false, code: 'invoice_exists', error: 'Client invoice already exists for this draw' };
    const ids: string[] = Array.isArray(period.invoiceIds) ? period.invoiceIds : [];
    if (ids.length === 0) return { ok: false, code: 'empty', error: 'Add at least one eligible sub invoice first' };

    const project = (projectSnap.data() || {}) as any;
    const feePct = feePctInput !== undefined && feePctInput !== null
      ? feePctInput : resolveFeePct(project, period);
    const adminCents = adminCentsInput !== undefined && adminCentsInput !== null
      ? adminCentsInput : resolveAdminCents(project, period);

    const apRefs = ids.map((id) => db.collection('ap_invoices').doc(id));
    const apSnaps = await Promise.all(apRefs.map((r) => tx.get(r)));
    const poIds = [...new Set(apSnaps.map((s) => (s.data() as any)?.matchedPoId).filter(Boolean))];
    const poSnaps = await Promise.all(poIds.map((pid) =>
      tx.get(db.collection('projects').doc(projectId).collection('purchaseOrders').doc(pid))));
    const poById = new Map(poSnaps.map((s) => [s.id, s.exists ? s.data() : null]));

    const lines: BuilderLine[] = [];
    for (let i = 0; i < ids.length; i++) {
      const inv = apSnaps[i].exists ? apSnaps[i].data() : null;
      const po = inv?.matchedPoId ? poById.get(inv.matchedPoId) ?? null : null;
      const invoiced = typeof po?.invoicedCents === 'number' ? po.invoicedCents : null;
      const ev = evaluateApInvoice(ids[i], inv, projectId, po, invoiced);
      if (!ev.eligible || !ev.line) {
        return { ok: false, code: 'ineligible', error: `Sub invoice ${ids[i]} blocked: ${ev.reasons.join(', ')}` };
      }
      lines.push(ev.line);
    }
    // Cumulative PO cap: selected lines on one PO together must fit.
    // invoicedCents already includes matched invoices (poBudget recompute),
    // so the cap is invoicedCents <= poAmt per PO — checked in eligibility;
    // additionally the selected sum alone may never exceed the PO.
    const perPo = new Map<string, number>();
    for (const l of lines) perPo.set(l.poId, (perPo.get(l.poId) || 0) + l.amountCents);
    for (const [poId, sum] of perPo) {
      const poAmt = poAmountCents(poById.get(poId));
      if (poAmt !== null && sum > poAmt) {
        return { ok: false, code: 'over_po_amount', error: `Selected invoices exceed PO ${poId} amount` };
      }
    }
    const totals = builderTotals(lines, feePct, adminCents);
    if (totals.totalCents === null) {
      return { ok: false, code: 'fee_unknown', error: 'Set the contract fee % (0 if none) before submitting — it is not on the project' };
    }
    const now = FieldValue.serverTimestamp();
    // Client-facing snapshot: client-safe lines only. Full internal lines
    // (PO amount/refs/attachments) go to a staff-only subdoc — Firestore
    // rules default-deny clientInvoices, but defense in depth.
    const snapshot = {
      lines: lines.map(clientLine), subtotalCents: totals.subtotalCents,
      feePct: totals.feePct, feeCents: totals.feeCents,
      adminCents: totals.adminCents, totalCents: totals.totalCents,
      encapsulatedBy: uid,
    };
    tx.create(invoiceRef.collection('internal').doc('snapshot'), {
      lines, totals, encapsulatedBy: uid, createdAt: now,
    });
    tx.create(invoiceRef, {
      ...(builderOrgId ? { orgId: builderOrgId } : {}),
      projectId, projectName: period.projectName || project.name || '',
      drawPeriodId: periodId, drawNumber: Number(period.drawNumber) || 0,
      periodLabel: period.periodLabel || '', status: 'submitted', currency: 'usd',
      amountDueCents: totals.totalCents, amountPaidCents: 0,
      balanceCents: totals.totalCents, dueDate: period.processDate || null,
      sentAt: null, paidAt: null, voidedAt: null, achStatus: 'none',
      achAttempt: 0, lastStripePaymentIntentId: null, lastPaymentError: null,
      qboInvoiceId: null, snapshot, createdAt: now, updatedAt: now,
    });
    apRefs.forEach((r) => tx.update(r, {
      clientInvoiceId: invoiceId, billedDrawPeriodId: periodId,
      billedAt: now, updatedAt: now,
    }));
    const otherDollars = Number(period.totalExpenses || 0) + Number(period.totalChangeOrders || 0);
    tx.update(periodRef, {
      status: 'submitted', submittedAt: now,
      totalInvoices: centsToDollars(totals.subtotalCents),
      totalDraw: otherDollars + centsToDollars(totals.totalCents),
      builderFeePct: totals.feePct, builderAdminCents: totals.adminCents,
      builderSnapshot: snapshot, updatedAt: now,
    });
    return { ok: true, invoiceId, totals, snapshot };
  });
}
