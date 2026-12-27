import { collection, doc, getDoc, getDocs, FieldValue } from 'firebase/firestore';
import { canonicalRole } from '@shared/roleNormalize';
import { auth, db } from '@/lib/firebase';
import { authFetch } from '@/lib/authFetch';
import { isArchivedContact } from '@shared/contactArchive';
import { orgStamp } from '../settingsDoc';

/**
 * Wave 11 PM contacts migration: a project manager must never direct-read
 * the whole contacts directory (full docs incl. compliance/notes). PMs get
 * the assigned-project directory DTO from GET /api/contacts; GC/admin keep
 * the direct read unchanged. Role is resolved from the caller's own user
 * doc so call sites don't need to thread it through.
 */
export async function loadContacts(): Promise<any[]> {
  const uid = auth.currentUser?.uid;
  if (uid) {
    try {
      const me = await getDoc(doc(db, 'users', uid));
      if (me.exists() && canonicalRole(me.data()?.role) === 'projectManager') {
        const res = await authFetch('/api/contacts');
        if (!res.ok) return [];
        const rows = await res.json().catch(() => []);
        return Array.isArray(rows) ? rows.filter((r: any) => !isArchivedContact(r)) : [];
      }
    } catch {
      // fall through to direct read for GC/admin; PM rules deny it anyway
    }
  }
  const snap = await getDocs(collection(db, 'contacts'));
  // Wave17: pickers/directory helpers never offer archived contacts.
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((c: any) => !isArchivedContact(c));
}

async function callerIsPm(): Promise<boolean> {
  const uid = auth.currentUser?.uid;
  if (!uid) return false;
  try {
    const me = await getDoc(doc(db, 'users', uid));
    return me.exists() && canonicalRole(me.data()?.role) === 'projectManager';
  } catch { return false; }
}

function jsonSafe(updates: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(updates)) {
    if (k === 'createdAt' || k === 'updatedAt') continue; // server stamps
    if (v instanceof FieldValue) {
      // serverTimestamp() etc. cannot travel as JSON; server stamps time.
      if ((v as any)._methodName === 'serverTimestamp') out[k] = new Date().toISOString();
      // other sentinels (arrayUnion/deleteField) are dropped, never faked
    } else out[k] = v;
  }
  return out;
}

/** PM contact update goes through the scoped API; GC/admin direct. */
export async function patchContact(id: string, updates: Record<string, any>): Promise<void> {
  if (await callerIsPm()) {
    const res = await authFetch(`/api/contacts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(jsonSafe(updates)),
    });
    if (!res.ok) throw new Error(`Contact update failed (${res.status})`);
    return;
  }
  const { updateDoc } = await import('firebase/firestore');
  await updateDoc(doc(db, 'contacts', id), updates as any);
}

/** PM contact create goes through the scoped API; GC/admin direct. */
export async function createContact(data: Record<string, any>): Promise<{ id: string }> {
  if (await callerIsPm()) {
    const res = await authFetch('/api/contacts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(jsonSafe(data)),
    });
    if (!res.ok) throw new Error(`Contact create failed (${res.status})`);
    const row = await res.json().catch(() => ({}));
    return { id: String(row?.id || '') };
  }
  const { addDoc } = await import('firebase/firestore');
  // Builder2: stamp the active org (empty in legacy mode). Caller
  // orgId is dropped first, mirroring POST /api/contacts, so it can
  // never override the active org or smuggle a stamp in legacy mode.
  const { orgId: _callerOrgId, ...rest } = data;
  const ref = await addDoc(collection(db, 'contacts'), { ...rest, ...orgStamp() } as any);
  return { id: ref.id };
}
