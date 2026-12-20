import { useEffect, useState } from 'react';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { useAuth } from '@/hooks/use-auth';
import { useScopedProjectList } from '@/hooks/useProjectScope';
import { canonicalRole } from '@shared/roleNormalize';
import { db } from '@/lib/firebase';
import { AppLayout } from '@/components/layout/AppLayout';
import { ProjectChat } from '@/components/messaging/ProjectChat';
import { EmptyState } from '@/components/common/EmptyState';
import { MessageSquare } from 'lucide-react';

interface ProjLite { id: string; name: string }

export default function Messages() {
  const { user } = useAuth();
  const scoped = useScopedProjectList();
  const [portalProjects, setPortalProjects] = useState<ProjLite[]>([]);
  const [projectId, setProjectId] = useState<string>('');
  const role = canonicalRole(user?.role);
  const uid = user?.firebaseUid || (user?.id != null ? String(user.id) : '');

  // Client/sub are outside projectScope ('none'); query their own projects
  // in the shape the projects read rule can prove.
  useEffect(() => {
    if (!uid || (role !== 'client' && role !== 'sub')) return;
    const q = role === 'client'
      ? query(collection(db, 'projects'), where('clientId', '==', uid))
      : query(collection(db, 'projects'), where('assignedUserIds', 'array-contains', uid));
    getDocs(q).then(snap => {
      setPortalProjects(snap.docs.map(d => ({ id: d.id, name: (d.data() as any).name || (d.data() as any).clientName || 'Untitled project' })));
    }).catch(() => setPortalProjects([]));
  }, [uid, role]);

  const projects = scoped.length > 0 ? scoped : portalProjects;
  useEffect(() => {
    setProjectId(prev => (prev && projects.some(p => p.id === prev)) ? prev : (projects[0]?.id || ''));
  }, [projects]);

  return (
    <AppLayout>
      <div className="h-full">
        <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-3xl font-bold font-heading text-brand-black">Messages</h1>
            <p className="text-brand-dark-gray-blue">Project communications — channels per project</p>
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-500 mb-1">Project</label>
            <select
              value={projectId}
              onChange={e => setProjectId(e.target.value)}
              className="px-3 py-2 border border-gray-300 rounded-md text-sm bg-white min-w-[220px]"
            >
              {projects.length === 0 && <option value="">No projects</option>}
              {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
        </div>
        {projectId
          ? <ProjectChat projectId={projectId} />
          : (
            <EmptyState
              size="compact"
              icon={<MessageSquare className="h-5 w-5" />}
              title="No projects yet"
              description="Project message channels appear here once a project exists."
            />
          )}
      </div>
    </AppLayout>
  );
}
