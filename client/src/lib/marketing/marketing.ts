/**
 * In-app marketing v1 — pure logic (no Firestore, no React).
 *
 * Scope guardrails (deliberate):
 * - Staff-only planning records: campaigns, a content calendar, and post
 *   DRAFTS. Nothing here posts, sends, or schedules anything externally.
 *   "Published" is a manual record a human makes after posting by hand.
 * - Lead tracking REUSES Sales: leads are `clients` docs with `source` /
 *   `sourceDetail` / `stage` (see client/src/pages/Sales.tsx). This module
 *   only reads/aggregates that shape; it never creates a parallel lead store.
 *   A campaign attributes leads when its `leadSource` matches the lead's
 *   `source` AND its `sourceDetail` (or name) matches the lead's
 *   `sourceDetail`, case/space-insensitively — the same free-text detail
 *   Sales already asks for on event / ad_campaign / parade_of_homes /
 *   referral leads.
 * Known v1 limits: two campaigns with identical source+detail both get
 * credit, and campaign dates do not window attribution. Staff naming
 * (e.g. year in the detail) is the control until that matters.
 */

// ── Lead sources: mirror of Sales.tsx LEAD_SOURCES ──────────────────────────
// Keep in sync with Sales.tsx, functions/src/leads/newLeadAlert.ts
// (SOURCE_LABELS) and functions/src/leads/intakeRoute.ts (ALLOWED_SOURCES).
export type LeadSource =
  | 'website'
  | 'event'
  | 'ad_campaign'
  | 'referral'
  | 'instagram'
  | 'parade_of_homes'
  | 'email'
  | 'phone'
  | 'other';

export const LEAD_SOURCES: { value: LeadSource; label: string }[] = [
  { value: 'website', label: 'Website' },
  { value: 'event', label: 'Event / Open House' },
  { value: 'ad_campaign', label: 'Ad Campaign' },
  { value: 'referral', label: 'Referral' },
  { value: 'instagram', label: 'Instagram / Social' },
  { value: 'parade_of_homes', label: 'Parade of Homes' },
  { value: 'email', label: 'Email' },
  { value: 'phone', label: 'Phone / Walk-in' },
  { value: 'other', label: 'Other' },
];

export function leadSourceLabel(source: string | null | undefined): string {
  return LEAD_SOURCES.find((s) => s.value === source)?.label ?? 'Unknown';
}

// ── Channels / statuses ─────────────────────────────────────────────────────
export const MARKETING_CHANNELS = [
  'instagram',
  'facebook',
  'tiktok',
  'youtube',
  'google',
  'website',
  'email',
  'event',
  'parade_of_homes',
  'print',
  'other',
] as const;
export type MarketingChannel = (typeof MARKETING_CHANNELS)[number];

export const CHANNEL_LABELS: Record<MarketingChannel, string> = {
  instagram: 'Instagram',
  facebook: 'Facebook',
  tiktok: 'TikTok',
  youtube: 'YouTube',
  google: 'Google / Ads',
  website: 'Website',
  email: 'Email',
  event: 'Event / Open House',
  parade_of_homes: 'Parade of Homes',
  print: 'Print / Signage',
  other: 'Other',
};

export const CAMPAIGN_STATUSES = [
  'idea',
  'planned',
  'active',
  'paused',
  'done',
] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const CAMPAIGN_STATUS_LABELS: Record<CampaignStatus, string> = {
  idea: 'Idea',
  planned: 'Planned',
  active: 'Active',
  paused: 'Paused',
  done: 'Done',
};

/**
 * Content lifecycle. `published_manual` is intentionally NOT "published":
 * a person posted it by hand outside the app and recorded that here.
 * There is no auto-posting path in v1.
 */
export const CONTENT_STATUSES = [
  'idea',
  'draft',
  'ready',
  'scheduled',
  'published_manual',
  'archived',
] as const;
export type ContentStatus = (typeof CONTENT_STATUSES)[number];

export const CONTENT_STATUS_LABELS: Record<ContentStatus, string> = {
  idea: 'Idea',
  draft: 'Draft',
  ready: 'Ready to post',
  scheduled: 'Scheduled (manual)',
  published_manual: 'Posted manually',
  archived: 'Archived',
};

// ── Records (Firestore: marketingCampaigns / marketingContent) ─────────────
export interface MarketingCampaign {
  id: string;
  name: string;
  channel: MarketingChannel;
  status: CampaignStatus;
  /** YYYY-MM-DD, optional. */
  startDate?: string | null;
  endDate?: string | null;
  /** Planned spend in dollars; null/undefined = not set (never fake $0 ROI). */
  budget?: number | null;
  goal?: string | null;
  notes?: string | null;
  /** Sales lead-source this campaign should be credited for. */
  leadSource?: LeadSource | null;
  /**
   * Exact text staff put in a lead's `sourceDetail` in Sales
   * (e.g. "Parade of Homes 2026"). Falls back to campaign name when blank.
   */
  sourceDetail?: string | null;
  createdAt?: unknown;
  updatedAt?: unknown;
  createdBy?: string | null;
}

export interface MarketingContent {
  id: string;
  title: string;
  campaignId?: string | null;
  channel: MarketingChannel;
  status: ContentStatus;
  /** YYYY-MM-DD the post is planned for (manual posting). */
  scheduledDate?: string | null;
  /** The post draft copy itself. Draft only — never sent from here. */
  body?: string | null;
  hashtags?: string | null;
  linkUrl?: string | null;
  notes?: string | null;
  /** Set by hand after a human actually posts it. */
  publishedUrl?: string | null;
  createdAt?: unknown;
  updatedAt?: unknown;
  createdBy?: string | null;
}

/** Minimal read shape of a Sales lead (`clients` doc). */
export interface LeadLike {
  id: string;
  source?: string | null;
  sourceDetail?: string | null;
  stage?: string | null;
  budget?: number | null;
  createdAt?: unknown;
}

// ── Helpers ─────────────────────────────────────────────────────────────────
export function normalizeKey(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
export function isYmd(value: string | null | undefined): boolean {
  if (!value || !YMD_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

export function todayYmd(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

function finiteNonNegative(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

// ── Validation (returns human-readable problems; [] = ok) ──────────────────
export function validateCampaign(
  c: Partial<MarketingCampaign>,
): string[] {
  const errors: string[] = [];
  if (!c.name?.trim()) errors.push('Campaign name is required.');
  if (!c.channel || !MARKETING_CHANNELS.includes(c.channel))
    errors.push('Pick a channel.');
  if (!c.status || !CAMPAIGN_STATUSES.includes(c.status))
    errors.push('Pick a status.');
  if (c.startDate && !isYmd(c.startDate))
    errors.push('Start date must be a valid date.');
  if (c.endDate && !isYmd(c.endDate))
    errors.push('End date must be a valid date.');
  if (
    c.startDate &&
    c.endDate &&
    isYmd(c.startDate) &&
    isYmd(c.endDate) &&
    c.endDate < c.startDate
  )
    errors.push('End date is before the start date.');
  if (c.budget != null && !finiteNonNegative(c.budget))
    errors.push('Budget must be $0 or more.');
  if (
    c.leadSource != null &&
    !LEAD_SOURCES.some((s) => s.value === c.leadSource)
  )
    errors.push('Lead source must match a Sales lead source.');
  return errors;
}

export function validateContent(c: Partial<MarketingContent>): string[] {
  const errors: string[] = [];
  if (!c.title?.trim()) errors.push('Title is required.');
  if (!c.channel || !MARKETING_CHANNELS.includes(c.channel))
    errors.push('Pick a channel.');
  if (!c.status || !CONTENT_STATUSES.includes(c.status))
    errors.push('Pick a status.');
  if (c.scheduledDate && !isYmd(c.scheduledDate))
    errors.push('Scheduled date must be a valid date.');
  if (
    (c.status === 'ready' || c.status === 'scheduled') &&
    !c.body?.trim()
  )
    errors.push('A ready/scheduled post needs draft copy first.');
  if (c.status === 'scheduled' && !c.scheduledDate)
    errors.push('A scheduled post needs a date.');
  if (c.linkUrl?.trim() && !/^https?:\/\//i.test(c.linkUrl.trim()))
    errors.push('Link must start with http:// or https://');
  if (c.publishedUrl?.trim() && !/^https?:\/\//i.test(c.publishedUrl.trim()))
    errors.push('Published link must start with http:// or https://');
  return errors;
}

/** Full copy-paste text for a draft: body + hashtags. Never auto-posted. */
export function draftCopyText(c: Pick<MarketingContent, 'body' | 'hashtags'>): string {
  const body = (c.body ?? '').trim();
  const tags = (c.hashtags ?? '').trim();
  if (body && tags) return `${body}\n\n${tags}`;
  return body || tags;
}

// ── Lead-source aggregation (reads Sales `clients` shape) ──────────────────
export interface LeadSourceStats {
  source: string;
  label: string;
  leads: number;
  won: number;
  lost: number;
  open: number;
  /** won / (won+lost) when any closed, else won/leads; null if no leads. */
  conversionRate: number | null;
  /** Sum of stated lead budgets (pipeline size, not revenue).
   *  null when no lead states a budget — unknown, never shown as $0. */
  pipelineBudget: number | null;
  details: { detail: string; leads: number; won: number }[];
}

export function aggregateLeadSources(leads: LeadLike[]): LeadSourceStats[] {
  const bySource = new Map<string, LeadSourceStats & { detailMap: Map<string, { detail: string; leads: number; won: number }> }>();
  for (const lead of leads) {
    const source = normalizeKey(lead.source) || 'unknown';
    let row = bySource.get(source);
    if (!row) {
      row = {
        source,
        label: leadSourceLabel(source),
        leads: 0,
        won: 0,
        lost: 0,
        open: 0,
        conversionRate: null,
        pipelineBudget: null,
        details: [],
        detailMap: new Map(),
      };
      bySource.set(source, row);
    }
    row.leads += 1;
    if (lead.stage === 'won') row.won += 1;
    else if (lead.stage === 'lost') row.lost += 1;
    else row.open += 1;
    if (finiteNonNegative(lead.budget)) row.pipelineBudget = (row.pipelineBudget ?? 0) + lead.budget;
    const detail = lead.sourceDetail?.trim();
    if (detail) {
      const key = normalizeKey(detail);
      const d = row.detailMap.get(key) ?? { detail, leads: 0, won: 0 };
      d.leads += 1;
      if (lead.stage === 'won') d.won += 1;
      row.detailMap.set(key, d);
    }
  }
  return [...bySource.values()]
    .map(({ detailMap, ...row }) => ({
      ...row,
      conversionRate:
        row.won + row.lost > 0
          ? row.won / (row.won + row.lost)
          : row.leads > 0
            ? row.won / row.leads
            : null,
      details: [...detailMap.values()].sort((a, b) => b.leads - a.leads),
    }))
    .sort((a, b) => b.leads - a.leads);
}

/** Does this Sales lead credit this campaign? See module header. */
export function leadMatchesCampaign(
  lead: LeadLike,
  campaign: Pick<MarketingCampaign, 'name' | 'leadSource' | 'sourceDetail'>,
): boolean {
  if (!campaign.leadSource) return false;
  if (normalizeKey(lead.source) !== normalizeKey(campaign.leadSource))
    return false;
  const wanted = normalizeKey(campaign.sourceDetail) || normalizeKey(campaign.name);
  if (!wanted) return false;
  return normalizeKey(lead.sourceDetail) === wanted;
}

export interface CampaignStats {
  campaignId: string;
  leads: number;
  won: number;
  lost: number;
  open: number;
  pipelineBudget: number | null;
  contentTotal: number;
  contentByStatus: Record<ContentStatus, number>;
  /** budget / leads; null when budget unset or no leads yet (unknown, not $0). */
  costPerLead: number | null;
  costPerWon: number | null;
}

export function campaignStats(
  campaign: MarketingCampaign,
  leads: LeadLike[],
  content: MarketingContent[],
): CampaignStats {
  const mine = leads.filter((l) => leadMatchesCampaign(l, campaign));
  const won = mine.filter((l) => l.stage === 'won').length;
  const lost = mine.filter((l) => l.stage === 'lost').length;
  const contentByStatus = Object.fromEntries(
    CONTENT_STATUSES.map((s) => [s, 0]),
  ) as Record<ContentStatus, number>;
  let contentTotal = 0;
  for (const item of content) {
    if (item.campaignId !== campaign.id) continue;
    contentTotal += 1;
    if (item.status in contentByStatus) contentByStatus[item.status] += 1;
  }
  const budget = finiteNonNegative(campaign.budget) ? campaign.budget : null;
  return {
    campaignId: campaign.id,
    leads: mine.length,
    won,
    lost,
    open: mine.length - won - lost,
    pipelineBudget: mine.some((l) => finiteNonNegative(l.budget))
      ? mine.reduce((sum, l) => sum + (finiteNonNegative(l.budget) ? l.budget : 0), 0)
      : null,
    contentTotal,
    contentByStatus,
    costPerLead: budget != null && mine.length > 0 ? budget / mine.length : null,
    costPerWon: budget != null && won > 0 ? budget / won : null,
  };
}

// ── Content calendar ────────────────────────────────────────────────────────
export interface CalendarBucket {
  /** YYYY-MM-DD, or 'unscheduled'. */
  date: string;
  items: MarketingContent[];
}

/**
 * Group content by scheduledDate, soonest first; undated ideas/drafts last
 * under 'unscheduled'. Archived items are excluded unless asked for.
 */
export function groupContentByDate(
  content: MarketingContent[],
  opts: { includeArchived?: boolean } = {},
): CalendarBucket[] {
  const buckets = new Map<string, MarketingContent[]>();
  for (const item of content) {
    if (item.status === 'archived' && !opts.includeArchived) continue;
    const date =
      item.scheduledDate && isYmd(item.scheduledDate)
        ? item.scheduledDate
        : 'unscheduled';
    const list = buckets.get(date) ?? [];
    list.push(item);
    buckets.set(date, list);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => {
      if (a === 'unscheduled') return 1;
      if (b === 'unscheduled') return -1;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map(([date, items]) => ({
      date,
      items: [...items].sort((x, y) => x.title.localeCompare(y.title)),
    }));
}

/** Not-yet-posted items whose planned date has passed — needs a human. */
export function overdueContent(
  content: MarketingContent[],
  today: string = todayYmd(),
): MarketingContent[] {
  return content
    .filter(
      (c) =>
        c.scheduledDate &&
        isYmd(c.scheduledDate) &&
        c.scheduledDate < today &&
        c.status !== 'published_manual' &&
        c.status !== 'archived',
    )
    .sort((a, b) => (a.scheduledDate! < b.scheduledDate! ? -1 : 1));
}

export function upcomingContent(
  content: MarketingContent[],
  today: string = todayYmd(),
  limit = 10,
): MarketingContent[] {
  return content
    .filter(
      (c) =>
        c.scheduledDate &&
        isYmd(c.scheduledDate) &&
        c.scheduledDate >= today &&
        c.status !== 'published_manual' &&
        c.status !== 'archived',
    )
    .sort((a, b) => (a.scheduledDate! < b.scheduledDate! ? -1 : 1))
    .slice(0, limit);
}
