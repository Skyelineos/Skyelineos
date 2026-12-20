import { useEffect, useMemo, useState } from 'react';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { useAuth } from '@/hooks/use-auth';
import {
  fetchAssignedProjectIds,
  fetchPmProjectsViaApi,
  scopeModeForRole,
  type ProjectScope,
} from '@/lib/projectScope';
import { canonicalRole } from '@shared/roleNormalize';
import { LEGACY_ORG_ID } from '@shared/tenant-types';

/**
 * The caller's project scope for company-wide list screens — see
 * lib/projectScope.ts. admin/gc resolve to { kind: 'all' } synchronously
 * (no Firestore read, so their existing single-listener screens attach
 * exactly once); PM / designer resolve to their assigned project ids after
 * one projects query.
 *
 * SKY-004 discipline: the returned object's identity changes only when the
 * scope's string key changes (mode + sorted ids), never per render, so it
 * is safe in useEffect dependency arrays that own Firestore listeners.
 */
/**
 * {id, name} of the projects the caller may list: every project for
 * admin/gc, assigned projects for PM/designer (the projects read rule
 * rejects an unfiltered PM/designer list), nothing for anyone else.
 * One-shot read, refreshed when the scope changes.
 */
export function useScopedProjectList(): { id: string; name: string; status?: string }[] {
  const scope = useProjectScope();
  const { user, activeOrgId, orgStatus } = useAuth();
  const uid = user?.firebaseUid || (user?.id != null ? String(user.id) : '');
  const isPm = canonicalRole(user?.role) === 'projectManager';
  const [list, setList] = useState<{ id: string; name: string; status?: string }[]>([]);
  useEffect(() => {
    if (scope.kind === 'loading') return;
    if (scope.kind === 'none') { setList([]); return; }
    // Wave15: null org is NOT legacy. needs-selection/deny => no rows
    // until switchOrg picks a membership (unknown = still resolving).
    if (orgStatus === 'needs-selection' || orgStatus === 'deny') { setList([]); return; }
    let cancelled = false;
    if (isPm) {
      // P0 round 3: PMs cannot read projects/{id} directly — use the
      // sanitized, assignment-scoped API list.
      fetchPmProjectsViaApi()
        .then((rows) => { if (!cancelled) setList(rows); })
        .catch(() => { if (!cancelled) setList([]); });
      return () => { cancelled = true; };
    }
    const queries = scope.kind === 'projects'
      ? [query(collection(db, 'projects'), where('assignedUserIds', 'array-contains', uid)),
         // Designer-of-record projects may not list the designer in
         // assignedUserIds (wave 6) — merge both, dedupe by id.
         ...(canonicalRole(user?.role) === 'designer'
           ? [query(collection(db, 'projects'), where('assignedDesignerId', '==', uid))] : [])]
      : [collection(db, 'projects')];
    Promise.allSettled(queries.map((q) => getDocs(q as any))).then((rs) => rs.filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled').map((r) => r.value))
      .then((snaps) => {
        if (cancelled) return;
        const byId = new Map<string, { id: string; name: string; status?: string }>();
        snaps.forEach((snap) => snap.docs.forEach((d) => {
          const data = d.data() as { name?: string; status?: string; orgId?: string };
          // Wave14 client org filter (dual-read): other-org rows dropped;
          // legacy no-orgId rows only for legacy org. Null activeOrg = legacy.
          if (activeOrgId && data.orgId && data.orgId !== activeOrgId) return;
          if (activeOrgId && !data.orgId && activeOrgId !== LEGACY_ORG_ID) return;
          byId.set(d.id, { id: d.id, name: data.name ?? d.id, status: data.status });
        }));
        // Designer scope is assignment-bound: drop anything outside scope ids
        // (defense if a query shape widens later).
        const rows = [...byId.values()];
        setList(scope.kind === 'projects' ? rows.filter((r) => scope.projectIds.includes(r.id)) : rows);
      })
      .catch(() => { if (!cancelled) setList([]); });
    return () => { cancelled = true; };
  }, [scope, uid, isPm, activeOrgId, orgStatus]);
  return list;
}

export function useProjectScope(): ProjectScope {
  const { user } = useAuth();
  const uid = user?.firebaseUid || (user?.id != null ? String(user.id) : '');
  const mode = user ? scopeModeForRole(user.role) : 'none';
  const role = user?.role;
  const [ids, setIds] = useState<{ uid: string; ids: string[] } | null>(null);

  useEffect(() => {
    if (mode !== 'assigned' || !uid) return;
    let cancelled = false;
    fetchAssignedProjectIds(db, uid, role)
      .then((list) => { if (!cancelled) setIds({ uid, ids: list }); })
      .catch(() => { if (!cancelled) setIds({ uid, ids: [] }); });
    return () => { cancelled = true; };
  }, [mode, uid, role]);

  const key =
    mode === 'all' ? 'all'
      : mode === 'none' || !uid ? 'none'
        : ids && ids.uid === uid ? `projects:${ids.ids.join(',')}`
          : 'loading';

  return useMemo<ProjectScope>(() => {
    if (key === 'all') return { kind: 'all' };
    if (key === 'none') return { kind: 'none' };
    if (key === 'loading') return { kind: 'loading' };
    const list = key.slice('projects:'.length);
    return { kind: 'projects', projectIds: list ? list.split(',') : [] };
  }, [key]);
}
