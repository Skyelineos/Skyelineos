// Cross-job schedule + sub capacity — pure logic over real task docs.
//
// Honesty rules: a task with no usable date is counted as "date unknown",
// never dropped or given an invented date; an unassigned task lands in an
// explicit Unassigned bucket; crew capacity is reported as unknown unless a
// real capacity number is supplied — load is shown, headroom is not invented.
import { normalizeTaskStatus, type TaskStatus } from '@/lib/taskStatus';

export interface RawTask {
  id: string;
  title?: string;
  name?: string;
  projectId?: string | number | null;
  projectName?: string | null;
  status?: string | null;
  priority?: string | null;
  startDate?: unknown;
  endDate?: unknown;
  dueDate?: unknown;
  assignedToId?: string | null;
  assignedToName?: string | null;
  assignedTo?: string | null;
  subcontractorId?: string | null;
  subcontractorName?: string | null;
  [key: string]: unknown;
}

export interface NormalizedTask {
  id: string;
  title: string;
  projectId: string | null;
  projectName: string | null;
  status: TaskStatus;
  isOpen: boolean;
  startMs: number | null;
  endMs: number | null;
  assigneeId: string | null;
  assigneeName: string | null;
}

/** Millis from Timestamp-like / Date / ISO string / number; null if unknown. */
export function dateMs(v: unknown): number | null {
  if (v == null || v === '') return null;
  if (typeof v === 'object') {
    const o = v as any;
    if (typeof o.toMillis === 'function') {
      const ms = o.toMillis();
      return Number.isFinite(ms) ? ms : null;
    }
    if (typeof o.seconds === 'number') return o.seconds * 1000;
    if (v instanceof Date) {
      const ms = v.getTime();
      return Number.isFinite(ms) ? ms : null;
    }
    return null;
  }
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const ms = Date.parse(String(v));
  return Number.isFinite(ms) ? ms : null;
}

export function normalizeTask(
  raw: RawTask,
  projectNames: ReadonlyMap<string, string> = new Map()
): NormalizedTask {
  const projectId =
    raw.projectId != null && String(raw.projectId) !== ''
      ? String(raw.projectId)
      : null;
  const status = normalizeTaskStatus(raw.status);
  const endMs = dateMs(raw.endDate) ?? dateMs(raw.dueDate);
  const startMs = dateMs(raw.startDate) ?? endMs;
  return {
    id: String(raw.id),
    title: raw.title || raw.name || 'Untitled task',
    projectId,
    projectName:
      raw.projectName ||
      (projectId ? projectNames.get(projectId) ?? null : null),
    status,
    isOpen: status !== 'done',
    startMs,
    endMs,
    assigneeId: raw.assignedToId || raw.subcontractorId || null,
    assigneeName:
      raw.assignedToName || raw.subcontractorName || raw.assignedTo || null,
  };
}

export interface CrossJobSummary {
  totalTasks: number;
  openTasks: number;
  /** Distinct projects that actually have tasks (not a portfolio guess). */
  projectsWithTasks: number;
  projectIds: string[];
  overdueOpen: number;
  dueThisWeekOpen: number;
  inProgress: number;
  blocked: number;
  /** Open tasks with no usable date — shown, not hidden. */
  unknownDateOpen: number;
  /** Tasks with no project link. */
  unknownProject: number;
  unassignedOpen: number;
  perProject: {
    projectId: string | null;
    projectName: string;
    open: number;
    overdue: number;
    unknownDate: number;
    nextDueMs: number | null;
  }[];
}

const DAY = 24 * 60 * 60 * 1000;

export function summarizeCrossJob(
  tasks: NormalizedTask[],
  nowMs: number
): CrossJobSummary {
  const open = tasks.filter((t) => t.isOpen);
  const weekEnd = nowMs + 7 * DAY;
  const perProjectMap = new Map<string, CrossJobSummary['perProject'][number]>();
  for (const t of tasks) {
    const key = t.projectId ?? '__unknown__';
    let row = perProjectMap.get(key);
    if (!row) {
      row = {
        projectId: t.projectId,
        projectName: t.projectName || (t.projectId ? `Project ${t.projectId}` : 'No project linked'),
        open: 0, overdue: 0, unknownDate: 0, nextDueMs: null,
      };
      perProjectMap.set(key, row);
    }
    if (t.isOpen) {
      row.open += 1;
      if (t.endMs === null) row.unknownDate += 1;
      else {
        if (t.endMs < nowMs) row.overdue += 1;
        if (row.nextDueMs === null || t.endMs < row.nextDueMs) row.nextDueMs = t.endMs;
      }
    }
  }
  const projectIds = [
    ...new Set(tasks.map((t) => t.projectId).filter((p): p is string => !!p)),
  ];
  return {
    totalTasks: tasks.length,
    openTasks: open.length,
    projectsWithTasks: projectIds.length,
    projectIds,
    overdueOpen: open.filter((t) => t.endMs !== null && t.endMs < nowMs).length,
    dueThisWeekOpen: open.filter(
      (t) => t.endMs !== null && t.endMs >= nowMs && t.endMs <= weekEnd
    ).length,
    inProgress: open.filter((t) => t.status === 'in_progress').length,
    blocked: open.filter((t) => t.status === 'blocked').length,
    unknownDateOpen: open.filter((t) => t.endMs === null).length,
    unknownProject: tasks.filter((t) => !t.projectId).length,
    unassignedOpen: open.filter((t) => !t.assigneeId && !t.assigneeName).length,
    perProject: [...perProjectMap.values()].sort(
      (a, b) => b.overdue - a.overdue || b.open - a.open
    ),
  };
}

// ── Sub / assignee capacity ──────────────────────────────────────────────────

export interface AssigneeLoad {
  assigneeId: string | null;
  assigneeName: string;
  /** Distinct jobs this assignee has open tasks on. */
  jobCount: number;
  jobNames: string[];
  openTasks: number;
  overdueTasks: number;
  /** Open tasks ending within the next 14 days (dated ones only). */
  dueNext14Days: number;
  /** Open tasks with no date — load we cannot place on a calendar. */
  unknownDateTasks: number;
  /** Pairs of dated open tasks whose ranges overlap (double-booking signal). */
  overlappingPairs: number;
  /** Real capacity if supplied by caller; null = unknown, never invented. */
  capacityJobs: number | null;
  overCapacity: boolean | null;
}

/**
 * Load per assignee from real assigned tasks. `capacityByAssigneeId` is the
 * only source of capacity; without it overCapacity is null (unknown).
 */
export function assigneeCapacity(
  tasks: NormalizedTask[],
  nowMs: number,
  capacityByAssigneeId: ReadonlyMap<string, number> = new Map()
): AssigneeLoad[] {
  const groups = new Map<string, NormalizedTask[]>();
  for (const t of tasks) {
    if (!t.isOpen) continue;
    const key = t.assigneeId || (t.assigneeName ? `name:${t.assigneeName}` : '__unassigned__');
    const arr = groups.get(key) || [];
    arr.push(t);
    groups.set(key, arr);
  }
  const out: AssigneeLoad[] = [];
  for (const [key, rows] of groups) {
    const first = rows[0];
    const jobs = new Map<string, string>();
    for (const t of rows) {
      if (t.projectId) jobs.set(t.projectId, t.projectName || `Project ${t.projectId}`);
    }
    const dated = rows.filter((t) => t.startMs !== null && t.endMs !== null);
    let overlappingPairs = 0;
    for (let i = 0; i < dated.length; i++) {
      for (let j = i + 1; j < dated.length; j++) {
        const a = dated[i], b = dated[j];
        if (a.projectId && a.projectId === b.projectId) continue;
        if (a.startMs! <= b.endMs! && b.startMs! <= a.endMs!) overlappingPairs += 1;
      }
    }
    const capacityJobs =
      first.assigneeId && capacityByAssigneeId.has(first.assigneeId)
        ? capacityByAssigneeId.get(first.assigneeId)!
        : null;
    out.push({
      assigneeId: key === '__unassigned__' ? null : first.assigneeId,
      assigneeName:
        key === '__unassigned__'
          ? 'Unassigned'
          : first.assigneeName || first.assigneeId || 'Unknown assignee',
      jobCount: jobs.size,
      jobNames: [...jobs.values()].sort(),
      openTasks: rows.length,
      overdueTasks: rows.filter((t) => t.endMs !== null && t.endMs < nowMs).length,
      dueNext14Days: rows.filter(
        (t) => t.endMs !== null && t.endMs >= nowMs && t.endMs <= nowMs + 14 * DAY
      ).length,
      unknownDateTasks: rows.filter((t) => t.endMs === null).length,
      overlappingPairs,
      capacityJobs,
      overCapacity: capacityJobs === null ? null : jobs.size > capacityJobs,
    });
  }
  return out.sort(
    (a, b) =>
      Number(a.assigneeName === 'Unassigned') - Number(b.assigneeName === 'Unassigned') ||
      b.jobCount - a.jobCount ||
      b.openTasks - a.openTasks
  );
}

// ── Project Gantt → global schedule ─────────────────────────────────────────
// Gantt tasks live in schedules/{projectId}.tasks (nested WbsTask[]), while
// the global calendar historically read only top-level `tasks` — so a job's
// Gantt never appeared globally. Flatten + merge here (pure, tested); the
// fetch lives in lib/schedule/globalTasks.ts. A top-level task wins a
// duplicate (same project + title + dates) because it is drag-editable.
export interface GanttTaskLike {
  id?: string;
  name?: string;
  startDate?: string;
  endDate?: string;
  progress?: number;
  status?: string;
  children?: GanttTaskLike[];
  [key: string]: unknown;
}

export function flattenGanttTasks(
  projectId: string,
  projectName: string | null,
  tasks: GanttTaskLike[] | null | undefined,
): RawTask[] {
  const out: RawTask[] = [];
  const walk = (rows: GanttTaskLike[]) => {
    for (const t of rows || []) {
      const progress = Number(t.progress) || 0;
      out.push({
        id: `gantt:${projectId}:${t.id || t.name || out.length}`,
        title: t.name || 'Untitled task',
        name: t.name || 'Untitled task',
        projectId,
        projectName,
        startDate: t.startDate || null,
        endDate: t.endDate || null,
        progress,
        status: progress >= 100 ? 'done'
          : t.status === 'delayed' ? 'blocked'
          : progress > 0 ? 'in_progress' : 'todo',
        source: 'gantt',
      } as RawTask);
      if (Array.isArray(t.children)) walk(t.children);
    }
  };
  walk(tasks || []);
  return out;
}

const mergeKey = (t: RawTask) => [
  String(t.projectId ?? ''),
  String(t.title || t.name || '').trim().toLowerCase(),
  String(t.startDate ?? '').slice(0, 10),
  String(t.endDate ?? t.dueDate ?? '').slice(0, 10),
].join('|');

export function mergeGlobalTasks(topLevel: RawTask[], gantt: RawTask[]): RawTask[] {
  const seen = new Set(topLevel.map(mergeKey));
  return [...topLevel, ...gantt.filter((t) => !seen.has(mergeKey(t)))];
}
