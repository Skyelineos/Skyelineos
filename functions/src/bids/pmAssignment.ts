// Shared project-manager assignment check.
//
// A PM is limited to the jobs they're assigned to. The project doc's
// assignedUserIds IS the assignment record — the app's own portals query
// projects by assignedUserIds array-contains uid. A missing project doc,
// a missing/non-array field, or a uid not on the list all fail closed
// (false). GC/admin never call this — they award/submit on any project.
// Subs/designers/clients have no staff authority at all.
//
// Moved here (SKY-003 round 9, Issue 1) from awardBidRoute.ts so both
// the award flow and the bid-submission flow use the same check instead
// of two copies that can drift.
import * as admin from 'firebase-admin';

export async function isPmAssignedToProject(
  db: admin.firestore.Firestore,
  projectId: string,
  uid: string,
): Promise<boolean> {
  if (!projectId || !uid) return false;
  try {
    const snap = await db.collection('projects').doc(projectId).get();
    if (!snap.exists) return false;
    const assigned = (snap.data() as any)?.assignedUserIds;
    return Array.isArray(assigned) && assigned.includes(uid);
  } catch {
    return false;
  }
}
