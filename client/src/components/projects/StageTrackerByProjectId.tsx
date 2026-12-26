import { useEffect, useState } from 'react';
import { doc, onSnapshot } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { useAuth } from '@/hooks/use-auth';
import { canonicalRole } from '@shared/roleNormalize';
import { fetchPmProjectViaApi } from '@/lib/projectScope';
import { ProjectStageTracker, deriveStageFromProject } from './ProjectStageTracker';

// Self-fetching wrapper so the tracker can be dropped into ProjectLayout
// and show on every project sub-page without each page wiring it up
// manually.
//
// PMs cannot read projects/{id} directly (P0 round 3: the projects read
// rule dropped pmInList so financial/client fields stay hidden) — the
// bare onSnapshot here fired an uncaught permission-denied listener
// error on EVERY project page for a PM and the tracker never rendered
// (2026-12-21 role audit). PMs get the sanitized API row instead
// (status is in the PM allowlist, which is all deriveStage needs);
// everyone else keeps the live listener, now with an error callback so
// a denied read degrades to "no tracker" instead of an uncaught error.
export function StageTrackerByProjectId({ projectId, compact }: { projectId: string; compact?: boolean }) {
  const { user } = useAuth();
  const isPm = canonicalRole(user?.role) === 'projectManager';
  const [project, setProject] = useState<any>(null);

  useEffect(() => {
    if (!projectId) return;
    if (isPm) {
      let cancelled = false;
      fetchPmProjectViaApi(projectId)
        .then((row) => { if (!cancelled) setProject(row); })
        .catch(() => { if (!cancelled) setProject(null); });
      return () => { cancelled = true; };
    }
    return onSnapshot(
      doc(db, 'projects', projectId),
      snap => setProject(snap.exists() ? { id: snap.id, ...snap.data() } : null),
      () => setProject(null),
    );
  }, [projectId, isPm]);

  if (!project) return null;
  return (
    <ProjectStageTracker
      projectId={projectId}
      stage={deriveStageFromProject(project)}
      compact={compact}
    />
  );
}
