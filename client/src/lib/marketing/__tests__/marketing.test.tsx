import { describe, expect, it } from '@jest/globals';
import {
  aggregateLeadSources,
  campaignStats,
  draftCopyText,
  groupContentByDate,
  isYmd,
  leadMatchesCampaign,
  overdueContent,
  upcomingContent,
  validateCampaign,
  validateContent,
  type LeadLike,
  type MarketingCampaign,
  type MarketingContent,
} from '../marketing';

const campaign: MarketingCampaign = {
  id: 'c1',
  name: 'Parade of Homes 2026',
  channel: 'parade_of_homes',
  status: 'active',
  budget: 10000,
  leadSource: 'parade_of_homes',
  sourceDetail: 'Parade of Homes 2026',
};

const leads: LeadLike[] = [
  { id: '1', source: 'parade_of_homes', sourceDetail: ' parade of homes 2026 ', stage: 'won', budget: 2000000 },
  { id: '2', source: 'parade_of_homes', sourceDetail: 'Parade of Homes 2026', stage: 'lost', budget: 1500000 },
  { id: '3', source: 'parade_of_homes', sourceDetail: 'Parade of Homes 2025', stage: 'new_lead' },
  { id: '4', source: 'referral', sourceDetail: 'Parade of Homes 2026', stage: 'won' },
  { id: '5', source: null, stage: 'new_lead' },
];

const content: MarketingContent[] = [
  { id: 'a', title: 'Reveal reel', campaignId: 'c1', channel: 'instagram', status: 'scheduled', scheduledDate: '2026-12-20', body: 'Tour day' },
  { id: 'b', title: 'Old draft', campaignId: 'c1', channel: 'instagram', status: 'draft', scheduledDate: '2026-12-10', body: 'x' },
  { id: 'c', title: 'Idea no date', channel: 'facebook', status: 'idea' },
  { id: 'd', title: 'Posted', campaignId: 'c1', channel: 'instagram', status: 'published_manual', scheduledDate: '2026-12-01' },
  { id: 'e', title: 'Archived', channel: 'instagram', status: 'archived', scheduledDate: '2026-12-21' },
];

describe('validation', () => {
  it('accepts a good campaign and flags bad dates/budget/source', () => {
    expect(validateCampaign(campaign)).toEqual([]);
    expect(validateCampaign({ ...campaign, name: ' ' })).toContain('Campaign name is required.');
    expect(validateCampaign({ ...campaign, startDate: '2026-02-30' })).toContain('Start date must be a valid date.');
    expect(validateCampaign({ ...campaign, startDate: '2026-12-10', endDate: '2026-12-01' })).toContain('End date is before the start date.');
    expect(validateCampaign({ ...campaign, budget: -5 })).toContain('Budget must be $0 or more.');
    expect(validateCampaign({ ...campaign, leadSource: 'tiktok' as never })).toContain('Lead source must match a Sales lead source.');
  });

  it('ready/scheduled content needs copy; scheduled needs a date', () => {
    expect(validateContent(content[0])).toEqual([]);
    expect(validateContent({ title: 'T', channel: 'instagram', status: 'ready', body: ' ' })).toContain('A ready/scheduled post needs draft copy first.');
    expect(validateContent({ title: 'T', channel: 'instagram', status: 'scheduled', body: 'hi' })).toContain('A scheduled post needs a date.');
    expect(validateContent({ title: 'T', channel: 'instagram', status: 'draft', linkUrl: 'example.com' })).toContain('Link must start with http:// or https://');
  });

  it('isYmd rejects impossible dates', () => {
    expect(isYmd('2026-12-17')).toBe(true);
    expect(isYmd('2026-13-01')).toBe(false);
    expect(isYmd('12/17/2026')).toBe(false);
    expect(isYmd(null)).toBe(false);
  });
});

describe('lead source tracking reuses Sales shape', () => {
  it('aggregates by source with won/lost/open and detail breakdown', () => {
    const rows = aggregateLeadSources(leads);
    const parade = rows.find((r) => r.source === 'parade_of_homes')!;
    expect(parade.leads).toBe(3);
    expect(parade.won).toBe(1);
    expect(parade.lost).toBe(1);
    expect(parade.open).toBe(1);
    expect(parade.conversionRate).toBe(0.5);
    expect(parade.pipelineBudget).toBe(3500000);
    expect(parade.details[0]).toEqual({ detail: 'parade of homes 2026', leads: 2, won: 1 });
    expect(rows.find((r) => r.source === 'unknown')?.leads).toBe(1);
    expect(rows[0].source).toBe('parade_of_homes');
  });

  it('campaign attribution needs source AND sourceDetail match', () => {
    expect(leadMatchesCampaign(leads[0], campaign)).toBe(true);
    expect(leadMatchesCampaign(leads[2], campaign)).toBe(false); // wrong year detail
    expect(leadMatchesCampaign(leads[3], campaign)).toBe(false); // referral, not parade
    // Falls back to campaign name when sourceDetail blank.
    expect(leadMatchesCampaign(leads[0], { ...campaign, sourceDetail: null })).toBe(true);
    // No leadSource set → never attributes (no silent credit).
    expect(leadMatchesCampaign(leads[0], { ...campaign, leadSource: null })).toBe(false);
  });

  it('campaign stats: cost per lead/won, unknown stays null', () => {
    const s = campaignStats(campaign, leads, content);
    expect(s.leads).toBe(2);
    expect(s.won).toBe(1);
    expect(s.costPerLead).toBe(5000);
    expect(s.costPerWon).toBe(10000);
    expect(s.contentTotal).toBe(3);
    expect(s.contentByStatus.published_manual).toBe(1);
    const noBudget = campaignStats({ ...campaign, budget: null }, leads, content);
    expect(noBudget.costPerLead).toBeNull();
    const noLeads = campaignStats({ ...campaign, id: 'x', sourceDetail: 'Nope' }, leads, content);
    expect(noLeads.costPerLead).toBeNull();
  });
});

describe('content calendar', () => {
  it('groups by date, unscheduled last, archived excluded', () => {
    const buckets = groupContentByDate(content);
    expect(buckets.map((b) => b.date)).toEqual(['2026-12-01', '2026-12-10', '2026-12-20', 'unscheduled']);
    expect(groupContentByDate(content, { includeArchived: true }).map((b) => b.date)).toContain('2026-12-21');
  });

  it('overdue/upcoming skip posted + archived', () => {
    expect(overdueContent(content, '2026-12-17').map((c) => c.id)).toEqual(['b']);
    expect(upcomingContent(content, '2026-12-17').map((c) => c.id)).toEqual(['a']);
  });

  it('draftCopyText joins body and hashtags for manual copy-paste', () => {
    expect(draftCopyText({ body: 'Hello', hashtags: '#utah' })).toBe('Hello\n\n#utah');
    expect(draftCopyText({ body: ' Hello ' })).toBe('Hello');
    expect(draftCopyText({})).toBe('');
  });
});
