// 12-week cashflow forecast route — read-only.
//
//   GET /api/financial/cashflow-forecast?weeks=12&openingBalanceCents=
//       Scheduled inflows (client-invoice + legacy-draw balances due)
//       vs outflows (AP balances due) in 7-day buckets from today.
//       openingBalanceCents is optional; without it cumulative cash
//       is null (unknown), never assumed from a $0 bank balance.
//
// Finance-gated (admin/gc via requireFinance), same line as cash-wip
// and the cost ledger. Math + honesty rules: cashflowForecast.ts.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { requireFinance } from '../middleware/rbac';
import { todayYmd } from '../payments/clientInvoice';
import { computeCashflowForecast } from './cashflowForecast';
import { financialOrgScope, financialRowInOrg, requestedOrgIdFromReq, TenantAuthError } from '../lib/tenantAuth';

export function registerCashflowForecastRoutes(
  app: Express,
  db: admin.firestore.Firestore,
): void {
  app.get('/api/financial/cashflow-forecast', requireFinance, async (req: any, res: any) => {
    try {
      const [invoicesSnap, drawsSnap, apSnap] = await Promise.all([
        db.collectionGroup('clientInvoices').get(),
        db.collectionGroup('drawPeriods').get(),
        db.collection('ap_invoices').get(),
      ]);
      // id/projectId AFTER the spread, only projects/{id}/… docs —
      // same attribution guard as /api/financial/cash-wip.
      const withProjectId = (d: any) => ({
        ...d.data(),
        id: d.id,
        projectId: d.ref.parent.parent?.id || '',
      });
      const underProjects = (d: any) => d.ref.path.startsWith('projects/');
      const weeksRaw = parseInt(String(req.query?.weeks ?? '12'), 10);
      const openingRaw = req.query?.openingBalanceCents;
      const opening = openingRaw === undefined || openingRaw === ''
        ? null
        : Number(openingRaw);
      if (opening !== null && !Number.isFinite(opening)) {
        res.status(400).json({ error: 'openingBalanceCents must be a number of cents' });
        return;
      }
      const scope = await financialOrgScope(db as any, req.user.uid, requestedOrgIdFromReq(req));
      const inOrg = (r: any) => financialRowInOrg(r, scope.orgId, scope.projectOrgById);
      res.json(computeCashflowForecast({
        clientInvoices: invoicesSnap.docs.filter(underProjects).map(withProjectId).filter(inOrg),
        drawPeriods: drawsSnap.docs.filter(underProjects).map(withProjectId).filter(inOrg),
        apInvoices: apSnap.docs.map((d) => ({ ...d.data(), id: d.id })).filter(inOrg),
        today: todayYmd(),
        weeks: Number.isFinite(weeksRaw) ? weeksRaw : 12,
        openingBalanceCents: opening,
      }));
    } catch (err: any) {
      console.error('[financial/cashflow-forecast] error:', err);
      if (err instanceof TenantAuthError) { res.status(403).json({ error: err.message }); return; }
      res.status(500).json({ error: 'Failed to build cashflow forecast' });
    }
  });
}
