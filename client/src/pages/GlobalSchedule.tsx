import React, { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../hooks/use-auth';
import { GlobalScheduleCalendar } from '../components/schedule/GlobalScheduleCalendar';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../components/ui/card';
import { Calendar, Users, Clock, AlertCircle, HelpCircle } from 'lucide-react';
import { AppLayout } from '../components/layout/AppLayout';
import { db } from '@/lib/firebase';
import { getScopedDocs, scopeKey } from '@/lib/projectScope';
import { useProjectScope, useScopedProjectList } from '@/hooks/useProjectScope';
import {
  assigneeCapacity,
  normalizeTask,
  summarizeCrossJob,
} from '@/lib/schedule/crossJob';

// Cross-job schedule: every number below is computed from the real `tasks`
// collection under the caller's project scope. Unknowns (tasks with no date,
// no project, or no assignee; crew capacity we have no data for) are shown
// as unknown — never replaced with a plausible-looking number.
export default function GlobalSchedule() {
  const { user } = useAuth();
  const scope = useProjectScope();
  const projectList = useScopedProjectList();

  // Same query key as GlobalScheduleCalendar so both share one fetch.
  const {
    data: rawTasks = [],
    isLoading,
    error,
  } = useQuery<any[]>({
    queryKey: ['/api/tasks/all-active', scopeKey(scope)],
    enabled: scope.kind !== 'loading',
    queryFn: async () => {
      const docs = await getScopedDocs({ db, collectionName: 'tasks', scope });
      return docs.map((d) => ({ id: d.id, ...d.data }));
    },
    retry: 2,
    staleTime: 2 * 60 * 1000,
    refetchInterval: 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const { summary, capacity } = useMemo(() => {
    const names = new Map(projectList.map((p) => [p.id, p.name]));
    const tasks = rawTasks.map((t) => normalizeTask(t, names));
    const now = Date.now();
    return {
      summary: summarizeCrossJob(tasks, now),
      // No crew-capacity data exists in the app yet, so capacity stays
      // unknown (null) and only real assigned load is shown.
      capacity: assigneeCapacity(tasks, now),
    };
  }, [rawTasks, projectList]);

  if (!user) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <Card className="max-w-md">
          <CardHeader>
            <CardTitle>Authentication Required</CardTitle>
            <CardDescription>
              Please log in to view the global schedule
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  const stat = (v: number) => (isLoading ? '…' : String(v));

  return (
    <AppLayout>
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="font-heading text-2xl sm:text-3xl font-semibold text-brand-black tracking-tight flex items-center gap-3">
              <Calendar
                className="w-7 h-7 sm:w-8 sm:h-8"
                style={{ color: '#C9A96E' }}
              />
              Global Project Schedule
            </h1>
            <p className="text-gray-600 mt-2">
              Every job's real tasks in one view
              {scope.kind === 'projects'
                ? ' (scoped to your assigned projects)'
                : ''}
              .
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-brand-gold" />
            <span className="text-sm text-brand-dark-gray-blue">
              Calendar data refreshes every minute
            </span>
          </div>
        </div>

        {error ? (
          <Card>
            <CardContent className="py-6 text-red-600">
              Could not load schedule data. Numbers below would be guesses, so
              none are shown.
            </CardContent>
          </Card>
        ) : (
          <>
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <Card>
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <CardTitle className="text-sm font-medium">
                    Jobs with tasks
                  </CardTitle>
                  <Users className="h-4 w-4 text-muted-foreground" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold">
                    {stat(summary.projectsWithTasks)}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {summary.unknownProject
                      ? `${summary.unknownProject} task(s) have no project linked`
                      : 'Every task is linked to a job'}
                  </p>
                </CardContent>
              </Card>
              <Card>
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <CardTitle className="text-sm font-medium">
                    Open tasks
                  </CardTitle>
                  <Calendar className="h-4 w-4 text-muted-foreground" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold">
                    {stat(summary.openTasks)}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    of {summary.totalTasks} total · {summary.inProgress} in
                    progress
                    {summary.blocked ? ` · ${summary.blocked} blocked` : ''}
                  </p>
                </CardContent>
              </Card>
              <Card>
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <CardTitle className="text-sm font-medium">
                    Due this week
                  </CardTitle>
                  <Clock className="h-4 w-4 text-muted-foreground" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold">
                    {stat(summary.dueThisWeekOpen)}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {summary.overdueOpen} overdue
                  </p>
                </CardContent>
              </Card>
              <Card>
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <CardTitle className="text-sm font-medium">
                    Date unknown
                  </CardTitle>
                  <HelpCircle className="h-4 w-4 text-muted-foreground" />
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold text-amber-600">
                    {stat(summary.unknownDateOpen)}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Open tasks with no date — not on the calendar below
                    {summary.unassignedOpen
                      ? ` · ${summary.unassignedOpen} unassigned`
                      : ''}
                  </p>
                </CardContent>
              </Card>
            </div>

            {!isLoading && summary.totalTasks === 0 && (
              <Card>
                <CardContent className="py-6 text-gray-600">
                  No tasks found in your scope yet. When jobs get schedule
                  tasks, they will show here — nothing is estimated in the
                  meantime.
                </CardContent>
              </Card>
            )}

            {summary.perProject.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-lg">Jobs at a glance</CardTitle>
                  <CardDescription>
                    Open work per job, worst overdue first.
                  </CardDescription>
                </CardHeader>
                <CardContent className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-gray-500 border-b">
                        <th className="py-2 pr-4 font-medium">Job</th>
                        <th className="py-2 pr-4 font-medium">Open</th>
                        <th className="py-2 pr-4 font-medium">Overdue</th>
                        <th className="py-2 pr-4 font-medium">No date</th>
                        <th className="py-2 font-medium">Next due</th>
                      </tr>
                    </thead>
                    <tbody>
                      {summary.perProject.map((row) => (
                        <tr
                          key={row.projectId ?? 'unknown'}
                          className="border-b last:border-0"
                        >
                          <td className="py-2 pr-4 font-medium">
                            {row.projectName}
                          </td>
                          <td className="py-2 pr-4">{row.open}</td>
                          <td
                            className={`py-2 pr-4 ${row.overdue ? 'text-red-600 font-semibold' : ''}`}
                          >
                            {row.overdue}
                          </td>
                          <td className="py-2 pr-4">{row.unknownDate}</td>
                          <td className="py-2">
                            {row.nextDueMs
                              ? new Date(row.nextDueMs).toLocaleDateString()
                              : 'unknown'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader>
                <CardTitle className="text-lg flex items-center gap-2">
                  <Users className="w-5 h-5" /> Sub / assignee load
                </CardTitle>
                <CardDescription>
                  Real assigned jobs and open tasks per assignee. Crew
                  capacity is not tracked in SkyelineOS yet, so headroom is
                  unknown — load only, no invented limits.
                </CardDescription>
              </CardHeader>
              <CardContent className="overflow-x-auto">
                {capacity.length === 0 ? (
                  <p className="text-sm text-gray-500">
                    No open assigned tasks in scope.
                  </p>
                ) : (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-gray-500 border-b">
                        <th className="py-2 pr-4 font-medium">Assignee</th>
                        <th className="py-2 pr-4 font-medium">Jobs</th>
                        <th className="py-2 pr-4 font-medium">Open tasks</th>
                        <th className="py-2 pr-4 font-medium">Overdue</th>
                        <th className="py-2 pr-4 font-medium">Due ≤14d</th>
                        <th className="py-2 pr-4 font-medium">No date</th>
                        <th className="py-2 font-medium">Overlap</th>
                      </tr>
                    </thead>
                    <tbody>
                      {capacity.map((row) => (
                        <tr
                          key={row.assigneeId || row.assigneeName}
                          className="border-b last:border-0"
                        >
                          <td className="py-2 pr-4">
                            <span className="font-medium">
                              {row.assigneeName}
                            </span>
                            {row.jobNames.length > 0 && (
                              <span className="block text-xs text-gray-400">
                                {row.jobNames.join(' · ')}
                              </span>
                            )}
                          </td>
                          <td className="py-2 pr-4">{row.jobCount}</td>
                          <td className="py-2 pr-4">{row.openTasks}</td>
                          <td
                            className={`py-2 pr-4 ${row.overdueTasks ? 'text-red-600 font-semibold' : ''}`}
                          >
                            {row.overdueTasks}
                          </td>
                          <td className="py-2 pr-4">{row.dueNext14Days}</td>
                          <td className="py-2 pr-4">
                            {row.unknownDateTasks}
                          </td>
                          <td className="py-2">
                            {row.overlappingPairs
                              ? `${row.overlappingPairs} overlapping pair(s) across jobs`
                              : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </CardContent>
            </Card>
          </>
        )}

        <div className="h-[700px]">
          <GlobalScheduleCalendar />
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Legend</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
              <div className="flex items-center gap-2">
                <div className="w-4 h-4 bg-gray-500 rounded"></div>
                <span>Not Started</span>
              </div>
              <div className="flex items-center gap-2">
                <div className="w-4 h-4 bg-orange-500 rounded"></div>
                <span>In Progress</span>
              </div>
              <div className="flex items-center gap-2">
                <div className="w-4 h-4 bg-green-500 rounded"></div>
                <span>Completed</span>
              </div>
              <div className="flex items-center gap-2">
                <div className="w-4 h-4 bg-red-500 rounded"></div>
                <span>On Hold</span>
              </div>
            </div>
            <p className="text-xs text-gray-400 mt-3 flex items-center gap-1">
              <AlertCircle className="w-3.5 h-3.5" />
              Tasks without dates cannot appear on the calendar; they are
              counted in “Date unknown” above.
            </p>
          </CardContent>
        </Card>
      </div>
    </AppLayout>
  );
}
