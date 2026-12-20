#!/usr/bin/env node
/**
 * Migrate selection internal/vendor fields off the client-readable main doc
 * into projects/{pid}/selections/{sid}/internal/data (staff/designer only).
 *
 * Fields moved: bids, actualCost, costSignoff, gcApprovedAt,
 * gcApprovedBy, preferredVendorIds, acceptedBidId, linkedEstimateId,
 * linkedEstimateLineId, seededBy, approvedByEmail.
 * (Keep in sync with functions/src/projects/selectionInternal.ts.)
 *
 * Idempotent: docs with no internal fields on the main doc are skipped.
 * On --apply, a JSON backup of every moved field set is written BEFORE any
 * write (path printed; default ./selection-internal-backup-<ts>.json —
 * contains vendor emails, do not commit it).
 *
 * Auth: Application Default Credentials (gcloud auth application-default
 * login, or GOOGLE_APPLICATION_CREDENTIALS).
 *
 * Usage:
 *   node scripts/migrate-selection-internal.mjs                 # dry-run
 *   node scripts/migrate-selection-internal.mjs --apply --confirm-prod
 */
import admin from 'firebase-admin';
import { writeFileSync } from 'node:fs';

const APPLY = process.argv.includes('--apply');
const CONFIRM_PROD = process.argv.includes('--confirm-prod');
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'skyelineos';
const INTERNAL_FIELDS = [
  'bids', 'actualCost', 'costSignoff', 'gcApprovedAt',
  'gcApprovedBy', 'preferredVendorIds', 'acceptedBidId', 'linkedEstimateId',
  'linkedEstimateLineId', 'seededBy', 'approvedByEmail',
];

if (APPLY && PROJECT_ID === 'skyelineos' && !CONFIRM_PROD) {
  console.error('Refusing to apply against prod without --confirm-prod.');
  process.exit(1);
}

admin.initializeApp({ projectId: PROJECT_ID });
const db = admin.firestore();

const projects = await db.collection('projects').get();
const moves = [];
for (const proj of projects.docs) {
  const sels = await proj.ref.collection('selections').get();
  for (const sel of sels.docs) {
    const data = sel.data() || {};
    const internal = {};
    for (const f of INTERNAL_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(data, f)) internal[f] = data[f];
    }
    if (Object.keys(internal).length > 0) {
      moves.push({ projectId: proj.id, selectionId: sel.id, internal });
    }
  }
}

console.log(
  `${APPLY ? 'APPLY' : 'DRY-RUN'} project=${PROJECT_ID}: ` +
  `${moves.length} selection doc(s) carry internal fields on the main doc.`,
);
for (const m of moves) {
  console.log(`  projects/${m.projectId}/selections/${m.selectionId}: ${Object.keys(m.internal).join(', ')}`);
}
if (!APPLY || moves.length === 0) process.exit(0);

const backupPath = `./selection-internal-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
writeFileSync(backupPath, JSON.stringify(moves, null, 2));
console.log(`Backup written: ${backupPath}`);

let done = 0;
for (const m of moves) {
  const selRef = db.doc(`projects/${m.projectId}/selections/${m.selectionId}`);
  const internalRef = selRef.collection('internal').doc('data');
  // Per-doc transaction, re-reading both docs: never overwrite internal
  // data written after the scan, never delete a main-doc value that
  // changed after the scan without moving its current value.
  await db.runTransaction(async (tx) => {
    const [mainSnap, internalSnap] = await Promise.all([tx.get(selRef), tx.get(internalRef)]);
    if (!mainSnap.exists) return;
    const data = mainSnap.data() || {};
    const stray = {};
    for (const f of INTERNAL_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(data, f)) stray[f] = data[f];
    }
    if (Object.keys(stray).length === 0) return;
    const existing = internalSnap.exists ? (internalSnap.data() || {}) : {};
    const merged = { ...existing };
    for (const [k, v] of Object.entries(stray)) {
      if (k === 'bids' && Array.isArray(v)) {
        const current = Array.isArray(existing.bids) ? existing.bids : [];
        const ids = new Set(current.map((b) => b?.id).filter(Boolean));
        merged.bids = [...current, ...v.filter((b) => !b?.id || !ids.has(b.id))];
      } else if (!Object.prototype.hasOwnProperty.call(existing, k) || existing[k] == null) {
        merged[k] = v;
      }
    }
    tx.set(internalRef, {
      ...merged,
      internalMovedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    const deletions = {};
    for (const f of Object.keys(stray)) deletions[f] = admin.firestore.FieldValue.delete();
    tx.update(selRef, deletions);
  });
  done += 1;
}
console.log(`Moved internal fields for ${done} selection doc(s).`);
