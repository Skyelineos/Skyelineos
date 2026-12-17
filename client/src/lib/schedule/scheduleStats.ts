// Real Global Schedule headline stats (UX audit P0-1, Dec 17 2026).
// These replace the hardcoded 7 / 142 / 23 / 5 that sat above the calendar.
// Computed from the exact task list the calendar renders, so the numbers can
// never disagree with what is on screen.

export interface ScheduleStatTask {
  projectId?: string | number | null;
  status?: string | null;
  endDate?: string | null;
  dueDate?: string | null;
}

export interface ScheduleStats {
  /** Distinct projects that have at least one task in the list. */
  projectCount: number;
  totalTasks: number;
  /** Open tasks ending within the next 7 days (today included). */
  dueThisWeek: number;
  /** Open tasks whose end date is already past. */
  overdue: number;
}

const DONE = new Set(['complete', 'completed', 'done', 'cancelled', 'canceled']);

export function isTaskDone(status?: string | null): boolean {
  return DONE.has((status || '').trim().toLowerCase());
}

function taskEnd(task: ScheduleStatTask): Date | null {
  const raw = task.endDate || task.dueDate;
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function computeScheduleStats(
  tasks: ScheduleStatTask[],
  now: Date = new Date(),
): ScheduleStats {
  const projects = new Set<string>();
  let dueThisWeek = 0;
  let overdue = 0;
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekOut = new Date(startOfToday.getTime() + 7 * 24 * 60 * 60 * 1000);

  for (const task of tasks) {
    if (task.projectId !== undefined && task.projectId !== null && task.projectId !== '') {
      projects.add(String(task.projectId));
    }
    if (isTaskDone(task.status)) continue;
    const end = taskEnd(task);
    if (!end) continue;
    if (end < startOfToday) overdue += 1;
    else if (end < weekOut) dueThisWeek += 1;
  }

  return {
    projectCount: projects.size,
    totalTasks: tasks.length,
    dueThisWeek,
    overdue,
  };
}
