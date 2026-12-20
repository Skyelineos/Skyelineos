/**
 * Project scoping for company-wide list screens (isolation round, Dec 14 2026).
 *
 * firestore.rules now scope project-owned TOP-LEVEL collections (tasks,
 * siteLogs, changeOrders, safetyForms, documents, …) so a projectManager or
 * designer reads only docs whose `projectId` is a project they are assigned
 * to (projects/{id}.assignedUserIds). Rules are not filters: an UNFILTERED
 * list query from a PM is rejected as a whole. These helpers let the
 * company-wide screens (/tasks, /schedule, /site-log, /change-orders,
 * /safety, /documents, dashboard cards) keep working for every role:
 *
 *   admin / gc          → { kind: 'all' }      one company-wide query (unchanged)
 *   projectManager      → { kind: 'projects' } one `projectId ==` query per
 *   designer               assigned project, merged client-side
 *   anyone else         → { kind: 'none' }     no query at all
 *
 * Per-project mode deliberately drops orderBy (projectId == + orderBy would
 * need a composite index per screen); callers sort the merged rows.
 * `projectId ==` is used — not `projectId in [...]` — because it is the
 * shape the rules engine provably evaluates with a get() on
 * resource.data.projectId.
 */
import {
  collection,
  getDocs,
  onSnapshot,
  query,
  where,
  type DocumentData,
  type Firestore,
  type QueryConstraint,
} from 'firebase/firestore';
import { canonicalRole } from '@shared/roleNormalize';

export type ProjectScope =
  | { kind: 'loading' }
  | { kind: 'all' }
  | { kind: 'projects'; projectIds: string[] }
  | { kind: 'none' };

export type ScopeMode = 'all' | 'assigned' | 'none';

/** Which scoping a raw users/{uid}.role gets on company-wide screens. */
export function scopeModeForRole(rawRole: unknown): ScopeMode {
  const r = canonicalRole(rawRole);
  if (r === 'admin' || r === 'gc') return 'all';
  if (r === 'projectManager' || r === 'designer') return 'assigned';
  return 'none';
}

/**
 * {id, name} of the PM's assigned projects via GET /api/projects (P0 round
 * 3). A projectManager can no longer read projects/{id} docs directly — the
 * projects read rule dropped pmInList() because rules cannot hide the
 * financial / client-contact / membership fields — so the PM's project list
 * comes from the API, which returns only assigned projects and only the
 * operational field allowlist (functions/src/projects/projectDto.ts).
 */
export async function fetchPmProjectsViaApi(): Promise<{ id: string; name: string; status?: string }[]> {
  // Lazy import keeps this module free of the auth/fetch layer for callers
  // (and tests) that only use the pure helpers.
  const { authFetch } = await import('./authFetch');
  const res = await authFetch('/api/projects');
  if (!res.ok) throw new Error(`GET /api/projects failed (${res.status})`);
  const rows: unknown = await res.json();
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((p): p is { id: unknown; name?: unknown; status?: unknown } => !!p && typeof p === 'object' && 'id' in p)
    .map((p) => ({ id: String(p.id), name: typeof p.name === 'string' && p.name ? p.name : String(p.id), status: typeof p.status === 'string' ? p.status : undefined }));
}

/** Project ids the caller is assigned to. PM → GET /api/projects (see
 *  fetchPmProjectsViaApi); designer → the assignedUserIds query the
 *  projects read rule can prove for a designer. */
export async function fetchAssignedProjectIds(
  db: Firestore,
  uid: string,
  rawRole?: unknown,
): Promise<string[]> {
  if (canonicalRole(rawRole) === 'projectManager') {
    return (await fetchPmProjectsViaApi()).map((p) => p.id).sort();
  }
  const [a, b] = await Promise.all([
    getDocs(query(collection(db, 'projects'), where('assignedUserIds', 'array-contains', uid))),
    canonicalRole(rawRole) === 'designer'
      ? getDocs(query(collection(db, 'projects'), where('assignedDesignerId', '==', uid)))
      : Promise.resolve(null),
  ]);
  return [...new Set([...a.docs.map((d) => d.id), ...(b?.docs.map((d) => d.id) ?? [])])].sort();
}

/** Millis from a Firestore Timestamp / Date / ISO string / number (0 if none)
 *  — for client-side sorting of merged per-project rows. */
export function tsMillis(v: any): number {
  if (!v) return 0;
  if (typeof v?.toMillis === 'function') return v.toMillis();
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  const ms = Date.parse(String(v));
  return Number.isFinite(ms) ? ms : 0;
}

export interface ScopedDoc {
  id: string;
  data: DocumentData;
}

/** Stable string for react-query keys. */
export function scopeKey(scope: ProjectScope): string {
  return scope.kind === 'projects' ? `projects:${scope.projectIds.join(',')}` : scope.kind;
}

/** One-shot read of `collectionName` under a scope (same semantics as
 *  listenScoped). 'loading' / 'none' resolve to []. */
export async function getScopedDocs(opts: {
  db: Firestore;
  collectionName: string;
  scope: ProjectScope;
  filters?: QueryConstraint[];
  allModeConstraints?: QueryConstraint[];
}): Promise<ScopedDoc[]> {
  const { db, collectionName, scope, filters = [], allModeConstraints = [] } = opts;
  if (scope.kind === 'loading' || scope.kind === 'none') return [];
  if (scope.kind === 'all') {
    const snap = await getDocs(query(collection(db, collectionName), ...filters, ...allModeConstraints));
    return snap.docs.map((d) => ({ id: d.id, data: d.data() }));
  }
  const snaps = await Promise.all(
    scope.projectIds.map((pid) =>
      getDocs(query(collection(db, collectionName), where('projectId', '==', pid), ...filters)),
    ),
  );
  const merged = new Map<string, ScopedDoc>();
  snaps.forEach((s) => s.docs.forEach((d) => merged.set(d.id, { id: d.id, data: d.data() })));
  return Array.from(merged.values());
}

/**
 * Subscribe to `collectionName` under a scope. `filters` (where/limit) apply
 * in every mode; `allModeConstraints` (orderBy, etc.) only in 'all' mode.
 * Returns an unsubscribe function. 'loading' / 'none' attach nothing; 'none'
 * and an empty project list emit [] once so screens leave their spinner.
 */
export function listenScoped(opts: {
  db: Firestore;
  collectionName: string;
  scope: ProjectScope;
  filters?: QueryConstraint[];
  allModeConstraints?: QueryConstraint[];
  onData: (docs: ScopedDoc[]) => void;
  onError?: (err: unknown) => void;
}): () => void {
  const { db, collectionName, scope, filters = [], allModeConstraints = [], onData, onError } = opts;
  if (scope.kind === 'loading') return () => {};
  if (scope.kind === 'none') {
    onData([]);
    return () => {};
  }
  if (scope.kind === 'all') {
    return onSnapshot(
      query(collection(db, collectionName), ...filters, ...allModeConstraints),
      (snap) => onData(snap.docs.map((d) => ({ id: d.id, data: d.data() }))),
      (err) => onError?.(err),
    );
  }
  if (scope.projectIds.length === 0) {
    onData([]);
    return () => {};
  }
  const perProject = new Map<string, ScopedDoc[]>();
  const emit = () => {
    const merged = new Map<string, ScopedDoc>();
    perProject.forEach((rows) => rows.forEach((r) => merged.set(r.id, r)));
    onData(Array.from(merged.values()));
  };
  const unsubs = scope.projectIds.map((pid) =>
    onSnapshot(
      query(collection(db, collectionName), where('projectId', '==', pid), ...filters),
      (snap) => {
        perProject.set(pid, snap.docs.map((d) => ({ id: d.id, data: d.data() })));
        emit();
      },
      (err) => onError?.(err),
    ),
  );
  return () => unsubs.forEach((u) => u());
}

/** Full sanitized PM project rows (allowlist DTO) via GET /api/projects. */
export async function fetchPmProjectRowsViaApi(): Promise<Record<string, any>[]> {
  const { authFetch } = await import('./authFetch');
  const res = await authFetch('/api/projects');
  if (!res.ok) throw new Error(`GET /api/projects failed (${res.status})`);
  const rows: unknown = await res.json();
  return Array.isArray(rows) ? rows.filter((r): r is Record<string, any> => !!r && typeof r === 'object') : [];
}

/** One sanitized PM project via GET /api/projects/:id (null if 404). */
export async function fetchPmProjectViaApi(id: string): Promise<Record<string, any> | null> {
  const { authFetch } = await import('./authFetch');
  const res = await authFetch(`/api/projects/${encodeURIComponent(id)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET /api/projects/:id failed (${res.status})`);
  const row: unknown = await res.json();
  return row && typeof row === 'object' ? (row as Record<string, any>) : null;
}
