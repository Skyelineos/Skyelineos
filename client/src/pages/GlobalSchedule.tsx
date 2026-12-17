import React, { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../hooks/use-auth';
import { db } from '@/lib/firebase';
import { getScopedDocs, scopeKey } from '@/lib/projectScope';
import { useProjectScope } from '@/hooks/useProjectScope';
import { computeScheduleStats } from '@/lib/schedule/scheduleStats';
import { GlobalScheduleCalendar } from '../components/schedule/GlobalScheduleCalendar';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Calendar, Users, Clock, AlertCircle } from 'lucide-react';
import { AppLayout } from '../components/layout/AppLayout';

export default function GlobalSchedule() {
  const { user } = useAuth();
  // Headline stats come from the SAME scoped task query the calendar below
  // renders (shared react-query cache key), so they can never disagree with
  // the calendar — and are never the old hardcoded 7 / 142 / 23 / 5.
  const scope = useProjectScope();
  const { data: tasks, isLoading: statsLoading, error: statsError } = useQuery<any[]>({
    queryKey: ['/api/tasks/all-active', scopeKey(scope)],
    enabled: scope.kind !== 'loading',
    queryFn: async () => {
      const docs = await getScopedDocs({ db, collectionName: 'tasks', scope });
      return docs.map(d => ({ id: d.id, ...d.data } as any));
    },
    staleTime: 2 * 60 * 1000,
    refetchInterval: 60 * 1000,
    refetchOnWindowFocus: false,
  });
  const stats = useMemo(
    () => (tasks ? computeScheduleStats(tasks) : null),
    [tasks],
  );
  // Unknown is shown as unknown, never as a made-up number or a fake zero.
  const statValue = (n: number | undefined) =>
    statsLoading || statsError || n === undefined ? '—' : String(n);

  if (!user) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <Card className="max-w-md">
          <CardHeader>
            <CardTitle>Authentication Required</CardTitle>
            <CardDescription>Please log in to view the global schedule</CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  return (
    <AppLayout>
    <div className="space-y-6">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="font-heading text-2xl sm:text-3xl font-semibold text-brand-black tracking-tight flex items-center gap-3">
              <Calendar className="w-7 h-7 sm:w-8 sm:h-8" style={{ color: '#C9A96E' }} />
              Global Project Schedule
            </h1>
            <p className="text-gray-600 mt-2">
              View and manage tasks across all your projects in one unified calendar
            </p>
          </div>

          {/* Connection Status */}
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-brand-gold" />
            <span className="text-sm text-brand-dark-gray-blue">
              Calendar data refreshes every minute
            </span>
          </div>
        </div>

        {/* Quick Stats */}
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium">Active Projects</CardTitle>
              <Users className="h-4 w-4 text-muted-foreground" />
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">{statValue(stats?.projectCount)}</div>
              <p className="text-xs text-muted-foreground">
                Projects with tasks on this calendar
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium">Total Tasks</CardTitle>
              <Calendar className="h-4 w-4 text-muted-foreground" />
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">{statValue(stats?.totalTasks)}</div>
              <p className="text-xs text-muted-foreground">
                Across those projects
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium">Due This Week</CardTitle>
              <Clock className="h-4 w-4 text-muted-foreground" />
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">{statValue(stats?.dueThisWeek)}</div>
              <p className="text-xs text-muted-foreground">
                Open tasks ending in the next 7 days
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium">Overdue</CardTitle>
              <AlertCircle className="h-4 w-4 text-muted-foreground" />
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold text-red-600">{statValue(stats?.overdue)}</div>
              <p className="text-xs text-muted-foreground">
                Open tasks past their end date
              </p>
            </CardContent>
          </Card>
        </div>

        {/* Main Calendar */}
        <div className="h-[700px]">
          <GlobalScheduleCalendar />
        </div>

        {/* Legend */}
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
          </CardContent>
        </Card>
    </div>
    </AppLayout>
  );
}