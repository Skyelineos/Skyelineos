// One-way QuickBooks export routes — credential-free file export.
//
//   GET  /api/financial/qb-export/preview?includeAlreadyExported=1
//        Counts + totals + exclusions, no file, no stamps.
//   POST /api/financial/qb-export  { format: 'csv'|'iif',
//        includeAlreadyExported?: boolean }
//        Downloads the file and stamps every exported source doc
//        (qbExportedAt / qbPaymentExportedAt + qbExportBatchId), and
//        records the batch in qbExports/{batchId}.
//
// Finance-gated (admin/gc via requireFinance): the file is the whole
// company's bills, invoices, and payments. Registered after the /api
// auth gate in index.ts, beside registerCostLedgerRoutes.
//
// Order of writes (Claude check): batch doc first as 'pending' with
// the file content stored when it fits, then stamps, then batch
// 'complete', then the file is sent. A failure anywhere leaves a
// batch record to re-download from
// (GET /api/financial/qb-export/batches/:batchId/download) instead of
// stamped-but-lost rows; the opposite order could hand out the same
// rows twice with no trace. A lock doc (qbExports/_lock) with an
// owner token keeps two simultaneous exports from both reading "not
// yet exported"; ownership is re-verified before each stamp chunk
// and only the owner releases it. It expires after 5 minutes so a
// crashed export cannot wedge the feature.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { requireFinance } from '../middleware/rbac';
import {
  buildQbExport,
  renderQbCsv,
  renderQbIif,
  type QbExportInput,
  type QbExportResult,
} from './oneWayExport';
import { financialOrgScope, financialRowInOrg, filterDocsForOrg, resolveCallerOrgId, requestedOrgIdFromReq, TenantAuthError } from '../lib/tenantAuth';

async function loadExportInput(
  db: admin.firestore.Firestore,
  includeAlreadyExported: boolean,
  uid: string,
  requestedOrgId?: unknown,
): Promise<QbExportInput> {
  const [projectsSnap, apSnap, expensesSnap, invoicesSnap, paymentsSnap] =
    await Promise.all([
      db.collection('projects').get(),
      db.collection('ap_invoices').get(),
      db.collectionGroup('expenses').get(),
      db.collectionGroup('clientInvoices').get(),
      db.collectionGroup('payments').get(),
    ]);
  // Only projects/{id}/… paths belong in the export — a same-named
  // subcollection elsewhere must not leak money into the books.
  const segs = (path: string) => path.split('/');
  const scope = await financialOrgScope(db as any, uid, requestedOrgId);
  const inOrg = (r: any) => financialRowInOrg(r, scope.orgId, scope.projectOrgById);
  const projectRows = projectsSnap.docs.map((d) => ({ id: d.id, name: d.data()?.name, orgId: d.data()?.orgId }));
  return {
    projects: filterDocsForOrg(projectRows, scope.orgId),
    apInvoices: apSnap.docs.map((d) => ({ id: d.id, data: d.data() })).filter(inOrg),
    expenses: expensesSnap.docs.flatMap((d) => {
      const s = segs(d.ref.path);
      return s.length === 4 && s[0] === 'projects' && s[2] === 'expenses'
        ? [{ id: d.id, projectId: s[1], data: d.data() }] : [];
    }).filter(inOrg),
    clientInvoices: invoicesSnap.docs.flatMap((d) => {
      const s = segs(d.ref.path);
      return s.length === 4 && s[0] === 'projects' && s[2] === 'clientInvoices'
        ? [{ id: d.id, projectId: s[1], data: d.data() }] : [];
    }).filter(inOrg),
    clientPayments: paymentsSnap.docs.flatMap((d) => {
      const s = segs(d.ref.path);
      return s.length === 6 && s[0] === 'projects' && s[2] === 'clientInvoices'
        && s[4] === 'payments'
        ? [{ id: d.id, projectId: s[1], invoiceId: s[3], data: d.data() }] : [];
    }).filter(inOrg),
    includeAlreadyExported,
  };
}

function summarize(result: QbExportResult) {
  const excludedByReason: Record<string, number> = {};
  for (const e of result.excluded) {
    excludedByReason[e.reason] = (excludedByReason[e.reason] || 0) + 1;
  }
  return {
    rowCount: result.rows.length,
    totalsByType: result.totalsByType,
    excludedCount: result.excluded.length,
    excludedByReason,
    excluded: result.excluded.slice(0, 200),
    excludedTruncated: result.excluded.length > 200,
  };
}

const LOCK_TTL_MS = 5 * 60 * 1000;

async function acquireExportLock(
  db: admin.firestore.Firestore,
  uid: string,
): Promise<string | null> {
  const ref = db.collection('qbExports').doc('_lock');
  const token = `${uid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const acquired = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const heldUntil = snap.exists ? Number(snap.data()?.heldUntilMs || 0) : 0;
    if (heldUntil > Date.now()) return false;
    tx.set(ref, { heldByUid: uid, token, heldUntilMs: Date.now() + LOCK_TTL_MS });
    return true;
  });
  return acquired ? token : null;
}

async function verifyExportLock(
  db: admin.firestore.Firestore,
  token: string,
): Promise<boolean> {
  const snap = await db.collection('qbExports').doc('_lock').get();
  return snap.exists && snap.data()?.token === token
    && Number(snap.data()?.heldUntilMs || 0) > Date.now();
}

async function releaseExportLock(
  db: admin.firestore.Firestore,
  token: string,
): Promise<void> {
  try {
    const ref = db.collection('qbExports').doc('_lock');
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      // Only the owner releases — never free someone else's lock.
      if (snap.exists && snap.data()?.token === token) tx.delete(ref);
    });
  } catch (err: any) {
    console.error('[qb-export] lock release failed (expires on its own):', err?.message || err);
  }
}

export function registerQbExportRoutes(
  app: Express,
  db: admin.firestore.Firestore,
): void {
  app.get('/api/financial/qb-export/preview', requireFinance, async (req: any, res: any) => {
    try {
      const include = String(req.query?.includeAlreadyExported || '') === '1';
      const result = buildQbExport(await loadExportInput(db, include, req.user.uid, requestedOrgIdFromReq(req)));
      res.json({ includeAlreadyExported: include, ...summarize(result) });
    } catch (err: any) {
      console.error('[qb-export/preview] error:', err);
      if (err instanceof TenantAuthError) { res.status(403).json({ error: err.message }); return; }
      res.status(500).json({ error: 'Failed to build QuickBooks export preview' });
    }
  });

  app.post('/api/financial/qb-export', requireFinance, async (req: any, res: any) => {
    const format = String(req.body?.format || 'csv').toLowerCase();
    if (format !== 'csv' && format !== 'iif') {
      res.status(400).json({ error: "format must be 'csv' or 'iif'" });
      return;
    }
    const include = req.body?.includeAlreadyExported === true;
    const uid = String(req.user?.uid || '');
    let lockToken: string | null = null;
    try {
      lockToken = await acquireExportLock(db, uid);
      if (!lockToken) {
        res.status(409).json({
          error: 'Another QuickBooks export is in progress. Try again in a minute.',
        });
        return;
      }
      const result = buildQbExport(await loadExportInput(db, include, uid, requestedOrgIdFromReq(req)));
      const batchOrgId = await resolveCallerOrgId(db as any, uid, requestedOrgIdFromReq(req));
      const batchId = `qbexp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const exportedAt = FieldValue.serverTimestamp();
      const body = format === 'csv' ? renderQbCsv(result.rows) : renderQbIif(result.rows);
      // Batch first, pending, with content stored for re-download
      // when it fits comfortably in a Firestore doc (< ~900KB).
      await db.collection('qbExports').doc(batchId).set({
        status: 'pending',
        format,
        includeAlreadyExported: include,
        rowCount: result.rows.length,
        totalsByType: result.totalsByType,
        excludedCount: result.excluded.length,
        refNumbers: result.rows.map((r) => r.refNumber).slice(0, 1000),
        content: Buffer.byteLength(body, 'utf8') < 900_000 ? body : null,
        exportedByUid: uid || null,
        ...(batchOrgId ? { orgId: batchOrgId } : {}),
        exportedAt,
      });

      // Stamp exactly the docs in the file, chunked under the
      // 500-write batch limit. One doc can carry two stamps (bill +
      // bill payment) — merge them into one write per doc.
      const stampsByPath = new Map<string, Record<string, any>>();
      for (const row of result.rows) {
        const key = row.sourcePath.join('/');
        const patch = stampsByPath.get(key) || {};
        patch[row.stampField] = exportedAt;
        patch.qbExportBatchId = batchId;
        Object.assign(patch, row.stampPatch || {});
        stampsByPath.set(key, patch);
      }
      const stampEntries = [...stampsByPath.entries()];
      for (let i = 0; i < stampEntries.length; i += 450) {
        if (!(await verifyExportLock(db, lockToken))) {
          throw new Error('Export lock lost mid-export; batch left pending for re-download');
        }
        const chunk = stampEntries.slice(i, i + 450);
        const batch = db.batch();
        // update(), not set-merge: a source doc deleted since load
        // must not be resurrected as a ghost stamp-only doc.
        for (const [path, patch] of chunk) batch.update(db.doc(path), patch);
        try {
          await batch.commit();
        } catch (err: any) {
          if (err?.code !== 5) throw err; // NOT_FOUND: fall back per-doc
          for (const [path, patch] of chunk) {
            try { await db.doc(path).update(patch); }
            catch (e: any) { if (e?.code !== 5) throw e; }
          }
        }
      }
      await db.collection('qbExports').doc(batchId).update({ status: 'complete' });

      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader(
        'Content-Type',
        format === 'csv' ? 'text/csv; charset=utf-8' : 'text/plain; charset=utf-8',
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="skyelineos-quickbooks-${stamp}.${format}"`,
      );
      res.setHeader('X-Qb-Export-Batch', batchId);
      res.setHeader('X-Qb-Export-Rows', String(result.rows.length));
      res.send(body);
    } catch (err: any) {
      console.error('[qb-export] error:', err);
      if (!res.headersSent) {
        if (err instanceof TenantAuthError) { res.status(403).json({ error: err.message }); return; }
        res.status(500).json({ error: 'Failed to build QuickBooks export' });
      }
    } finally {
      if (lockToken) await releaseExportLock(db, lockToken);
    }
  });

  // Re-download a previous export's file (e.g. the original download
  // died after stamping). Finance-gated like the export itself.
  app.get(
    '/api/financial/qb-export/batches/:batchId/download',
    requireFinance,
    async (req: any, res: any) => {
      try {
        const batchId = String(req.params.batchId || '');
        if (!/^qbexp-[a-z0-9-]+$/.test(batchId)) {
          res.status(400).json({ error: 'Invalid batch id' });
          return;
        }
        const snap = await db.collection('qbExports').doc(batchId).get();
        if (!snap.exists) {
          res.status(404).json({ error: 'Export batch not found' });
          return;
        }
        const data = snap.data() || {};
        if (typeof data.content !== 'string') {
          res.status(410).json({
            error: 'This export was too large to store. Re-export with includeAlreadyExported.',
          });
          return;
        }
        const format = data.format === 'iif' ? 'iif' : 'csv';
        res.setHeader(
          'Content-Type',
          format === 'csv' ? 'text/csv; charset=utf-8' : 'text/plain; charset=utf-8',
        );
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="skyelineos-quickbooks-${batchId}.${format}"`,
        );
        res.send(data.content);
      } catch (err: any) {
        console.error('[qb-export/redownload] error:', err);
        res.status(500).json({ error: 'Failed to load export batch' });
      }
    },
  );
}
