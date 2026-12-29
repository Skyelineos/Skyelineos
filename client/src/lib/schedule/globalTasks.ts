import { collection, doc, getDoc, getDocs, query, where } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { getScopedDocs, type ProjectScope } from '@/lib/projectScope';
import { flattenGanttTasks, mergeGlobalTasks, type RawTask } from './crossJob';

/**
 * Every schedule task the caller may see: top-level `tasks` PLUS each
 * scoped project's Gantt (schedules/{projectId}), deduped. Per-project
 * getDoc (not a collection list) so Firestore rules scope each read to
 * that project — a PM never lists another org's Gantts.
 */
export async function fetchGlobalTasks(
  scope: ProjectScope,
  projects: Array<{ id: string; name: string }>,
  onlyProjectId?: string,
): Promise<RawTask[]> {
  let top: RawTask[];
  if (onlyProjectId) {
    const snap = await getDocs(query(collection(db, 'tasks'), where('projectId', '==', onlyProjectId)));
    top = snap.docs.map((d) => ({ id: d.id, ...d.data() } as RawTask));
  } else {
    const docs = await getScopedDocs({ db, collectionName: 'tasks', scope });
    top = docs.map((d) => ({ id: d.id, ...d.data } as RawTask));
  }
  const targets = onlyProjectId
    ? projects.filter((p) => p.id === onlyProjectId)
    : projects;
  const ganttRows = await Promise.all(targets.map(async (p) => {
    try {
      const snap = await getDoc(doc(db, 'schedules', p.id));
      if (!snap.exists()) return [];
      return flattenGanttTasks(p.id, p.name, (snap.data() as any)?.tasks);
    } catch {
      return []; // no read grant for this project's Gantt — not an error
    }
  }));
  return mergeGlobalTasks(top, ganttRows.flat());
}
