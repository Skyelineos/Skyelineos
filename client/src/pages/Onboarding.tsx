/**
 * Onboarding v1 (staff-only, admin/gc — mirrors isGCOnly() in rules).
 * Setup checklist wizard for a new company profile or project inside the
 * existing single-tenant app. Reuses project setup, contacts/invites,
 * users, and the existing template seeders. NOT multi-tenancy: no tenant
 * isolation, provisioning, or billing — see lib/onboarding.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'wouter';
import { useAuth } from '@/auth/AuthContext';
import {
  evaluateOnboarding, signalsFromLiveData,
  type OnboardingChecklist, type OnboardingKind, type OnboardingSection,
} from '@/lib/onboarding';
import {
  clearStepState, createChecklist, deleteChecklist, loadLiveOnboardingData, setStepState,
  subscribeChecklists, type LiveOnboardingData,
} from '@/lib/onboardingStore';
import { seedStandardEstimateTemplate } from '@/lib/seedStandardEstimateTemplate';
import { seedStandardSelectionsTemplate } from '@/lib/seedStandardSelectionsTemplate';
import { seedStandardTaskList } from '@/lib/seedStandardTaskList';
import { seedStarterScheduleTemplates } from '@/lib/seedStarterScheduleTemplates';
import { ensureSeedTemplates } from '@/lib/emailTemplates';

const SECTION_LABELS: Record<OnboardingSection, string> = {
  company: 'Company', project: 'Project', templates: 'Templates',
  team: 'Team', invites: 'Invites', launch: 'Launch',
};

export default function Onboarding() {
  const { user } = useAuth() as any;
  const email: string = user?.email || '';
  const [checklists, setChecklists] = useState<OnboardingChecklist[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [live, setLive] = useState<LiveOnboardingData | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [name, setName] = useState('');
  const [kind, setKind] = useState<OnboardingKind>('project');
  const [projectId, setProjectId] = useState('');

  const refreshLive = () => loadLiveOnboardingData().then(setLive).catch((e) => setError(String(e?.message || e)));

  useEffect(() => {
    const unsub = subscribeChecklists(
      (rows) => { setChecklists(rows); setSelectedId((cur) => cur || rows[0]?.id || ''); },
      (e) => setError(e.message),
    );
    refreshLive();
    return unsub;
  }, []);

  const selected = checklists.find((c) => c.id === selectedId) || null;
  const signals = useMemo(() => {
    if (!live) return {};
    const base = signalsFromLiveData({
      users: live.users, projectCount: live.projectCount ?? 0,
      templates: live.templates ?? { estimate: 0, selections: 0, tasks: 0, styleQuiz: 0, schedule: 0, email: 0,
        seeded: { estimate: false, selections: false, tasks: false, schedule: false, email: false }, allRequiredSeeded: false },
      invites: live.readiness ?? { contactsTotal: 0, inviteReady: 0, missingContactInfo: 0, invitesPending: 0,
        invitesUsed: 0, invitesExpired: 0, usersByRole: {}, pendingApprovals: 0 },
    });
    // Route is admin/gc-only, so a staff user is signed in by definition;
    // users collection itself is self-or-admin readable in rules.
    return { ...base, hasStaffUser: true, hasProject: (live.projectCount ?? 0) > 0 };
  }, [live]);
  const evaluation = useMemo(
    () => (selected ? evaluateOnboarding(selected, signals) : null),
    [selected, signals],
  );

  async function onCreate() {
    setBusy('create'); setError('');
    try {
      const project = live?.projects.find((p) => p.id === projectId);
      const id = await createChecklist({
        name, kind, projectId: projectId || undefined,
        projectName: project?.name, createdBy: email,
      });
      setSelectedId(id); setName('');
    } catch (e: any) { setError(e?.message || 'Could not create checklist.'); }
    finally { setBusy(''); }
  }

  async function toggleStep(stepId: string, done: boolean) {
    if (!selected) return;
    setBusy(stepId);
    try { await setStepState(selected.id, stepId, { done, updatedBy: email }); }
    catch (e: any) { setError(e?.message || 'Could not save step.'); }
    finally { setBusy(''); }
  }

  async function runSeed(key: string, fn: () => Promise<unknown>) {
    setBusy(key); setError('');
    try { await fn(); await refreshLive(); }
    catch (e: any) { setError(e?.message || 'Seeding failed.'); }
    finally { setBusy(''); }
  }

  const seeders: Array<{ key: string; label: string; count?: number; run: () => Promise<unknown> }> = [
    { key: 'estimate', label: 'Estimate template', count: live?.templates?.estimate, run: () => seedStandardEstimateTemplate(email) },
    { key: 'selections', label: 'Selections template', count: live?.templates?.selections, run: () => seedStandardSelectionsTemplate(email) },
    { key: 'tasks', label: 'Task-list template', count: live?.templates?.tasks, run: () => seedStandardTaskList(email) },
    { key: 'schedule', label: 'Schedule templates', count: live?.templates?.schedule, run: () => seedStarterScheduleTemplates(email) },
    { key: 'email', label: 'Invite email templates', count: live?.templates?.email, run: () => ensureSeedTemplates() },
  ];

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="bg-white border-b">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6">
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight">Onboarding</h1>
          <p className="text-sm text-gray-600">
            Staff-only setup checklist for a new company profile or project. Reuses the existing
            project setup, invites, users and templates — this does not create a separate tenant.
          </p>
        </div>
      </div>

      <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
        {live && live.errors.length > 0 && (
          <div className="rounded border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            Some live data could not load (shown as unavailable, not zero): {live.errors.join(' · ')}
          </div>
        )}
        {error && <div className="rounded border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">{error}</div>}

        <section className="rounded-lg bg-white border p-4 space-y-3">
          <h2 className="font-semibold">Start a checklist</h2>
          <div className="flex flex-wrap gap-2">
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name (e.g. New project — Smith Residence)"
              className="flex-1 min-w-56 rounded border px-3 py-2 text-sm" />
            <select value={kind} onChange={(e) => setKind(e.target.value as OnboardingKind)} className="rounded border px-3 py-2 text-sm">
              <option value="project">Project</option>
              <option value="company">Company</option>
            </select>
            <select value={projectId} onChange={(e) => setProjectId(e.target.value)} className="rounded border px-3 py-2 text-sm">
              <option value="">No linked project yet</option>
              {(live?.projects || []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <button onClick={onCreate} disabled={busy === 'create' || !name.trim()}
              className="rounded bg-black text-white px-4 py-2 text-sm disabled:opacity-50">
              {busy === 'create' ? 'Creating…' : 'Create checklist'}
            </button>
            <Link href="/projects/setup" className="rounded border px-4 py-2 text-sm">Open project setup wizard</Link>
          </div>
          {checklists.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {checklists.map((c) => (
                <button key={c.id} onClick={() => setSelectedId(c.id)}
                  className={`rounded-full border px-3 py-1 text-sm ${c.id === selectedId ? 'bg-black text-white' : 'bg-white'}`}>
                  {c.name} · {c.kind}
                </button>
              ))}
            </div>
          )}
        </section>

        <div className="grid gap-6 lg:grid-cols-3">
          <section className="lg:col-span-2 rounded-lg bg-white border p-4 space-y-4">
            {!selected || !evaluation ? (
              <p className="text-sm text-gray-600">No checklist yet. Create one above to start the wizard.</p>
            ) : (
              <>
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="font-semibold">{selected.name}</h2>
                    <button className="text-sm text-red-700" disabled={busy === 'delete'}
                      onClick={async () => { if (!window.confirm(`Delete checklist "${selected.name}"? Progress is lost.`)) return; setBusy('delete'); try { await deleteChecklist(selected.id); setSelectedId(''); } catch (e: any) { setError(e?.message || 'Delete failed.'); } finally { setBusy(''); } }}>
                      Delete
                    </button>
                  </div>
                  <p className="text-sm text-gray-600">
                    {evaluation.doneCount}/{evaluation.totalCount} done · {evaluation.percent}% · status: {evaluation.status.replace('_', ' ')}
                    {evaluation.blockers.length > 0 && ` · ${evaluation.blockers.length} required step(s) blocking launch`}
                  </p>
                  <div className="mt-2 h-2 rounded bg-gray-200">
                    <div className="h-2 rounded bg-emerald-600" style={{ width: `${evaluation.percent}%` }} />
                  </div>
                </div>
                {(Object.keys(SECTION_LABELS) as OnboardingSection[]).map((section) => (
                  <div key={section}>
                    <h3 className="text-sm font-semibold uppercase tracking-wide text-gray-500">{SECTION_LABELS[section]}</h3>
                    <ul className="mt-2 space-y-2">
                      {evaluation.steps.filter((s) => s.section === section).map((step) => (
                        <li key={step.id} className="flex items-start gap-3 rounded border px-3 py-2">
                          <input type="checkbox" checked={step.done} disabled={busy === step.id}
                            onChange={(e) => toggleStep(step.id, e.target.checked)} className="mt-1" />
                          <div className="flex-1">
                            <div className="text-sm font-medium">
                              {step.label}
                              {step.required && <span className="ml-2 text-xs text-amber-700">required</span>}
                              {step.source === 'auto' && <span className="ml-2 text-xs text-emerald-700">detected automatically</span>}
                            </div>
                            <div className="text-sm text-gray-600">{step.help}</div>
                          </div>
                          {step.source === 'manual' && (
                            <button className="text-sm underline" disabled={busy === step.id}
                              onClick={async () => { setBusy(step.id); try { await clearStepState(selected.id, step.id); } catch (e: any) { setError(e?.message || 'Reset failed.'); } finally { setBusy(''); } }}>
                              Reset to auto
                            </button>
                          )}
                          {step.href && <Link href={step.href} className="text-sm underline">Open</Link>}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </>
            )}
          </section>

          <aside className="space-y-6">
            <section className="rounded-lg bg-white border p-4 space-y-2">
              <h2 className="font-semibold">Template seeding</h2>
              {!live ? <p className="text-sm text-gray-600">Loading…</p> : seeders.map((s) => (
                <div key={s.key} className="flex items-center justify-between gap-2 text-sm">
                  <span>{s.label}: <strong>{s.count ?? 0}</strong> {(s.count ?? 0) > 0 ? '✓ seeded' : '— missing'}</span>
                  <button disabled={busy === s.key} onClick={() => runSeed(s.key, s.run)}
                    className="rounded border px-2 py-1 text-xs disabled:opacity-50">
                    {busy === s.key ? 'Seeding…' : (s.count ?? 0) > 0 ? 'Re-run seed' : 'Seed now'}
                  </button>
                </div>
              ))}
              <p className="text-xs text-gray-500">Seeders are the existing idempotent ones — re-running does not duplicate.</p>
            </section>

            <section className="rounded-lg bg-white border p-4 space-y-1 text-sm">
              <h2 className="font-semibold">Invite readiness</h2>
              {!live ? <p className="text-gray-600">Loading…</p> : !live.readiness ? <p className="text-gray-600">Invite readiness unavailable — see warning above.</p> : (
                <>
                  <p>Contacts: {live.readiness.contactsTotal} · invite-ready: {live.readiness.inviteReady} · missing email/phone: {live.readiness.missingContactInfo}</p>
                  <p>Portal invites: {live.readiness.invitesPending} pending · {live.readiness.invitesUsed} used · {live.readiness.invitesExpired} expired</p>
                  <p>Users: {live.usersLoaded ? live.users.length : 'unavailable for gc (admin-only read)'} · pending approvals: {live.usersLoaded ? live.readiness.pendingApprovals : '—'}</p>
                  <p>Projects: {live.projectCount ?? 'unavailable'}</p>
                  <div className="pt-2 flex gap-3">
                    <Link href="/contacts" className="underline">Contacts & invites</Link>
                    <button onClick={refreshLive} className="underline">Refresh</button>
                  </div>
                </>
              )}
            </section>
          </aside>
        </div>
      </div>
    </div>
  );
}
