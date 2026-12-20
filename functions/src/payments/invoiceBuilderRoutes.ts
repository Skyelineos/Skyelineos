// Invoice builder routes (see invoiceBuilder.ts).
//   GET  /api/projects/:projectId/invoice-build           staff full / client progress
//   POST /api/projects/:projectId/invoice-build/select    finance: set selected AP ids + fee/admin
//   POST /api/projects/:projectId/invoice-build/submit    finance: encapsulate + close
import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { requireFinance, requireProjectFinanceRead } from '../middleware/rbac';
import { requireProjectAccess } from '../middleware/requireProjectAccess';
import { getOrCreateDrawPeriod } from '../expenses/drawRoutes';
import {
  builderTotals, clientLine, evaluateApInvoice, resolveAdminCents,
  resolveFeePct, submitInvoiceBuild,
} from './invoiceBuilder';

function isHomeowner(req: any): boolean {
  const role = String(req.userRole || req.userProfile?.role || '')
    .toLowerCase().replace(/_/g, '');
  return role !== 'admin' && role !== 'gc';
}

async function loadBuild(db: admin.firestore.Firestore, projectId: string) {
  const d = new Date();
  const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const { ref } = await getOrCreateDrawPeriod(db, projectId, ymd);
  const [periodSnap, projectSnap, apSnap] = await Promise.all([
    ref.get(),
    db.collection('projects').doc(projectId).get(),
    db.collection('ap_invoices').where('projectId', '==', projectId).get(),
  ]);
  const period = (periodSnap.data() || {}) as any;
  const project = (projectSnap.data() || {}) as any;
  const poSnap = await db.collection('projects').doc(projectId)
    .collection('purchaseOrders').get();
  const poById = new Map(poSnap.docs.map((s) => [s.id, s.data() as any]));
  const selectedIds: string[] = Array.isArray(period.invoiceIds) ? period.invoiceIds : [];
  const items = apSnap.docs.map((doc) => {
    const inv = doc.data() as any;
    const po = inv.matchedPoId ? poById.get(inv.matchedPoId) ?? null : null;
    const ev = evaluateApInvoice(doc.id, inv, projectId, po,
      typeof po?.invoicedCents === 'number' ? po.invoicedCents : null);
    return { id: doc.id, selected: selectedIds.includes(doc.id), ...ev };
  });
  const selectedLines = items.filter((i) => i.selected && i.line).map((i) => i.line!);
  const totals = builderTotals(selectedLines, resolveFeePct(project, period),
    resolveAdminCents(project, period));
  return { ref, period, project, items, selectedLines, totals };
}

export function registerInvoiceBuilderRoutes(app: Express, db: admin.firestore.Firestore): void {
  app.get('/api/projects/:projectId/invoice-build',
    requireProjectFinanceRead, requireProjectAccess, async (req: any, res: any) => {
      try {
        const projectId = String(req.params.projectId || '').trim();
        const b = await loadBuild(db, projectId);
        const base = {
          periodId: b.ref.id, drawNumber: Number(b.period.drawNumber) || 0,
          periodLabel: b.period.periodLabel || '', status: b.period.status || 'open',
          processDate: b.period.processDate || null,
          lines: b.selectedLines.map(clientLine), totals: b.totals,
        };
        if (isHomeowner(req)) return res.json({ build: base });
        return res.json({
          build: base,
          items: b.items.map((i) => ({
            id: i.id, selected: i.selected, eligible: i.eligible,
            reasons: i.reasons, line: i.line,
          })),
        });
      } catch (e: any) {
        console.error('[invoice-build/get]', e);
        return res.status(500).json({ error: e.message || 'Failed to load invoice build' });
      }
    });

  app.post('/api/projects/:projectId/invoice-build/select',
    requireFinance, requireProjectAccess, async (req: any, res: any) => {
      try {
        const projectId = String(req.params.projectId || '').trim();
        const ids: string[] = Array.isArray(req.body?.apInvoiceIds)
          ? [...new Set<string>(req.body.apInvoiceIds.map((x: any) => String(x)))] : [];
        const b = await loadBuild(db, projectId);
        if (b.period.status !== 'open') {
          return res.status(409).json({ error: 'Build is closed — it already submitted' });
        }
        const byId = new Map(b.items.map((i) => [i.id, i]));
        const bad = ids.filter((id) => !byId.get(id)?.eligible);
        if (bad.length) {
          return res.status(422).json({
            error: 'Some sub invoices are not eligible yet',
            blocked: bad.map((id) => ({ id, reasons: byId.get(id)?.reasons || ['not_found'] })),
          });
        }
        const patch: Record<string, any> = {
          invoiceIds: ids,
          updatedAt: FieldValue.serverTimestamp(),
        };
        if (req.body?.feePct !== undefined) {
          const fee = req.body.feePct;
          if (typeof fee !== 'number') return res.status(400).json({ error: 'feePct must be a number' });
          if (!Number.isFinite(fee) || fee < 0 || fee > 100) {
            return res.status(400).json({ error: 'feePct must be 0..100' });
          }
          patch.builderFeePct = fee;
        }
        if (req.body?.adminCents !== undefined) {
          const a = req.body.adminCents;
          if (!Number.isSafeInteger(a) || a < 0) {
            return res.status(400).json({ error: 'adminCents must be a non-negative integer' });
          }
          patch.builderAdminCents = a;
        }
        const lines = ids.map((id) => byId.get(id)!.line!);
        const totals = builderTotals(lines,
          patch.builderFeePct ?? resolveFeePct(b.project, b.period),
          patch.builderAdminCents ?? resolveAdminCents(b.project, b.period));
        patch.totalInvoices = totals.subtotalCents / 100;
        await b.ref.update(patch);
        return res.json({ ok: true, periodId: b.ref.id, totals });
      } catch (e: any) {
        console.error('[invoice-build/select]', e);
        return res.status(500).json({ error: e.message || 'Failed to update build' });
      }
    });

  app.post('/api/projects/:projectId/invoice-build/submit',
    requireFinance, requireProjectAccess, async (req: any, res: any) => {
      try {
        const projectId = String(req.params.projectId || '').trim();
        const b = await loadBuild(db, projectId);
        if (req.body?.feePct !== undefined && typeof req.body.feePct !== 'number') {
          return res.status(400).json({ error: 'feePct must be a number' });
        }
        if (req.body?.adminCents !== undefined && !Number.isSafeInteger(req.body.adminCents)) {
          return res.status(400).json({ error: 'adminCents must be an integer' });
        }
        const fee = req.body?.feePct !== undefined ? req.body.feePct : null;
        const adminC = req.body?.adminCents !== undefined ? req.body.adminCents : null;
        const out = await submitInvoiceBuild(db, projectId, b.ref.id,
          req.user?.uid || '', fee, adminC);
        if (!out.ok) return res.status(422).json({ error: out.error, code: out.code });
        return res.json({ ok: true, invoiceId: out.invoiceId, totals: out.totals, code: out.code || null });
      } catch (e: any) {
        console.error('[invoice-build/submit]', e);
        return res.status(500).json({ error: e.message || 'Failed to submit invoice' });
      }
    });
}
