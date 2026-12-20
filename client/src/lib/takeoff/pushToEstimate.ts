// Takeoff "Push to Estimate" — the real write (UX audit P0-10, Dec 17 2026).
// Previously ProjectTakeoff toasted "Pushed to estimate" and wrote nothing.
//
// Target: the project's most recently updated estimate that is still open
// for editing (not accepted/rejected). If the project has none, a new draft
// estimate is created so the quantities land somewhere real and reviewable.
// Lines merge by measurement id, so pushing twice updates, never duplicates.

import {
  addDoc,
  collection,
  doc,
  getDocs,
  query,
  serverTimestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import { db } from '@/lib/firebase';
import {
  mergeTakeoffLines,
  takeoffItemsToEstimateLines,
  type TakeoffPushItem,
} from './pushToEstimateLines';

export interface PushToEstimateResult {
  estimateId: string;
  estimateTitle: string;
  createdEstimate: boolean;
  added: number;
  updated: number;
}

const CLOSED_STATUSES = new Set(['accepted', 'rejected']);

function updatedMillis(data: any): number {
  const v = data?.updatedAt ?? data?.createdAt;
  if (!v) return 0;
  if (typeof v.toMillis === 'function') return v.toMillis();
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? 0 : t;
}

export async function pushTakeoffToEstimate(input: {
  projectId: string;
  projectName?: string;
  items: TakeoffPushItem[];
  actorUid?: string;
}): Promise<PushToEstimateResult> {
  const lines = takeoffItemsToEstimateLines(input.items);
  if (lines.length === 0) {
    throw new Error('No measurements to push.');
  }

  const snap = await getDocs(
    query(collection(db, 'estimates'), where('projectId', '==', input.projectId)),
  );
  const open = snap.docs
    .map((d) => ({ id: d.id, data: d.data() as any }))
    .filter((e) => !CLOSED_STATUSES.has(String(e.data.status || 'draft')))
    .sort((a, b) => updatedMillis(b.data) - updatedMillis(a.data));

  if (open.length === 0) {
    const title = `Takeoff — ${input.projectName || 'Project'}`;
    const ref = await addDoc(collection(db, 'estimates'), {
      title,
      projectId: input.projectId,
      projectName: input.projectName || '',
      status: 'draft',
      lineItems: lines,
      source: 'takeoff',
      createdBy: input.actorUid || 'unknown',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return {
      estimateId: ref.id,
      estimateTitle: title,
      createdEstimate: true,
      added: lines.length,
      updated: 0,
    };
  }

  const target = open[0];
  const existing = Array.isArray(target.data.lineItems) ? target.data.lineItems : [];
  const merged = mergeTakeoffLines(existing, lines);
  await updateDoc(doc(db, 'estimates', target.id), {
    lineItems: merged.lineItems,
    updatedAt: serverTimestamp(),
    lastTakeoffPushAt: serverTimestamp(),
    lastTakeoffPushBy: input.actorUid || 'unknown',
  });
  return {
    estimateId: target.id,
    estimateTitle: target.data.title || 'Estimate',
    createdEstimate: false,
    added: merged.added,
    updated: merged.updated,
  };
}
