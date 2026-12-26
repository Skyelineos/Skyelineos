import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { collection, doc, getDoc, onSnapshot, query, orderBy } from 'firebase/firestore';
import { db, auth } from '@/lib/firebase';
import { useAuth } from '@/auth/AuthContext';
import { cacheKeys, queryCache, invalidateQueries } from '@/lib/apiCache';
import { transformDbProject, TransformedProject } from '@/lib/projectUtils';
import { DatabaseProject, Contact } from '@shared/types';
import { fetchPmProjectRowsViaApi, fetchPmProjectViaApi } from '@/lib/projectScope';
import { canonicalRole } from '@shared/roleNormalize';

interface OptimizedProjectsResult {
  projects: TransformedProject[];
  projectManagers: Contact[];
  isLoading: boolean;
  error: Error | null;
  refetch: () => void;
  prefetchProject: (projectId: number) => void;
}

// Optimized hook that implements intelligent caching, prefetching, and performance optimizations
export function useOptimizedProjects(): OptimizedProjectsResult {
  const { user: authUser } = useAuth();
  const authRole = canonicalRole(authUser?.role);
  // GET /api/project-managers is requireStaff — designer/client/sub got a
  // guaranteed 403 on pages using this hook (2026-12-21 role audit).
  const canReadProjectManagers = authRole === 'admin' || authRole === 'gc' || authRole === 'projectManager';
  // Fetch project managers (static data) - cached for 30 minutes, optional/resilient
  const {
    data: projectManagers = [],
    isLoading: managersLoading
  } = useQuery<Contact[]>({
    queryKey: cacheKeys.projectManagers(),
    ...queryCache.staticData,
    enabled: canReadProjectManagers,
    // Make this query optional - don't fail the whole app if it doesn't work
    retry: false,
    throwOnError: false,
  });

  // Live subscription to the projects collection. onSnapshot serves cached
  // data instantly (from IndexedDB), then streams in any updates — second
  // visits feel immediate instead of waiting for a fresh network round-trip.
  const [dbProjects, setDbProjects] = useState<DatabaseProject[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const queryClient = useQueryClient();

  // Project Managers are scoped to the jobs they're assigned to: they only see
  // projects whose assignedUserIds contains their uid. Admin / GC / Skyeline
  // team see everything. (We compare against both the canonical `projectManager`
  // and the legacy `project_manager` spelling.)
  const { user } = useAuth();
  const rawRole = (user?.role || '').toLowerCase();
  const isProjectManager = rawRole === 'projectmanager' || rawRole === 'project_manager';
  const pmUid = user?.firebaseUid || '';

  useEffect(() => {
    // PMs cannot read projects/{id} directly (rules: no PM root read) —
    // sanitized API rows only. Poll lightly to approximate the listener.
    if (isProjectManager) {
      let cancelled = false;
      const load = () => fetchPmProjectRowsViaApi()
        .then((rows) => {
          if (cancelled) return;
          const mapped = rows.map((data: any) => ({
            id: String(data.id), name: data.name || '', description: data.description || '',
            clientName: data.clientName || '', clientEmail: '', clientPhone: '',
            address: data.address || '', status: data.status || 'planning',
            estimatedBudget: null, actualCost: null, startDate: data.startDate || '',
            targetCompletion: data.targetCompletion || '', squareFootage: data.squareFootage || 0,
            projectMetadata: '', createdAt: data.createdAt, projectCode: data.projectCode,
            notes: data.notes,
          } as any));
          setDbProjects(mapped);
          mapped.forEach((p: any) => queryClient.setQueryData([`/api/projects/${p.id}`], p));
          setProjectsLoading(false);
        })
        .catch((e) => { if (!cancelled) { setError(e as any); setProjectsLoading(false); } });
      load();
      const t = setInterval(load, 60_000);
      return () => { cancelled = true; clearInterval(t); };
    }
    const q = query(collection(db, 'projects'), orderBy('createdAt', 'desc'));
    const unsub = onSnapshot(
      q,
      snap => {
        const rows: DatabaseProject[] = snap.docs.map(d => {
          const data = d.data() as any;
          return {
            id: d.id,
            name: data.name || '',
            description: data.description || '',
            clientName: data.clientName || '',
            clientEmail: data.clientEmail || '',
            clientPhone: data.clientPhone || '',
            address: data.address || '',
            status: data.status || 'planning',
            estimatedBudget: data.contractAmount ?? data.estimatedBudget ?? data.budget ?? null,
            actualCost: data.actualCost ?? data.spent ?? null,
            progress: data.progress ?? null,
            startDate: data.startDate || '',
            targetCompletion: data.targetCompletion || data.estimatedCompletion || '',
            squareFootage: data.squareFootage || 0,
            projectMetadata: data.projectMetadata || '',
            // carry through fields the project overview reads but list doesn't
            createdAt: data.createdAt,
            projectCode: data.projectCode,
            designerChoice: data.designerChoice,
            designerContactId: data.designerContactId,
            designerName: data.designerName,
            designerEmail: data.designerEmail,
            assignedProjectManager: data.assignedProjectManager,
            notes: data.notes,
          } as any;
        });
        setDbProjects(rows);
        setProjectsLoading(false);
        // Pre-warm React Query's per-project cache so opening any project
        // from the list resolves instantly — no second round-trip needed.
        rows.forEach(p => {
          queryClient.setQueryData([`/api/projects/${p.id}`], p);
        });
      },
      e => {
        setError(e as any);
        setProjectsLoading(false);
      },
    );
    return () => unsub();
  }, [queryClient, isProjectManager, pmUid]);
  const refetch = () => {/* live listener — re-render is automatic */};

  // Optimized transformation with memoization
  const projects = useMemo(() => {
    if (!dbProjects || !dbProjects.length) return [];
    
    return dbProjects
      .map((project: DatabaseProject) => transformDbProject(project, projectManagers || []))
      .sort((a: TransformedProject, b: TransformedProject) => 
        parseInt(b.id?.toString() || '0') - parseInt(a.id?.toString() || '0')
      );
  }, [dbProjects, projectManagers]);

  // Prefetch individual project data on hover so opening the project page
  // feels instant. Reads the project doc into React Query's cache; the
  // detail page will then resolve immediately on mount.
  const prefetchProject = useMemo(() => {
    return (projectId: string | number) => {
      const idStr = String(projectId || '');
      if (!idStr) return;
      // Don't refetch if we have it already and it's fresh.
      const cached = queryClient.getQueryData([`/api/projects/${idStr}`]);
      if (cached) return;
      queryClient.prefetchQuery({
        queryKey: [`/api/projects/${idStr}`],
        queryFn: async () => {
          if (isProjectManager) return fetchPmProjectViaApi(idStr);
          const snap = await getDoc(doc(db, 'projects', idStr));
          if (!snap.exists()) return null;
          const d = snap.data();
          return {
            id: snap.id,
            name: d.name || '',
            clientName: d.clientName || '',
            clientEmail: d.clientEmail || '',
            clientPhone: d.clientPhone || '',
            address: d.address || '',
            status: d.status || 'planning',
            estimatedBudget: d.contractAmount ?? d.budget ?? d.estimatedBudget ?? null,
            actualCost: d.spent ?? d.actualCost ?? null,
            progress: d.progress ?? null,
            startDate: d.startDate || '',
            targetCompletion: d.estimatedCompletion || d.targetCompletion || '',
            squareFootage: d.squareFootage || 0,
            assignedProjectManager: d.assignedProjectManager || '',
            projectMetadata: d.projectMetadata || '',
            notes: d.notes || '',
          } as DatabaseProject;
        },
        staleTime: 60_000,
      });
    };
  }, [queryClient, isProjectManager]);

  return {
    projects,
    projectManagers,
    isLoading: projectsLoading || managersLoading,
    error,
    refetch,
    prefetchProject,
  };
}

// Hook for individual project with intelligent caching
// Checks Firestore first (for Sales-created projects), falls back to REST API
export function useOptimizedProject(projectId: string | undefined) {
  const { user } = useAuth();
  const isPm = canonicalRole(user?.role) === 'projectManager';
  const role = canonicalRole(user?.role);
  const { data: projectManagers = [] } = useQuery<Contact[]>({
    queryKey: cacheKeys.projectManagers(),
    ...queryCache.staticData,
    // requireStaff endpoint — don't fire a guaranteed 403 for portal roles.
    enabled: role === 'admin' || role === 'gc' || role === 'projectManager',
  });

  const { data: project, isLoading, error } = useQuery<DatabaseProject>({
    queryKey: [`/api/projects/${projectId}`],
    enabled: !!projectId,
    ...queryCache.dynamicData,
    queryFn: async () => {
      // PM: sanitized API only (no direct projects root read in rules).
      if (isPm) {
        const row = await fetchPmProjectViaApi(projectId!);
        if (!row) throw new Error('404');
        return { ...row, id: String(row.id ?? projectId), name: row.name || '',
          clientName: row.clientName || '', clientEmail: '', clientPhone: '',
          address: row.address || '', status: row.status || 'planning',
          estimatedBudget: null, actualCost: null, startDate: row.startDate || '',
          targetCompletion: row.targetCompletion || '', squareFootage: row.squareFootage || 0,
          assignedProjectManager: '', projectMetadata: '', notes: row.notes || '' } as any;
      }
      const snap = await getDoc(doc(db, 'projects', projectId!));
      if (!snap.exists()) throw new Error('404');
      const d = snap.data();
      // Spread the raw doc first so any non-mapped fields (designerChoice,
      // designerName, designerEmail, designerContactId, projectCode, etc.)
      // pass through. Then override with safe normalized fallbacks.
      return {
        ...(d as any),
        id: snap.id,
        name: d.name || '',
        clientName: d.clientName || '',
        clientEmail: d.clientEmail || '',
        clientPhone: d.clientPhone || '',
        address: d.address || '',
        status: d.status || 'planning',
        estimatedBudget: d.contractAmount ?? d.budget ?? d.estimatedBudget ?? null,
        actualCost: d.spent ?? d.actualCost ?? null,
        progress: d.progress ?? null,
        startDate: d.startDate || '',
        targetCompletion: d.estimatedCompletion || d.targetCompletion || '',
        squareFootage: d.squareFootage || 0,
        assignedProjectManager: d.assignedProjectManager || '',
        projectMetadata: d.projectMetadata || '',
        notes: d.notes || '',
      } as any;
    },
    retry: (failureCount, error: Error) => failureCount < 1 && !error.message.includes('404'),
  });

  const transformedProject = useMemo(() => {
    if (!project) return null;
    return transformDbProject(project, projectManagers || []);
  }, [project, projectManagers]);

  return {
    project: transformedProject,
    rawProject: project,
    projectManagers,
    isLoading,
    error,
  };
}

// Performance monitoring hook
export function useProjectPerformance() {
  return useMemo(() => {
    const performance = {
      // Measure component render time
      measureRender: (componentName: string) => {
        const start = Date.now();
        return () => {
          const end = Date.now();
          if (process.env.NODE_ENV === 'development') {
            // Development logging removed
          }
        };
      },
      
      // Measure data transformation time
      measureTransform: (operation: string) => {
        const start = Date.now();
        return () => {
          const end = Date.now();
          if (process.env.NODE_ENV === 'development') {
            // Development logging removed
          }
        };
      },
    };

    return performance;
  }, []);
}