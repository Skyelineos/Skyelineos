import { useEffect, useMemo, useState } from 'react';
import { filterRowsForActiveOrg, orgStamp } from '@/lib/settingsDoc';
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  serverTimestamp,
  updateDoc,
} from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { useAuth } from '@/auth/AuthContext';
import { AppLayout } from '@/components/layout/AppLayout';
import { PageHeader } from '@/components/common/PageHeader';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import { useConfirm } from '@/hooks/use-confirm';
import { Copy, Megaphone, Pencil, Plus, Sparkles, Trash2 } from 'lucide-react';
import { authFetch } from '@/lib/authFetch';
import {
  CAMPAIGN_STATUSES,
  CAMPAIGN_STATUS_LABELS,
  CHANNEL_LABELS,
  CONTENT_STATUSES,
  CONTENT_STATUS_LABELS,
  LEAD_SOURCES,
  MARKETING_CHANNELS,
  aggregateLeadSources,
  campaignStats,
  draftCopyText,
  groupContentByDate,
  leadSourceLabel,
  overdueContent,
  todayYmd,
  upcomingContent,
  validateCampaign,
  validateContent,
  type CampaignStatus,
  type ContentStatus,
  type LeadLike,
  type LeadSource,
  type MarketingCampaign,
  type MarketingChannel,
  type MarketingContent,
} from '@/lib/marketing/marketing';

/**
 * In-app marketing v1 — staff-only (admin/gc; firestore.rules isGCOnly).
 *
 * Planning only: campaigns, a content calendar, and post DRAFTS.
 * Nothing here auto-posts or sends anything externally. Staff copy a
 * draft, post it by hand, then mark it "Posted manually".
 * Lead numbers reuse Sales (`clients` source/sourceDetail/stage) — no
 * separate lead store. A campaign is credited when a lead's source +
 * sourceDetail match the campaign's leadSource + sourceDetail/name.
 */

const fmtMoney = (n: number | null | undefined) =>
  n == null
    ? '—'
    : `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

type Tab = 'campaigns' | 'calendar' | 'leads';

const emptyCampaign = (): Partial<MarketingCampaign> => ({
  name: '',
  channel: 'instagram',
  status: 'idea',
  startDate: '',
  endDate: '',
  budget: null,
  goal: '',
  notes: '',
  leadSource: null,
  sourceDetail: '',
});

const emptyContent = (): Partial<MarketingContent> => ({
  title: '',
  campaignId: null,
  channel: 'instagram',
  status: 'draft',
  scheduledDate: '',
  body: '',
  hashtags: '',
  linkUrl: '',
  notes: '',
  publishedUrl: '',
});

export default function Marketing() {
  const { user } = useAuth();
  const { toast } = useToast();
  const confirm = useConfirm();
  const [tab, setTab] = useState<Tab>('campaigns');
  const [campaigns, setCampaigns] = useState<MarketingCampaign[]>([]);
  const [content, setContent] = useState<MarketingContent[]>([]);
  const [leads, setLeads] = useState<LeadLike[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [campaignForm, setCampaignForm] =
    useState<Partial<MarketingCampaign> | null>(null);
  const [contentForm, setContentForm] =
    useState<Partial<MarketingContent> | null>(null);
  const [saving, setSaving] = useState(false);
  const [aiFacts, setAiFacts] = useState('');
  const [aiBusy, setAiBusy] = useState(false);

  useEffect(() => {
    const onErr = (label: string) => (err: Error) => {
      console.error(`[Marketing] ${label}`, err);
      setLoadError(
        'Could not load marketing data. You may not have staff access, or the connection dropped.',
      );
    };
    const u1 = onSnapshot(
      collection(db, 'marketingCampaigns'),
      (s) =>
        setCampaigns(filterRowsForActiveOrg(
          s.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as MarketingCampaign),
        )),
      onErr('campaigns'),
    );
    const u2 = onSnapshot(
      collection(db, 'marketingContent'),
      (s) =>
        setContent(filterRowsForActiveOrg(
          s.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as MarketingContent),
        )),
      onErr('content'),
    );
    // Reuse Sales leads — read-only here.
    const u3 = onSnapshot(
      collection(db, 'clients'),
      (s) =>
        setLeads(filterRowsForActiveOrg(
          s.docs.map((d) => {
            const data = d.data() as Record<string, unknown>;
            return {
              id: d.id,
              source: (data.source as string) ?? null,
              sourceDetail: (data.sourceDetail as string) ?? null,
              stage: (data.stage as string) ?? null,
              budget: typeof data.budget === 'number' ? data.budget : null,
              orgId: (data.orgId as string) ?? null,
            };
          }),
        )),
      onErr('leads'),
    );
    return () => {
      u1();
      u2();
      u3();
    };
  }, []);

  const today = todayYmd();
  const overdue = useMemo(() => overdueContent(content, today), [content, today]);
  const upcoming = useMemo(() => upcomingContent(content, today), [content, today]);
  const buckets = useMemo(() => groupContentByDate(content), [content]);
  const sourceRows = useMemo(() => aggregateLeadSources(leads), [leads]);
  const campaignName = (id?: string | null) =>
    campaigns.find((c) => c.id === id)?.name;

  async function saveCampaign() {
    if (!campaignForm) return;
    const errors = validateCampaign(campaignForm);
    if (errors.length) {
      toast({ title: errors[0], variant: 'destructive' });
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: campaignForm.name!.trim(),
        channel: campaignForm.channel,
        status: campaignForm.status,
        startDate: campaignForm.startDate || null,
        endDate: campaignForm.endDate || null,
        budget: campaignForm.budget ?? null,
        goal: campaignForm.goal?.trim() || null,
        notes: campaignForm.notes?.trim() || null,
        leadSource: campaignForm.leadSource ?? null,
        sourceDetail: campaignForm.sourceDetail?.trim() || null,
        updatedAt: serverTimestamp(),
      };
      if (campaignForm.id) {
        await updateDoc(doc(db, 'marketingCampaigns', campaignForm.id), payload);
      } else {
        await addDoc(collection(db, 'marketingCampaigns'), {
          ...payload,
          ...orgStamp(),
          createdAt: serverTimestamp(),
          createdBy: user?.firebaseUid ?? null,
        });
      }
      setCampaignForm(null);
      toast({ title: 'Campaign saved' });
    } catch (err) {
      console.error('[Marketing] save campaign', err);
      toast({ title: 'Could not save campaign', variant: 'destructive' });
    } finally {
      setSaving(false);
    }
  }

  async function saveContent() {
    if (!contentForm) return;
    const errors = validateContent(contentForm);
    if (errors.length) {
      toast({ title: errors[0], variant: 'destructive' });
      return;
    }
    setSaving(true);
    try {
      const payload = {
        title: contentForm.title!.trim(),
        campaignId: contentForm.campaignId ?? null,
        channel: contentForm.channel,
        status: contentForm.status,
        scheduledDate: contentForm.scheduledDate || null,
        body: contentForm.body?.trim() || null,
        hashtags: contentForm.hashtags?.trim() || null,
        linkUrl: contentForm.linkUrl?.trim() || null,
        notes: contentForm.notes?.trim() || null,
        publishedUrl: contentForm.publishedUrl?.trim() || null,
        updatedAt: serverTimestamp(),
      };
      if (contentForm.id) {
        await updateDoc(doc(db, 'marketingContent', contentForm.id), payload);
      } else {
        await addDoc(collection(db, 'marketingContent'), {
          ...payload,
          ...orgStamp(),
          createdAt: serverTimestamp(),
          createdBy: user?.firebaseUid ?? null,
        });
      }
      setContentForm(null);
      toast({ title: 'Draft saved — nothing was posted' });
    } catch (err) {
      console.error('[Marketing] save content', err);
      toast({ title: 'Could not save draft', variant: 'destructive' });
    } finally {
      setSaving(false);
    }
  }

  async function generateAiDraft() {
    if (!contentForm || aiBusy) return;
    if (!aiFacts.trim()) { toast({ title: 'Add the real facts first — AI will not invent them', variant: 'destructive' }); return; }
    setAiBusy(true);
    try {
      const campaign = campaigns.find((c) => c.id === contentForm.campaignId);
      const res = await authFetch('/api/marketing/ai-draft', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ facts: aiFacts, channel: contentForm.channel, campaignName: campaign?.name, goal: campaign?.goal }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.draft) throw new Error(data?.error || 'AI draft failed');
      setContentForm({ ...contentForm, title: data.draft.title, body: data.draft.body, hashtags: data.draft.hashtags, status: 'draft' });
      toast({ title: 'AI draft ready — review and edit. Nothing was posted.' });
    } catch (err: any) {
      toast({ title: err?.message || 'AI draft failed — nothing saved or posted', variant: 'destructive' });
    } finally { setAiBusy(false); }
  }

  async function remove(kind: 'marketingCampaigns' | 'marketingContent', id: string, name: string) {
    const ok = await confirm({
      title: `Delete "${name}"?`,
      description:
        kind === 'marketingCampaigns'
          ? 'Content drafts linked to it stay, just unlinked by name lookup. This cannot be undone.'
          : 'This draft will be permanently deleted.',
      confirmText: 'Delete',
      variant: 'destructive',
    });
    if (!ok) return;
    try {
      await deleteDoc(doc(db, kind, id));
      toast({ title: 'Deleted' });
    } catch (err) {
      console.error('[Marketing] delete', err);
      toast({ title: 'Could not delete', variant: 'destructive' });
    }
  }

  async function copyDraft(item: MarketingContent) {
    const text = draftCopyText(item);
    if (!text) {
      toast({ title: 'No draft copy yet', variant: 'destructive' });
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      toast({ title: 'Draft copied — paste it where you post' });
    } catch {
      toast({ title: 'Copy failed — open the draft and copy manually', variant: 'destructive' });
    }
  }

  const stats = [
    { label: 'Active campaigns', value: campaigns.filter((c) => c.status === 'active').length },
    { label: 'Drafts ready', value: content.filter((c) => c.status === 'ready' || c.status === 'scheduled').length },
    { label: 'Overdue to post', value: overdue.length },
    { label: 'Leads (Sales)', value: leads.length },
  ];

  return (
    <AppLayout>
      <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-6">
        <PageHeader
          title="Marketing"
          subtitle="Campaigns, content calendar, and post drafts. Staff only. Drafts only — nothing auto-posts or sends from here; copy a draft, post it by hand, then mark it posted."
          icon={<Megaphone className="w-6 h-6" />}
          actions={
            <div className="flex gap-2 flex-wrap">
              <Button variant="outline" onClick={() => setContentForm(emptyContent())}>
                <Plus className="w-4 h-4 mr-1" /> New draft
              </Button>
              <Button onClick={() => setCampaignForm(emptyCampaign())}>
                <Plus className="w-4 h-4 mr-1" /> New campaign
              </Button>
            </div>
          }
        />

        {loadError && (
          <div className="rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
            {loadError}
          </div>
        )}

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {stats.map((s) => (
            <Card key={s.label}>
              <CardHeader className="pb-1">
                <CardTitle className="text-sm font-medium text-muted-foreground">{s.label}</CardTitle>
              </CardHeader>
              <CardContent className="text-2xl font-bold">{s.value}</CardContent>
            </Card>
          ))}
        </div>

        <div className="flex gap-2 flex-wrap" role="tablist" aria-label="Marketing sections">
          {(
            [
              ['campaigns', 'Campaigns'],
              ['calendar', 'Content calendar'],
              ['leads', 'Lead sources (Sales)'],
            ] as [Tab, string][]
          ).map(([key, label]) => (
            <Button
              key={key}
              role="tab"
              aria-selected={tab === key}
              variant={tab === key ? 'default' : 'outline'}
              onClick={() => setTab(key)}
            >
              {label}
            </Button>
          ))}
        </div>

        {tab === 'campaigns' && (
          <div className="space-y-3">
            {campaigns.length === 0 && (
              <p className="text-sm text-muted-foreground">
                No campaigns yet. Create one, then set its lead source + source detail to match
                what staff type into Sales (e.g. source “Parade of Homes”, detail “Parade of Homes 2026”)
                so leads credit the campaign automatically.
              </p>
            )}
            {[...campaigns]
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((c) => {
                const s = campaignStats(c, leads, content);
                return (
                  <Card key={c.id}>
                    <CardContent className="pt-4 space-y-2">
                      <div className="flex items-start justify-between gap-3 flex-wrap">
                        <div className="min-w-0">
                          <div className="font-semibold break-words">{c.name}</div>
                          <div className="text-sm text-muted-foreground">
                            {CHANNEL_LABELS[c.channel] ?? c.channel}
                            {c.startDate ? ` · ${c.startDate}` : ''}
                            {c.endDate ? ` → ${c.endDate}` : ''}
                            {c.budget != null ? ` · Budget ${fmtMoney(c.budget)}` : ''}
                          </div>
                          {c.goal && <div className="text-sm">Goal: {c.goal}</div>}
                          <div className="text-sm text-muted-foreground">
                            Lead credit:{' '}
                            {c.leadSource
                              ? `${leadSourceLabel(c.leadSource)} / “${c.sourceDetail || c.name}”`
                              : 'not set — leads will not credit this campaign'}
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <Badge variant="secondary">{CAMPAIGN_STATUS_LABELS[c.status] ?? c.status}</Badge>
                          <Button size="icon" variant="ghost" aria-label={`Edit ${c.name}`} onClick={() => setCampaignForm({ ...c, startDate: c.startDate ?? '', endDate: c.endDate ?? '', goal: c.goal ?? '', notes: c.notes ?? '', sourceDetail: c.sourceDetail ?? '' })}>
                            <Pencil className="w-4 h-4" />
                          </Button>
                          <Button size="icon" variant="ghost" aria-label={`Delete ${c.name}`} onClick={() => remove('marketingCampaigns', c.id, c.name)}>
                            <Trash2 className="w-4 h-4" />
                          </Button>
                        </div>
                      </div>
                      <div className="text-sm flex gap-x-4 gap-y-1 flex-wrap">
                        <span>Leads: <strong>{s.leads}</strong></span>
                        <span>Won: <strong>{s.won}</strong></span>
                        <span>Open: <strong>{s.open}</strong></span>
                        <span>Pipeline: <strong>{fmtMoney(s.pipelineBudget)}</strong></span>
                        <span>Budget / lead: <strong>{fmtMoney(s.costPerLead)}</strong></span>
                        <span>Budget / won: <strong>{fmtMoney(s.costPerWon)}</strong></span>
                        <span>Content: <strong>{s.contentTotal}</strong> ({s.contentByStatus.published_manual} posted)</span>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
          </div>
        )}

        {tab === 'calendar' && (
          <div className="space-y-5">
            {overdue.length > 0 && (
              <div className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
                {overdue.length} planned post{overdue.length === 1 ? '' : 's'} past due and not
                marked posted: {overdue.map((o) => o.title).join(', ')}.
              </div>
            )}
            {upcoming.length > 0 && (
              <p className="text-sm text-muted-foreground">
                Next up: {upcoming[0].title} on {upcoming[0].scheduledDate}.
              </p>
            )}
            {buckets.length === 0 && (
              <p className="text-sm text-muted-foreground">No content yet. Add a draft to start the calendar.</p>
            )}
            {buckets.map((bucket) => (
              <div key={bucket.date} className="space-y-2">
                <h2 className="font-semibold">
                  {bucket.date === 'unscheduled' ? 'Unscheduled ideas & drafts' : bucket.date}
                  {bucket.date !== 'unscheduled' && bucket.date < today ? ' (past)' : ''}
                </h2>
                {bucket.items.map((item) => (
                  <Card key={item.id}>
                    <CardContent className="pt-4 space-y-2">
                      <div className="flex items-start justify-between gap-3 flex-wrap">
                        <div className="min-w-0">
                          <div className="font-semibold break-words">{item.title}</div>
                          <div className="text-sm text-muted-foreground">
                            {CHANNEL_LABELS[item.channel] ?? item.channel}
                            {campaignName(item.campaignId) ? ` · ${campaignName(item.campaignId)}` : ''}
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <Badge variant="secondary">{CONTENT_STATUS_LABELS[item.status] ?? item.status}</Badge>
                          <Button size="icon" variant="ghost" aria-label={`Copy draft ${item.title}`} onClick={() => copyDraft(item)}>
                            <Copy className="w-4 h-4" />
                          </Button>
                          <Button size="icon" variant="ghost" aria-label={`Edit ${item.title}`} onClick={() => setContentForm({ ...item, scheduledDate: item.scheduledDate ?? '', body: item.body ?? '', hashtags: item.hashtags ?? '', linkUrl: item.linkUrl ?? '', notes: item.notes ?? '', publishedUrl: item.publishedUrl ?? '' })}>
                            <Pencil className="w-4 h-4" />
                          </Button>
                          <Button size="icon" variant="ghost" aria-label={`Delete ${item.title}`} onClick={() => remove('marketingContent', item.id, item.title)}>
                            <Trash2 className="w-4 h-4" />
                          </Button>
                        </div>
                      </div>
                      {item.body && (
                        <p className="text-sm whitespace-pre-wrap break-words">{item.body}</p>
                      )}
                      {item.hashtags && <p className="text-sm text-muted-foreground break-words">{item.hashtags}</p>}
                      {item.publishedUrl && /^https?:\/\//i.test(item.publishedUrl) && (
                        <a className="text-sm underline break-all" href={item.publishedUrl} target="_blank" rel="noreferrer">
                          {item.publishedUrl}
                        </a>
                      )}
                    </CardContent>
                  </Card>
                ))}
              </div>
            ))}
          </div>
        )}

        {tab === 'leads' && (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Live from Sales leads — same records, no duplicate tracking. Conversion is
              won ÷ closed (won + lost) once any lead has closed.
            </p>
            {sourceRows.length === 0 && (
              <p className="text-sm text-muted-foreground">No leads in Sales yet.</p>
            )}
            {sourceRows.map((row) => (
              <Card key={row.source}>
                <CardContent className="pt-4 space-y-2">
                  <div className="flex justify-between gap-3 flex-wrap">
                    <span className="font-semibold">{row.label}</span>
                    <span className="text-sm">
                      {row.leads} leads · {row.won} won · {row.open} open ·{' '}
                      {row.conversionRate == null
                        ? '—'
                        : `${(row.conversionRate * 100).toFixed(1)}% conversion`}{' '}
                      · pipeline {fmtMoney(row.pipelineBudget)}
                    </span>
                  </div>
                  {row.details.length > 0 && (
                    <ul className="text-sm text-muted-foreground space-y-1">
                      {row.details.map((d) => (
                        <li key={d.detail} className="break-words">
                          “{d.detail}” — {d.leads} lead{d.leads === 1 ? '' : 's'}, {d.won} won
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </div>

      {/* Campaign dialog */}
      <Dialog open={!!campaignForm} onOpenChange={(o) => !o && setCampaignForm(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{campaignForm?.id ? 'Edit campaign' : 'New campaign'}</DialogTitle>
          </DialogHeader>
          {campaignForm && (
            <div className="space-y-3">
              <div>
                <Label>Name</Label>
                <Input value={campaignForm.name ?? ''} onChange={(e) => setCampaignForm({ ...campaignForm, name: e.target.value })} placeholder="Parade of Homes 2026" />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <Label>Channel</Label>
                  <Select value={campaignForm.channel} onValueChange={(v) => setCampaignForm({ ...campaignForm, channel: v as MarketingChannel })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {MARKETING_CHANNELS.map((ch) => (
                        <SelectItem key={ch} value={ch}>{CHANNEL_LABELS[ch]}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label>Status</Label>
                  <Select value={campaignForm.status} onValueChange={(v) => setCampaignForm({ ...campaignForm, status: v as CampaignStatus })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {CAMPAIGN_STATUSES.map((s) => (
                        <SelectItem key={s} value={s}>{CAMPAIGN_STATUS_LABELS[s]}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label>Start date</Label>
                  <Input type="date" value={campaignForm.startDate ?? ''} onChange={(e) => setCampaignForm({ ...campaignForm, startDate: e.target.value })} />
                </div>
                <div>
                  <Label>End date</Label>
                  <Input type="date" value={campaignForm.endDate ?? ''} onChange={(e) => setCampaignForm({ ...campaignForm, endDate: e.target.value })} />
                </div>
                <div>
                  <Label>Budget ($)</Label>
                  <Input
                    type="number"
                    min="0"
                    step="0.01"
                    value={campaignForm.budget ?? ''}
                    onChange={(e) =>
                      setCampaignForm({
                        ...campaignForm,
                        budget: e.target.value === '' ? null : Number(e.target.value),
                      })
                    }
                    placeholder="Leave blank if unknown"
                  />
                </div>
                <div>
                  <Label>Sales lead source</Label>
                  <Select
                    value={campaignForm.leadSource ?? 'none'}
                    onValueChange={(v) =>
                      setCampaignForm({ ...campaignForm, leadSource: v === 'none' ? null : (v as LeadSource) })
                    }
                  >
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">Not tracking leads</SelectItem>
                      {LEAD_SOURCES.map((s) => (
                        <SelectItem key={s.value} value={s.value}>{s.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div>
                <Label>Source detail (exact text used in Sales)</Label>
                <Input value={campaignForm.sourceDetail ?? ''} onChange={(e) => setCampaignForm({ ...campaignForm, sourceDetail: e.target.value })} placeholder="Defaults to the campaign name" />
              </div>
              <div>
                <Label>Goal</Label>
                <Input value={campaignForm.goal ?? ''} onChange={(e) => setCampaignForm({ ...campaignForm, goal: e.target.value })} placeholder="e.g. 10 qualified leads" />
              </div>
              <div>
                <Label>Notes</Label>
                <Textarea value={campaignForm.notes ?? ''} onChange={(e) => setCampaignForm({ ...campaignForm, notes: e.target.value })} />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setCampaignForm(null)}>Cancel</Button>
            <Button onClick={saveCampaign} disabled={saving}>{saving ? 'Saving…' : 'Save campaign'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Content dialog */}
      <Dialog open={!!contentForm} onOpenChange={(o) => !o && setContentForm(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{contentForm?.id ? 'Edit draft' : 'New post draft'}</DialogTitle>
          </DialogHeader>
          {contentForm && (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">
                Draft only — saving never posts or sends anything. Post by hand, then set
                status to “Posted manually”.
              </p>
              <div>
                <Label>Title</Label>
                <Input value={contentForm.title ?? ''} onChange={(e) => setContentForm({ ...contentForm, title: e.target.value })} placeholder="Kitchen reveal reel" />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <Label>Channel</Label>
                  <Select value={contentForm.channel} onValueChange={(v) => setContentForm({ ...contentForm, channel: v as MarketingChannel })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {MARKETING_CHANNELS.map((ch) => (
                        <SelectItem key={ch} value={ch}>{CHANNEL_LABELS[ch]}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label>Status</Label>
                  <Select value={contentForm.status} onValueChange={(v) => setContentForm({ ...contentForm, status: v as ContentStatus })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {CONTENT_STATUSES.map((s) => (
                        <SelectItem key={s} value={s}>{CONTENT_STATUS_LABELS[s]}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label>Campaign</Label>
                  <Select
                    value={contentForm.campaignId ?? 'none'}
                    onValueChange={(v) => setContentForm({ ...contentForm, campaignId: v === 'none' ? null : v })}
                  >
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">No campaign</SelectItem>
                      {campaigns.map((c) => (
                        <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label>Planned date</Label>
                  <Input type="date" value={contentForm.scheduledDate ?? ''} onChange={(e) => setContentForm({ ...contentForm, scheduledDate: e.target.value })} />
                </div>
              </div>
              <div className="rounded-md border bg-muted/40 p-3 space-y-2">
                <Label>AI draft assist (optional)</Label>
                <Textarea rows={3} value={aiFacts} onChange={(e) => setAiFacts(e.target.value)} placeholder="Real facts only — e.g. framing finished, mountain view, Parade home. AI must not invent prices, dates, or client names." />
                <Button type="button" variant="outline" onClick={generateAiDraft} disabled={aiBusy}>
                  <Sparkles className="w-4 h-4 mr-1" /> {aiBusy ? 'Drafting…' : 'Generate draft for my review'}
                </Button>
                <p className="text-xs text-muted-foreground">Fills this form as a draft only. It never posts, sends, or schedules.</p>
              </div>
              <div>
                <Label>Draft copy</Label>
                <Textarea rows={6} value={contentForm.body ?? ''} onChange={(e) => setContentForm({ ...contentForm, body: e.target.value })} placeholder="Write the post here…" />
              </div>
              <div>
                <Label>Hashtags</Label>
                <Input value={contentForm.hashtags ?? ''} onChange={(e) => setContentForm({ ...contentForm, hashtags: e.target.value })} placeholder="#utahhomes #customhome" />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <Label>Link (optional)</Label>
                  <Input value={contentForm.linkUrl ?? ''} onChange={(e) => setContentForm({ ...contentForm, linkUrl: e.target.value })} placeholder="https://…" />
                </div>
                <div>
                  <Label>Published link (after manual post)</Label>
                  <Input value={contentForm.publishedUrl ?? ''} onChange={(e) => setContentForm({ ...contentForm, publishedUrl: e.target.value })} placeholder="https://…" />
                </div>
              </div>
              <div>
                <Label>Notes</Label>
                <Textarea value={contentForm.notes ?? ''} onChange={(e) => setContentForm({ ...contentForm, notes: e.target.value })} />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setContentForm(null)}>Cancel</Button>
            <Button onClick={saveContent} disabled={saving}>{saving ? 'Saving…' : 'Save draft'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppLayout>
  );
}
