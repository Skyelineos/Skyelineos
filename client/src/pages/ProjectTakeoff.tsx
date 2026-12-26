import { useEffect, useState } from 'react';
import { useRoute, useLocation } from 'wouter';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { AppLayout } from '@/components/layout/AppLayout';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { useToast } from '@/hooks/use-toast';
import { useAuth } from '@/hooks/use-auth';
import { ChevronLeft, AlertTriangle } from 'lucide-react';
import TakeoffStudio from '@/components/takeoff/TakeoffStudio';
import { useScopedProjectList } from '@/hooks/useProjectScope';
import { pushTakeoffToEstimate } from '@/lib/takeoff/pushToEstimate';

// Canonical role names first (per shared/auth-types.ts); legacy snake_case
// 'project_manager' left as an alias so any historical user doc still resolves.
const ALLOWED_ROLES = ['admin', 'gc', 'projectManager', 'project_manager', 'designer'];

export default function ProjectTakeoff() {
  const [, params] = useRoute('/projects/:id/takeoff');
  const projectId = params?.id;
  const [, setLocation] = useLocation();
  const { user } = useAuth();
  const { toast } = useToast();
  const [project, setProject] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  // PMs cannot read projects/{id} directly (rules dropped PM root read);
  // the scoped list (sanitized API for PMs) still names their projects.
  const scopedProjects = useScopedProjectList();

  useEffect(() => {
    if (!projectId) return;
    (async () => {
      try {
        const snap = await getDoc(doc(db, 'projects', projectId));
        if (snap.exists()) {
          setProject({ id: snap.id, ...snap.data() });
        }
      } catch {
        // Denied root read (PM): fall through to the scoped-list fallback
        // below instead of an uncaught pageerror + "Project not found"
        // (role audit 2026-12-21).
      } finally {
        setLoading(false);
      }
    })();
  }, [projectId]);

  const scopedFallback = !project && projectId
    ? scopedProjects.find((p) => p.id === projectId)
    : undefined;
  const effectiveProject = project ?? (scopedFallback
    ? { id: scopedFallback.id, name: scopedFallback.name }
    : null);

  const hasAccess = user && ALLOWED_ROLES.includes(user.role || '');

  if (!hasAccess) {
    return (
      <AppLayout>
        <div className="p-8 max-w-2xl mx-auto">
          <Card>
            <CardContent className="p-8 text-center">
              <AlertTriangle className="w-10 h-10 text-orange-500 mx-auto mb-3" />
              <h2 className="text-lg font-semibold mb-1">Access Restricted</h2>
              <p className="text-sm text-gray-600">
                The Takeoff tool is available to GCs, project managers, designers, and admins.
              </p>
            </CardContent>
          </Card>
        </div>
      </AppLayout>
    );
  }

  if (loading) {
    return (
      <AppLayout>
        <div className="flex items-center justify-center h-64">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-accent" />
        </div>
      </AppLayout>
    );
  }

  if (!effectiveProject) {
    return (
      <AppLayout>
        <div className="p-8">
          <p className="text-sm text-gray-600">Project not found.</p>
          <Button variant="outline" className="mt-4" onClick={() => setLocation('/projects')}>
            <ChevronLeft className="w-4 h-4 mr-1" /> Back to projects
          </Button>
        </div>
      </AppLayout>
    );
  }

  return (
    <AppLayout>
      <div className="flex flex-col h-screen">
        <div className="flex items-center gap-3 p-4 border-b bg-white">
          <Button variant="ghost" size="sm" onClick={() => setLocation(`/projects/${projectId}`)}>
            <ChevronLeft className="w-4 h-4 mr-1" /> {effectiveProject.name}
          </Button>
          <span className="text-sm text-gray-500">/ Takeoff</span>
        </div>
        <div className="flex-1 overflow-hidden">
          <TakeoffStudio
            projectId={projectId!}
            projectName={effectiveProject.name}
            onPushToEstimate={async (items) => {
              // Real write: appends/updates line items on the project's open
              // estimate (creating a draft if none exists), then opens it.
              const result = await pushTakeoffToEstimate({
                projectId: projectId!,
                projectName: effectiveProject.name,
                items,
                actorUid: user?.firebaseUid || user?.id?.toString(),
              });
              toast({
                title: result.createdEstimate
                  ? 'Draft estimate created from takeoff'
                  : 'Pushed to estimate',
                description: `${result.added} line(s) added, ${result.updated} updated on "${result.estimateTitle}". Add unit costs there.`,
              });
              setLocation(`/estimates?openEstimate=${result.estimateId}`);
            }}
          />
        </div>
      </div>
    </AppLayout>
  );
}
