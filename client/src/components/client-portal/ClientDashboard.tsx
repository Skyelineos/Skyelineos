import { useQuery } from '@tanstack/react-query';
import { collection, query, where, getDocs, getDoc, doc, orderBy, limit } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { knownProgress, formatProgress, progressBarValue } from '@/lib/projectProgress';
import {
  CheckCircle2, Clock, AlertTriangle, ChevronRight,
  Calendar, DollarSign, Home, Wrench, Palette, Sparkles,
  TrendingUp, ClipboardCheck, Timer
} from 'lucide-react';

import { CLIENT_PHASES as PHASES } from '@/lib/clientPhases';

interface ClientDashboardProps {
  projectId: string;
  project: any;
  onNavigate: (tab: string) => void;
}

export default function ClientDashboard({ projectId, project, onNavigate }: ClientDashboardProps) {
  // Pending selections needing approval
  const { data: selections = [] } = useQuery<any>({
    queryKey: ['selections', projectId],
    queryFn: async () => {
      const snap = await getDocs(
        query(collection(db, 'projects', projectId, 'selections'), orderBy('createdAt', 'asc'))
      );
      return snap.docs.map(d => ({ id: d.id, ...d.data() })) as any[];
    },
    enabled: !!projectId,
  });

  // Pending change orders needing client decision
  const { data: changeOrders = [] } = useQuery<any>({
    queryKey: ['changeOrders', projectId],
    queryFn: async () => {
      // Top-level `changeOrders` keyed by projectId (canonical location).
      const snap = await getDocs(
        query(collection(db, 'changeOrders'), where('projectId', '==', projectId))
      );
      return snap.docs.map(d => ({ id: d.id, ...d.data() })) as any[];
    },
    enabled: !!projectId,
  });

  // Design Discovery / Style Quiz progress — drives the dashboard card's CTA.
  // Stored at projects/{id}/stylePreferences/quiz: a `completedAt` means the
  // homeowner finished the guided flow, saved `answers` without completion means
  // they're mid-flow, and a missing doc means they haven't started. A read
  // failure falls back to 'not_started' so the card still invites them in.
  const { data: designState = 'not_started' } = useQuery<'not_started' | 'in_progress' | 'completed'>({
    queryKey: ['styleQuiz', projectId],
    queryFn: async () => {
      const snap = await getDoc(doc(db, 'projects', projectId, 'stylePreferences', 'quiz'));
      if (!snap.exists()) return 'not_started';
      const d = snap.data() as any;
      if (d.completedAt) return 'completed';
      if (d.answers && Object.keys(d.answers).length > 0) return 'in_progress';
      return 'not_started';
    },
    enabled: !!projectId,
  });

  const designCta =
    designState === 'completed' ? 'View My Design Profile'
    : designState === 'in_progress' ? 'Continue Design Discovery'
    : 'Start Design Discovery';

  // ── Date helpers ──────────────────────────────────────────────────────────
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const toDate = (v: any): Date | null =>
    v?.seconds ? new Date(v.seconds * 1000) : v ? new Date(v) : null;
  const dayDiff = (d: Date | null): number | null =>
    d ? Math.round((d.getTime() - today.getTime()) / 86400000) : null;
  const fmtShort = (d: Date | null) =>
    d ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '—';

  // A selection still needs the homeowner when it isn't Approved yet. The
  // canonical field is `clientApprovalStatus` (enum); fall back to the legacy
  // `status` for any older docs.
  const isUnapproved = (s: any) => {
    const st = s.clientApprovalStatus || s.status || 'Pending Options';
    return st !== 'Approved' && st !== 'approved';
  };
  const pendingSelections = selections.filter(isUnapproved);
  const pendingChangeOrders = changeOrders.filter((c: any) => c.status === 'pending');
  const totalActions = pendingSelections.length + pendingChangeOrders.length;

  // ── Decisions due (#3) — unapproved selections ordered by due date, with
  //    overdue / due-soon urgency so the homeowner stays on schedule. ─────────
  const decisionsDue = pendingSelections
    .map((s: any) => ({ ...s, _due: toDate(s.dueDate) }))
    .sort((a: any, b: any) => (a._due?.getTime() ?? Infinity) - (b._due?.getTime() ?? Infinity));
  const overdueDecisions = decisionsDue.filter((s: any) => {
    const dd = dayDiff(s._due);
    return dd !== null && dd < 0;
  });

  // ── Up next on site (#2) — trades from the published estimate schedule that
  //    are in progress or upcoming, soonest first. ─────────────────────────────
  const allTrades = (project?.estimatedSchedule?.phases || []).flatMap((p: any) =>
    (p.trades || []).map((t: any) => ({ ...t, phaseName: p.phase })),
  );
  const upcomingTrades = allTrades
    .map((t: any) => ({ ...t, _start: toDate(t.startDate), _end: toDate(t.endDate) }))
    .filter((t: any) => (t._end ? t._end >= today : !!t._start))
    .sort((a: any, b: any) => (a._start?.getTime() ?? 0) - (b._start?.getTime() ?? 0))
    .slice(0, 5);

  const progress = knownProgress(project?.progress); // null = not set, never fake 0%
  const currentPhase = project?.currentPhase || 'Pre-Construction';
  const phaseIndex = PHASES.indexOf(currentPhase);
  const budget = project?.budget ?? 0;
  const approvedChanges = changeOrders
    .filter((c: any) => c.status === 'approved')
    .reduce((sum: number, c: any) => sum + (c.amount || 0), 0);
  const currentTotal = budget + approvedChanges;

  const startDate = project?.startDate ? new Date(project.startDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—';
  const estCompletion = project?.estimatedCompletion ? new Date(project.estimatedCompletion).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—';

  // Days to estimated completion
  const daysToCompletion: number | null = (() => {
    if (!project?.estimatedCompletion) return null;
    const target = new Date(project.estimatedCompletion);
    target.setHours(0, 0, 0, 0);
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    return Math.ceil((target.getTime() - now.getTime()) / 86400000);
  })();

  return (
    <div className="p-6 space-y-6">

      {/* ── Three-Pillar Quick Stats ─────────────────────────────────── */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {/* Pillar 1: Financial Health */}
        <button
          onClick={() => onNavigate('financials')}
          className="group text-left rounded-2xl border p-4 transition-all hover:shadow-md hover:-translate-y-0.5"
          style={{ backgroundColor: '#FAFAF6', borderColor: 'rgba(201,169,110,0.3)' }}
        >
          <div className="flex items-center gap-2 mb-2">
            <div className="w-8 h-8 rounded-lg flex items-center justify-center"
              style={{ backgroundColor: 'rgba(201,169,110,0.12)' }}>
              <DollarSign className="w-4 h-4" style={{ color: '#C9A96E' }} />
            </div>
            <span className="text-xs font-medium uppercase tracking-widest text-gray-500">Financials</span>
          </div>
          <p className="font-heading text-2xl font-bold text-gray-900">
            {currentTotal > 0 ? `$${(currentTotal / 1000).toFixed(0)}k` : '—'}
          </p>
          <p className="text-xs text-gray-500 mt-0.5">Contract value</p>
          <div className="mt-2 flex items-center gap-1 text-xs font-medium group-hover:underline"
            style={{ color: '#8a6a3a' }}>
            View financials <ChevronRight className="w-3 h-3" />
          </div>
        </button>

        {/* Pillar 2: Timeline */}
        <button
          onClick={() => onNavigate('schedule')}
          className="group text-left rounded-2xl border p-4 transition-all hover:shadow-md hover:-translate-y-0.5"
          style={{ backgroundColor: '#FAFAF6', borderColor: 'rgba(201,169,110,0.3)' }}
        >
          <div className="flex items-center gap-2 mb-2">
            <div className="w-8 h-8 rounded-lg flex items-center justify-center"
              style={{ backgroundColor: 'rgba(201,169,110,0.12)' }}>
              <TrendingUp className="w-4 h-4" style={{ color: '#C9A96E' }} />
            </div>
            <span className="text-xs font-medium uppercase tracking-widest text-gray-500">Timeline</span>
          </div>
          <p className="font-heading text-2xl font-bold text-gray-900">
            {daysToCompletion !== null
              ? daysToCompletion < 0 ? 'Past est.' : `${daysToCompletion}d`
              : progress !== null ? `${progress}%`
              : '—'}
          </p>
          <p className="text-xs text-gray-500 mt-0.5">
            {daysToCompletion !== null
              ? daysToCompletion < 0 ? 'Past estimate' : 'Days to completion'
              : 'Build progress'}
          </p>
          <div className="mt-2 flex items-center gap-1 text-xs font-medium group-hover:underline"
            style={{ color: '#8a6a3a' }}>
            View schedule <ChevronRight className="w-3 h-3" />
          </div>
        </button>

        {/* Pillar 3: Open Decisions */}
        <button
          onClick={() => onNavigate('decisions')}
          className="group text-left rounded-2xl border p-4 transition-all hover:shadow-md hover:-translate-y-0.5"
          style={{
            backgroundColor: totalActions > 0 ? '#fffbeb' : '#FAFAF6',
            borderColor: totalActions > 0 ? 'rgba(217,119,6,0.4)' : 'rgba(201,169,110,0.3)',
          }}
        >
          <div className="flex items-center gap-2 mb-2">
            <div className="w-8 h-8 rounded-lg flex items-center justify-center"
              style={{ backgroundColor: totalActions > 0 ? 'rgba(217,119,6,0.1)' : 'rgba(201,169,110,0.12)' }}>
              <ClipboardCheck className="w-4 h-4"
                style={{ color: totalActions > 0 ? '#d97706' : '#C9A96E' }} />
            </div>
            <span className="text-xs font-medium uppercase tracking-widest text-gray-500">Decisions</span>
          </div>
          <p className="font-heading text-2xl font-bold"
            style={{ color: totalActions > 0 ? '#d97706' : '#141414' }}>
            {totalActions}
          </p>
          <p className="text-xs mt-0.5"
            style={{ color: totalActions > 0 ? '#92400e' : '#6b7280' }}>
            {totalActions === 0 ? 'All caught up 🎉' :
             totalActions === 1 ? 'Item needs your input' :
             'Items need your input'}
          </p>
          <div className="mt-2 flex items-center gap-1 text-xs font-medium group-hover:underline"
            style={{ color: totalActions > 0 ? '#92400e' : '#8a6a3a' }}>
            {totalActions > 0 ? 'Make decisions' : 'View all'} <ChevronRight className="w-3 h-3" />
          </div>
        </button>
      </div>

      {/* Action Items Banner */}
      {totalActions > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <AlertTriangle className="h-5 w-5 text-amber-600 flex-shrink-0" />
            <div>
              <p className="text-sm font-semibold text-amber-800">
                {totalActions} item{totalActions > 1 ? 's' : ''} need{totalActions === 1 ? 's' : ''} your attention
              </p>
              <p className="text-xs text-amber-600 mt-0.5">
                {pendingSelections.length > 0 && `${pendingSelections.length} selection${pendingSelections.length > 1 ? 's' : ''} to review`}
                {pendingSelections.length > 0 && pendingChangeOrders.length > 0 && ' · '}
                {pendingChangeOrders.length > 0 && `${pendingChangeOrders.length} change order${pendingChangeOrders.length > 1 ? 's' : ''} to approve`}
              </p>
            </div>
          </div>
          <div className="flex gap-2">
            {pendingSelections.length > 0 && (
              <Button size="sm" variant="outline" className="text-amber-700 border-amber-300" onClick={() => onNavigate('selections')}>
                Review Selections <ChevronRight className="h-3 w-3 ml-1" />
              </Button>
            )}
            {pendingChangeOrders.length > 0 && (
              <Button size="sm" variant="outline" className="text-amber-700 border-amber-300" onClick={() => onNavigate('change-orders')}>
                Review Changes <ChevronRight className="h-3 w-3 ml-1" />
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Project Progress */}
      <Card>
        <CardContent className="p-6">
          <div className="flex items-start justify-between mb-4">
            <div>
              <h2 className="text-xl font-bold text-gray-900">{project?.name || 'Your Project'}</h2>
              <p className="text-sm text-gray-500 mt-0.5">{project?.address}{project?.city ? `, ${project.city}` : ''}</p>
            </div>
            <Badge style={{ backgroundColor: '#C9A96E22', color: '#92713A', border: '1px solid #C9A96E55' }}>
              {project?.stage?.replace('_', ' ') || 'Active'}
            </Badge>
          </div>

          <div className="space-y-2 mb-4">
            <div className="flex justify-between text-sm">
              <span className="text-gray-600 font-medium">Overall Progress</span>
              <span className="font-semibold text-gray-900">{formatProgress(progress)}</span>
            </div>
            <Progress value={progressBarValue(progress)} className="h-3" />
          </div>

          {/* Phase Timeline */}
          <div className="mt-5">
            <p className="text-xs text-gray-500 mb-2 font-medium uppercase tracking-wide">Build Phases</p>
            <div className="flex gap-1 flex-wrap">
              {PHASES.map((phase, i) => (
                <div key={phase} className={`text-xs px-2 py-1 rounded-full font-medium ${
                  i < phaseIndex ? 'bg-green-100 text-green-700' :
                  i === phaseIndex ? 'text-white' :
                  'bg-gray-100 text-gray-400'
                }`} style={i === phaseIndex ? { backgroundColor: '#C9A96E', color: '#141414' } : {}}>
                  {i < phaseIndex ? '✓ ' : ''}{phase}
                </div>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Up Next + Decisions Due */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Up Next on Site (#2) */}
        <Card>
          <CardContent className="p-5">
            <div className="flex items-center gap-2 mb-3">
              <div className="w-8 h-8 rounded-lg flex items-center justify-center" style={{ backgroundColor: '#C9A96E22' }}>
                <Wrench className="h-4 w-4" style={{ color: '#92713A' }} />
              </div>
              <h3 className="text-sm font-bold text-gray-900">Up Next on Site</h3>
              {(() => {
                const at = project?.estimatedSchedulePublishedAt;
                const ms = at?.toMillis?.() ?? (at ? Date.parse(at) : NaN);
                return Number.isFinite(ms) ? (
                  <span className="text-[11px] text-gray-400 ml-auto">Updated {fmtShort(new Date(ms))}</span>
                ) : null;
              })()}
            </div>
            {upcomingTrades.length === 0 ? (
              <p className="text-sm text-gray-400 py-4 text-center">
                Your schedule will appear here once your timeline is published.
              </p>
            ) : (
              <div className="space-y-2.5">
                {upcomingTrades.map((t: any, i: number) => {
                  const startIn = dayDiff(t._start);
                  const inProgress = t._start && t._end && t._start <= today && t._end >= today;
                  return (
                    <div key={i} className="flex items-center gap-3">
                      <div className={`w-2 h-2 rounded-full flex-shrink-0 ${inProgress ? 'bg-green-500' : 'bg-gray-300'}`} />
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium text-gray-900 truncate">{t.trade}</p>
                        <p className="text-xs text-gray-400">{t.phaseName}</p>
                      </div>
                      <div className="text-right flex-shrink-0">
                        {inProgress ? (
                          <span className="text-xs font-semibold text-green-600">In progress</span>
                        ) : startIn !== null && startIn >= 0 ? (
                          <span className="text-xs text-gray-500">
                            {startIn === 0 ? 'Starts today' : startIn === 1 ? 'Starts tomorrow' : `in ${startIn} days`}
                          </span>
                        ) : (
                          <span className="text-xs text-gray-500">{fmtShort(t._start)}</span>
                        )}
                        <p className="text-[11px] text-gray-400">{fmtShort(t._start)} – {fmtShort(t._end)}</p>
                      </div>
                    </div>
                  );
                })}
                <Button variant="ghost" size="sm" className="w-full mt-1 text-gray-600" onClick={() => onNavigate('schedule')}>
                  View full schedule <ChevronRight className="h-3 w-3 ml-1" />
                </Button>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Decisions Due (#3) */}
        <Card className={overdueDecisions.length > 0 ? 'border-amber-300' : ''}>
          <CardContent className="p-5">
            <div className="flex items-center gap-2 mb-3">
              <div className="w-8 h-8 rounded-lg bg-amber-100 flex items-center justify-center">
                <Palette className="h-4 w-4 text-amber-600" />
              </div>
              <h3 className="text-sm font-bold text-gray-900">Decisions Due</h3>
              {overdueDecisions.length > 0 && (
                <Badge className="bg-red-100 text-red-700 ml-auto">{overdueDecisions.length} overdue</Badge>
              )}
            </div>
            {decisionsDue.length === 0 ? (
              <p className="text-sm text-gray-400 py-4 text-center">
                You're all caught up — no selections waiting on you. 🎉
              </p>
            ) : (
              <div className="space-y-2.5">
                {decisionsDue.slice(0, 5).map((s: any) => {
                  const dd = dayDiff(s._due);
                  const overdue = dd !== null && dd < 0;
                  const dueSoon = dd !== null && dd >= 0 && dd <= 7;
                  return (
                    <div key={s.id} className="flex items-center gap-3">
                      <div className={`w-2 h-2 rounded-full flex-shrink-0 ${overdue ? 'bg-red-500' : dueSoon ? 'bg-amber-500' : 'bg-gray-300'}`} />
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium text-gray-900 truncate">
                          {s.category || s.area || s.room || 'Selection'}
                        </p>
                        <p className="text-xs text-gray-400 truncate">
                          {[s.room, s.area].filter(Boolean).join(' · ') || s.clientApprovalStatus}
                        </p>
                      </div>
                      <div className="text-right flex-shrink-0">
                        {s._due ? (
                          <span className={`text-xs font-medium ${overdue ? 'text-red-600' : dueSoon ? 'text-amber-600' : 'text-gray-500'}`}>
                            {overdue ? `${Math.abs(dd!)}d overdue` : dd === 0 ? 'Due today' : `Due ${fmtShort(s._due)}`}
                          </span>
                        ) : (
                          <span className="text-xs text-gray-400">No due date</span>
                        )}
                      </div>
                    </div>
                  );
                })}
                <Button variant="ghost" size="sm" className="w-full mt-1 text-amber-700" onClick={() => onNavigate('selections')}>
                  Make selections <ChevronRight className="h-3 w-3 ml-1" />
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Design Discovery — a premium, client-facing on-ramp into the guided
          Style Discovery flow. Sits right after the timeline / next-steps area
          so it reads as part of the build journey. The CTA adapts to where the
          homeowner is: start → continue → view profile. */}
      <div className="relative overflow-hidden rounded-2xl border border-[#C9A96E55] bg-gradient-to-br from-[#FBF7F0] to-[#F1E7D6] p-6 sm:p-7">
        {/* Soft decorative glow — kept subtle so it feels designed, not busy. */}
        <div
          className="pointer-events-none absolute -top-12 -right-12 h-40 w-40 rounded-full opacity-40 blur-3xl"
          style={{ backgroundColor: '#C9A96E' }}
        />
        <div className="relative flex flex-col sm:flex-row sm:items-center gap-5">
          <div className="flex items-start gap-4 flex-1 min-w-0">
            <div
              className="w-12 h-12 rounded-2xl flex items-center justify-center flex-shrink-0 shadow-sm"
              style={{ backgroundColor: '#C9A96E' }}
            >
              <Sparkles className="h-6 w-6" style={{ color: '#141414' }} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base sm:text-lg font-bold text-gray-900">Design Discovery</h3>
                {designState === 'completed' && (
                  <Badge style={{ backgroundColor: '#C9A96E22', color: '#92713A', border: '1px solid #C9A96E55' }}>
                    Profile ready
                  </Badge>
                )}
                {designState === 'in_progress' && (
                  <Badge className="bg-amber-100 text-amber-700">In progress</Badge>
                )}
              </div>
              <p className="text-sm text-gray-600 mt-1 max-w-xl">
                Explore inspiring homes, materials, and finishes to help us understand your vision
                and personalize your building experience.
              </p>
            </div>
          </div>
          <div className="flex flex-col items-stretch sm:items-end gap-2 flex-shrink-0">
            <Button
              onClick={() => onNavigate('design')}
              className="font-semibold shadow-sm"
              style={{ backgroundColor: '#C9A96E', color: '#141414' }}
            >
              {designCta}
              <ChevronRight className="h-4 w-4 ml-1" />
            </Button>
            {designState === 'completed' && (
              <button
                onClick={() => onNavigate('design')}
                className="text-xs font-medium text-[#8a6a3a] hover:underline self-center sm:self-end"
              >
                Update Design Preferences
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Stats Row */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center gap-2 mb-1">
              <Calendar className="h-4 w-4 text-blue-500" />
              <span className="text-xs text-gray-500 font-medium">Start Date</span>
            </div>
            <p className="text-sm font-semibold text-gray-900">{startDate}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center gap-2 mb-1">
              <CheckCircle2 className="h-4 w-4 text-green-500" />
              <span className="text-xs text-gray-500 font-medium">Est. Completion</span>
            </div>
            <p className="text-sm font-semibold text-gray-900">{estCompletion}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center gap-2 mb-1">
              <DollarSign className="h-4 w-4 text-amber-500" />
              <span className="text-xs text-gray-500 font-medium">Contract Value</span>
            </div>
            <p className="text-sm font-semibold text-gray-900">
              {budget ? `$${budget.toLocaleString()}` : '—'}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center gap-2 mb-1">
              <Wrench className="h-4 w-4 text-purple-500" />
              <span className="text-xs text-gray-500 font-medium">Current Phase</span>
            </div>
            <p className="text-sm font-semibold text-gray-900">{currentPhase}</p>
          </CardContent>
        </Card>
      </div>

      {/* Quick Access */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <button onClick={() => onNavigate('selections')}
          className="flex items-center gap-4 p-4 bg-white rounded-xl border border-gray-200 hover:border-amber-300 hover:shadow-sm transition-all text-left">
          <div className="w-10 h-10 rounded-xl bg-amber-100 flex items-center justify-center flex-shrink-0">
            <Palette className="h-5 w-5 text-amber-600" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-gray-900">Finish Selections</p>
            <p className="text-xs text-gray-500 mt-0.5">
              {pendingSelections.length > 0 ? `${pendingSelections.length} awaiting your approval` : `${selections.length} categories`}
            </p>
          </div>
          {pendingSelections.length > 0 && (
            <Badge className="bg-amber-100 text-amber-700 flex-shrink-0">{pendingSelections.length}</Badge>
          )}
        </button>

        <button onClick={() => onNavigate('change-orders')}
          className="flex items-center gap-4 p-4 bg-white rounded-xl border border-gray-200 hover:border-blue-300 hover:shadow-sm transition-all text-left">
          <div className="w-10 h-10 rounded-xl bg-blue-100 flex items-center justify-center flex-shrink-0">
            <DollarSign className="h-5 w-5 text-blue-600" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-gray-900">Change Orders</p>
            <p className="text-xs text-gray-500 mt-0.5">
              {pendingChangeOrders.length > 0 ? `${pendingChangeOrders.length} pending your decision` : `${changeOrders.length} total`}
            </p>
          </div>
          {pendingChangeOrders.length > 0 && (
            <Badge className="bg-blue-100 text-blue-700 flex-shrink-0">{pendingChangeOrders.length}</Badge>
          )}
        </button>

        {/* "Project Schedule" button removed — the schedule tab was never
            wired in SkyelineClientPortal's tab switch, so clicking this
            quietly reloaded the dashboard. A real client-facing schedule
            view is queued for a later batch; for now we hide the dead
            entry point rather than leaving it as a trust-eroding stub. */}
      </div>
    </div>
  );
}
