// Backstop trigger for the selection internal split (see
// selectionInternal.ts). Kept in its own module so the pure split/merge
// helpers can be imported by routes/tests without initializing Admin SDK.
//
// ANY writer that puts an internal field on the main selection doc (legacy
// client code, imports, manual console edits) has it moved to
// selections/{id}/internal/data and deleted from the main doc within
// seconds. Idempotent — the cleanup write contains no internal fields, so
// the re-trigger is a no-op and cannot loop.

import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import * as admin from 'firebase-admin';
import {
  hasSelectionInternalFields,
  splitSelectionInternal,
  selectionInternalRef,
} from './selectionInternal';

if (!admin.apps.length) admin.initializeApp();
const db = admin.firestore();

export const selectionInternalGuard = onDocumentWritten(
  'projects/{projectId}/selections/{selectionId}',
  async (event) => {
    const after = event.data?.after;
    if (!after || !after.exists) return;
    const data = (after.data() || {}) as Record<string, any>;
    if (!hasSelectionInternalFields(data)) return;
    const { projectId, selectionId } = event.params as {
      projectId: string; selectionId: string;
    };
    const { internal } = splitSelectionInternal(data);
    const batch = db.batch();
    batch.set(
      selectionInternalRef(db, projectId, selectionId),
      { ...internal, internalMovedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true },
    );
    const deletions: Record<string, any> = {};
    for (const f of Object.keys(internal)) {
      deletions[f] = admin.firestore.FieldValue.delete();
    }
    batch.update(after.ref, deletions);
    await batch.commit();
  },
);
