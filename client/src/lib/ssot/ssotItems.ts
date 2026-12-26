// SSOT item read/promote helpers — the curated view over existing collections.
// Items are promoted into the Single Source of Truth via an `inSsot` flag rather
// than copied, so there's one Storage object per file (design §3).
//
// IMPORTANT (rules): subcontractor document/board reads are gated on
// inSsot == true (+ Approved for mood boards), so those queries MUST include
// the filters or Firestore denies the whole read. Selections are the
// exception since the Dec 16 2026 internal split: subs have no direct
// selection read and get spec-only inSsot rows from the API instead.

import {
  collection, query, where, getDocs, doc, updateDoc, serverTimestamp,
} from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { authFetch } from '@/lib/authFetch';
import type { SsotItem, SsotCategory, SsotItemSource } from './types';

const DOC_CATEGORY_TO_SSOT: Record<string, SsotCategory> = {
  drawing: 'Plans',
  plans: 'Plans',
  permit: 'Permits',
  contract: 'Scopes',
};

function docCategoryToSsot(category?: string): SsotCategory {
  return DOC_CATEGORY_TO_SSOT[(category || '').toLowerCase()] ?? 'Plans';
}

/** Promote / demote a top-level document into the SSOT (GC action). */
export async function setDocumentInSsot(docId: string, inSsot: boolean): Promise<void> {
  await updateDoc(doc(db, 'documents', docId), { inSsot, ssotUpdatedAt: serverTimestamp() });
}

/** Promote a project selection into the SSOT (GC/designer action). */
export async function setSelectionInSsot(projectId: string, selectionId: string, inSsot: boolean): Promise<void> {
  await updateDoc(doc(db, 'projects', projectId, 'selections', selectionId), {
    inSsot, ssotUpdatedAt: serverTimestamp(),
  });
}

/**
 * Promote an APPROVED mood board into the SSOT (only approved designs enter, §2).
 * Callers should confirm status === 'Approved' before promoting.
 */
export async function setMoodBoardInSsot(projectId: string, boardId: string, inSsot: boolean): Promise<void> {
  await updateDoc(doc(db, 'projects', projectId, 'moodBoards', boardId), {
    inSsot, ssotUpdatedAt: serverTimestamp(),
  });
}

/** The read-only SSOT view for a project: promoted documents + approved boards + selections. */
export async function listSsotItems(projectId: string): Promise<SsotItem[]> {
  const items: SsotItem[] = [];

  // Promoted top-level documents (plans, permits, contracts, renderings).
  const docsSnap = await getDocs(query(
    collection(db, 'documents'),
    where('projectId', '==', projectId),
    where('inSsot', '==', true),
  ));
  docsSnap.docs.forEach(d => {
    const data = d.data() as any;
    items.push({
      id: d.id,
      source: 'document',
      category: data.category === 'photo' ? 'Design' : docCategoryToSsot(data.category),
      title: data.name || data.fileName || 'Document',
      fileUrl: data.fileUrl,
      fileType: data.fileType,
      updatedAt: data.ssotUpdatedAt || data.createdAt,
    });
  });

  // Approved + promoted mood boards.
  const boardsSnap = await getDocs(query(
    collection(db, 'projects', projectId, 'moodBoards'),
    where('inSsot', '==', true),
    where('status', '==', 'Approved'),
  ));
  boardsSnap.docs.forEach(d => {
    const data = d.data() as any;
    items.push({
      id: d.id,
      source: 'moodBoard',
      category: 'Design',
      title: data.title || 'Design board',
      updatedAt: data.ssotUpdatedAt || data.approvedAt,
    });
  });

  // Promoted selections — via the API, NOT a direct Firestore read.
  // Internal split (Dec 16 2026): subs have no direct selection read;
  // the API returns spec-only rows for a sub (inSsot-filtered server-side)
  // and full rows for staff, whom we filter to inSsot here.
  try {
    const res = await authFetch(`/api/projects/${projectId}/selections`);
    if (res.ok) {
      const rows = (await res.json()) as any[];
      rows
        .filter((data) => data?.inSsot === true)
        .forEach((data) => {
          items.push({
            id: data.id,
            source: 'selection',
            category: 'Selections',
            title: data.title || data.category || 'Selection',
            fileUrl: data.imageUrl,
            updatedAt: data.ssotUpdatedAt,
          });
        });
    }
  } catch {
    // Selections are one SSOT category; documents/boards still list.
  }

  return items;
}

// ── GC curation: list candidates with their current SSOT membership ───────────

export interface CurationCandidate {
  id: string;
  source: SsotItemSource;
  title: string;
  inSsot: boolean;
  // Mood boards only enter the SSOT once approved; the panel disables the rest.
  promotable: boolean;
  note?: string;
}

/**
 * Everything a GC could promote into the SSOT for a project: all project
 * documents, all selections, and mood boards (approved ones are promotable).
 * GC-only — relies on the blanket isGC() read in the rules.
 */
export async function listCurationCandidates(projectId: string): Promise<CurationCandidate[]> {
  const out: CurationCandidate[] = [];

  const docsSnap = await getDocs(query(
    collection(db, 'documents'),
    where('projectId', '==', projectId),
  ));
  docsSnap.docs.forEach(d => {
    const data = d.data() as any;
    out.push({
      id: d.id,
      source: 'document',
      title: data.name || data.fileName || 'Document',
      inSsot: data.inSsot === true,
      promotable: true,
    });
  });

  const boardsSnap = await getDocs(collection(db, 'projects', projectId, 'moodBoards'));
  boardsSnap.docs.forEach(d => {
    const data = d.data() as any;
    const approved = data.status === 'Approved';
    out.push({
      id: d.id,
      source: 'moodBoard',
      title: data.title || 'Design board',
      inSsot: data.inSsot === true,
      promotable: approved,
      note: approved ? undefined : 'Client approval required first',
    });
  });

  const selSnap = await getDocs(collection(db, 'projects', projectId, 'selections'));
  selSnap.docs.forEach(d => {
    const data = d.data() as any;
    out.push({
      id: d.id,
      source: 'selection',
      title: data.title || data.category || 'Selection',
      inSsot: data.inSsot === true,
      promotable: true,
    });
  });

  return out;
}
