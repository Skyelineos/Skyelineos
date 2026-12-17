// One-shot migration: move internal/vendor fields off every existing
// selection main doc into selections/{id}/internal/data (see
// selectionInternal.ts). The guard trigger only cleans a doc when it is
// next written; this sweep cleans the ones already sitting in prod.
//
// Runs on a 5-minute schedule, writes a marker doc to
// _admin/selectionInternalMigration after a clean run, and exits early
// thereafter (same pattern as oneShotPhaseMigration — scheduled, not
// callable, because org policy blocks the public invoker grant).
// Per-doc transaction with mergeStrayInternalFields: never overwrites
// existing internal data. Idempotent; safe to leave deployed (marker
// short-circuits), remove in a later cleanup once the marker is clean.

import { onSchedule } from 'firebase-functions/v2/scheduler';
import * as admin from 'firebase-admin';
import {
  hasSelectionInternalFields,
  splitSelectionInternal,
  mergeStrayInternalFields,
  selectionInternalRef,
} from './selectionInternal';

if (!admin.apps.length) admin.initializeApp();
const db = admin.firestore();

export const oneShotSelectionInternalMigration = onSchedule(
  {
    schedule: 'every 5 minutes',
    timeZone: 'America/Denver',
  },
  async () => {
    const markerRef = db.collection('_admin').doc('selectionInternalMigration');
    const marker = await markerRef.get();
    if (marker.exists) {
      const m = marker.data() as any;
      if (m.completed === true && (m.errors ?? 0) === 0) return;
    }

    console.log('[selectionInternalMigration] starting…');
    const projects = await db.collection('projects').get();
    let scanned = 0;
    let moved = 0;
    let errors = 0;

    for (const proj of projects.docs) {
      const sels = await proj.ref.collection('selections').get();
      for (const sel of sels.docs) {
        scanned += 1;
        if (!hasSelectionInternalFields(sel.data() as Record<string, any>)) continue;
        try {
          const internalRef = selectionInternalRef(db, proj.id, sel.id);
          await db.runTransaction(async (tx) => {
            const [mainSnap, internalSnap] = await Promise.all([
              tx.get(sel.ref), tx.get(internalRef),
            ]);
            if (!mainSnap.exists) return;
            const { internal: stray } = splitSelectionInternal(
              (mainSnap.data() || {}) as Record<string, any>,
            );
            if (Object.keys(stray).length === 0) return;
            const merged = mergeStrayInternalFields(
              internalSnap.exists ? internalSnap.data() : null, stray,
            );
            tx.set(internalRef, {
              ...merged,
              internalMovedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
            const deletions: Record<string, any> = {};
            for (const f of Object.keys(stray)) {
              deletions[f] = admin.firestore.FieldValue.delete();
            }
            tx.update(sel.ref, deletions);
          });
          moved += 1;
        } catch (e) {
          console.error('[selectionInternalMigration] failed for', proj.id, sel.id, e);
          errors += 1;
        }
      }
    }

    await markerRef.set({
      completed: errors === 0,
      completedAt: admin.firestore.FieldValue.serverTimestamp(),
      scanned,
      moved,
      errors,
    });
    console.log(
      `[selectionInternalMigration] done — scanned=${scanned} moved=${moved} errors=${errors}`,
    );
  },
);
