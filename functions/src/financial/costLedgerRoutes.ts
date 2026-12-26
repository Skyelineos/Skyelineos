// Cost ledger routes — read-only register over existing collections.
//
//   GET /api/financial/cost-ledger
//       All jobs: per-project totals + unassigned AP bucket + grand totals.
//       ?projectId=<id> narrows to one job. ?includeEntries=0 for totals
//       only; entries are capped (?limit=, default 500, max 2000) while
//       totals always cover every record.
//   GET /api/projects/:projectId/cost-ledger
//       One job's ledger + its entries.
//
// Finance-gated (admin/gc via requireFinance): the register shows sub
// costs and margins, so PM/client/sub/designer never see it — same line
// as the rest of company finance (middleware/rbac.ts, D-001). gc is
// company-wide for finance (requireFinance is the global-finance gate),
// so the all-jobs list and ?projectId= need no per-project check; the
// per-project route still runs requireProjectAccess for consistency
// with its sibling project routes. Registered after the /api auth gate
// in index.ts, like registerApRoutes beside it. No writes,
// no migration: ap_invoices + projects/{id}/expenses +
// projects/{id}/clientInvoices are read as they are. See costLedger.ts
// for the aggregation semantics (AP/expense dedupe, pending-review and
// unknown-amount handling, jobName join).

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { requireFinance } from '../middleware/rbac';
import { requireProjectAccess } from '../middleware/requireProjectAccess';
import { todayYmd } from '../payments/clientInvoice';
import { buildCostLedger, type CostLedger } from './costLedger';
import { financialOrgScope, financialRowInOrg, filterDocsForOrg, requestedOrgIdFromReq, TenantAuthError } from '../lib/tenantAuth';

async function loadLedger(db: admin.firestore.Firestore, uid: string, requestedOrgId?: unknown): Promise<CostLedger> {
  const [projectsSnap, apSnap, expensesSnap, clientInvoicesSnap] =
    await Promise.all([
      db.collection('projects').get(),
      db.collection('ap_invoices').get(),
      db.collectionGroup('expenses').get(),
      db.collectionGroup('clientInvoices').get(),
    ]);

  // Only projects/{id}/<sub>/{doc} paths belong in the register — a
  // same-named subcollection elsewhere must not leak money into a job.
  const underProject = (path: string, sub: string): string | null => {
    const segs = path.split('/');
    return segs.length === 4 && segs[0] === 'projects' && segs[2] === sub
      ? segs[1]
      : null;
  };

  const scope = await financialOrgScope(db as any, uid, requestedOrgId);
  const inOrg = (r: any) => financialRowInOrg(r, scope.orgId, scope.projectOrgById);
  const projectRows = projectsSnap.docs.map((d) => ({ id: d.id, name: d.data()?.name, orgId: d.data()?.orgId }));
  return buildCostLedger({
    projects: filterDocsForOrg(projectRows, scope.orgId),
    apInvoices: apSnap.docs.map((d) => ({ id: d.id, data: d.data() })).filter(inOrg),
    expenses: expensesSnap.docs.flatMap((d) => {
      const projectId = underProject(d.ref.path, 'expenses');
      return projectId ? [{ id: d.id, projectId, data: d.data() }] : [];
    }).filter(inOrg),
    clientInvoices: clientInvoicesSnap.docs.flatMap((d) => {
      const projectId = underProject(d.ref.path, 'clientInvoices');
      return projectId ? [{ id: d.id, projectId, data: d.data() }] : [];
    }).filter(inOrg),
    today: todayYmd(),
  });
}

function entryPage(req: any, entries: CostLedger['entries']) {
  const include = String(req.query?.includeEntries ?? '1') !== '0';
  const limit = Math.min(
    2000,
    Math.max(1, parseInt(String(req.query?.limit ?? '500'), 10) || 500),
  );
  return {
    entries: include ? entries.slice(0, limit) : [],
    entryTotal: entries.length,
    entriesTruncated: include && entries.length > limit,
  };
}

export function registerCostLedgerRoutes(
  app: Express,
  db: admin.firestore.Firestore,
): void {
  app.get('/api/financial/cost-ledger', requireFinance, async (req: any, res: any) => {
    try {
      const ledger = await loadLedger(db, req.user.uid, requestedOrgIdFromReq(req));
      const projectId = String(req.query?.projectId || '').trim();
      if (projectId) {
        const project = ledger.projects.find((p) => p.projectId === projectId);
        if (!project) {
          res.status(404).json({ error: 'Project not found' });
          return;
        }
        const entries = ledger.entries.filter((e) => e.projectId === projectId);
        res.json({
          generatedAt: ledger.generatedAt,
          project,
          ...entryPage(req, entries),
        });
        return;
      }
      res.json({
        generatedAt: ledger.generatedAt,
        projects: ledger.projects,
        unassigned: ledger.unassigned,
        totals: ledger.totals,
        ...entryPage(req, ledger.entries),
      });
    } catch (err: any) {
      console.error('[cost-ledger] error:', err);
      if (err instanceof TenantAuthError) { res.status(403).json({ error: err.message }); return; }
      res.status(500).json({ error: 'Failed to build cost ledger' });
    }
  });

  app.get(
    '/api/projects/:projectId/cost-ledger',
    requireFinance,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const projectId = String(req.params.projectId || '').trim();
        const ledger = await loadLedger(db, req.user.uid, requestedOrgIdFromReq(req));
        const project = ledger.projects.find((p) => p.projectId === projectId);
        if (!project) {
          res.status(404).json({ error: 'Project not found' });
          return;
        }
        const entries = ledger.entries.filter((e) => e.projectId === projectId);
        res.json({
          generatedAt: ledger.generatedAt,
          project,
          ...entryPage(req, entries),
        });
      } catch (err: any) {
        console.error('[cost-ledger/project] error:', err);
        if (err instanceof TenantAuthError) { res.status(403).json({ error: err.message }); return; }
      res.status(500).json({ error: 'Failed to build cost ledger' });
      }
    },
  );
}
