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
// Stamps are written BEFORE the file is sent: if the download dies,
// the records read as exported and the recovery path is an explicit
// includeAlreadyExported re-export — the opposite order could hand
// out the same rows twice with no trace. A short-lived lock doc
// (qbExports/_lock) keeps two simultaneous exports from both reading
// "not yet exported" and double-exporting; it expires after 2
// minutes so a crashed export cannot wedge the feature.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { requireFinance } from '../middleware/rbac';
import {
  buildQbExport,
  renderQbCsv,
  renderQbIif,
  type QbExportInput,
  type QbExportResult,
} from './oneWayExport';

async function loadExportInput(
  db: admin.firestore.Firestore,
  includeAlreadyExported: boolean,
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
  return {
    projects: projectsSnap.docs.map((d) => ({ id: d.id, name: d.data()?.name })),
    apInvoices: apSnap.docs.map((d) => ({ id: d.id, data: d.data() })),
    expenses: expensesSnap.docs.flatMap((d) => {
      const s = segs(d.ref.path);
      return s.length === 4 && s[0] === 'projects' && s[2] === 'expenses'
        ? [{ id: d.id, projectId: s[1], data: d.data() }] : [];
    }),
    clientInvoices: invoicesSnap.docs.flatMap((d) => {
      const s = segs(d.ref.path);
      return s.length === 4 && s[0] === 'projects' && s[2] === 'clientInvoices'
        ? [{ id: d.id, projectId: s[1], data: d.data() }] : [];
    }),
    clientPayments: paymentsSnap.docs.flatMap((d) => {
      const s = segs(d.ref.path);
      return s.length === 6 && s[0] === 'projects' && s[2] === 'clientInvoices'
        && s[4] === 'payments'
        ? [{ id: d.id, projectId: s[1], invoiceId: s[3], data: d.data() }] : [];
    }),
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

const LOCK_TTL_MS = 2 * 60 * 1000;

async function acquireExportLock(
  db: admin.firestore.Firestore,
  uid: string,
): Promise<boolean> {
  const ref = db.collection('qbExports').doc('_lock');
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const heldUntil = snap.exists ? Number(snap.data()?.heldUntilMs || 0) : 0;
    if (heldUntil > Date.now()) return false;
    tx.set(ref, { heldByUid: uid, heldUntilMs: Date.now() + LOCK_TTL_MS });
    return true;
  });
}

async function releaseExportLock(db: admin.firestore.Firestore): Promise<void> {
  try {
    await db.collection('qbExports').doc('_lock').delete();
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
      const result = buildQbExport(await loadExportInput(db, include));
      res.json({ includeAlreadyExported: include, ...summarize(result) });
    } catch (err: any) {
      console.error('[qb-export/preview] error:', err);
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
    let locked = false;
    try {
      locked = await acquireExportLock(db, uid);
      if (!locked) {
        res.status(409).json({
          error: 'Another QuickBooks export is in progress. Try again in a minute.',
        });
        return;
      }
      const result = buildQbExport(await loadExportInput(db, include));
      const batchId = `qbexp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const exportedAt = admin.firestore.FieldValue.serverTimestamp();

      // Stamp exactly the docs in the file, chunked under the
      // 500-write batch limit. One doc can carry two stamps (bill +
      // bill payment) — merge them into one write per doc.
      const stampsByPath = new Map<string, Record<string, any>>();
      for (const row of result.rows) {
        const key = row.sourcePath.join('/');
        const patch = stampsByPath.get(key) || {};
        patch[row.stampField] = exportedAt;
        patch.qbExportBatchId = batchId;
        stampsByPath.set(key, patch);
      }
      const stampEntries = [...stampsByPath.entries()];
      for (let i = 0; i < stampEntries.length; i += 450) {
        const batch = db.batch();
        for (const [path, patch] of stampEntries.slice(i, i + 450)) {
          batch.set(db.doc(path), patch, { merge: true });
        }
        await batch.commit();
      }
      await db.collection('qbExports').doc(batchId).set({
        format,
        includeAlreadyExported: include,
        rowCount: result.rows.length,
        totalsByType: result.totalsByType,
        excludedCount: result.excluded.length,
        exportedByUid: uid || null,
        exportedAt,
      });

      const body = format === 'csv' ? renderQbCsv(result.rows) : renderQbIif(result.rows);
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
        res.status(500).json({ error: 'Failed to build QuickBooks export' });
      }
    } finally {
      if (locked) await releaseExportLock(db);
    }
  });
}
