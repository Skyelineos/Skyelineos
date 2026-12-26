// Backstop trigger for the selection internal split (see
// selectionInternal.ts). Kept in its own module so the pure split/merge
// helpers can be imported by routes/tests without initializing Admin SDK.
//
// ANY writer that puts an internal field on the main selection doc (legacy
// client code, imports, manual console edits) has it moved to
// selections/{id}/internal/data and deleted from the main doc within
// seconds. Idempotent — the cleanup write contains no internal fields, so
// the re-trigger is a no-op and cannot loop.
//
// Transactional (Claude check blocker, Dec 16): re-reads both docs inside
// the transaction and merges stray fields WITHOUT overwriting existing
// internal data (mergeStrayInternalFields), so a stale legacy write can
// never clobber newer bids/sign-off already in internal/data.

import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import {
  hasSelectionInternalFields,
  splitSelectionInternal,
  mergeStrayInternalFields,
  selectionInternalRef,
} from './selectionInternal';

if (!admin.apps.length) admin.initializeApp();
const db = admin.firestore();

export const selectionInternalGuard = onDocumentWritten(
  { document: 'projects/{projectId}/selections/{selectionId}', memory: '512MiB' },
  async (event) => {
    const after = event.data?.after;
    if (!after || !after.exists) return;
    if (!hasSelectionInternalFields(after.data() as Record<string, any>)) return;
    const { projectId, selectionId } = event.params as {
      projectId: string; selectionId: string;
    };
    const internalRef = selectionInternalRef(db, projectId, selectionId);
    await db.runTransaction(async (tx) => {
      const [mainSnap, internalSnap] = await Promise.all([
        tx.get(after.ref), tx.get(internalRef),
      ]);
      if (!mainSnap.exists) return;
      const { internal: stray } = splitSelectionInternal(
        (mainSnap.data() || {}) as Record<string, any>,
      );
      if (Object.keys(stray).length === 0) return; // already cleaned
      const merged = mergeStrayInternalFields(
        internalSnap.exists ? internalSnap.data() : null, stray,
      );
      tx.set(internalRef, {
        ...merged,
        internalMovedAt: FieldValue.serverTimestamp(),
      });
      const deletions: Record<string, any> = {};
      for (const f of Object.keys(stray)) {
        deletions[f] = FieldValue.delete();
      }
      tx.update(after.ref, deletions);
    });
  },
);
