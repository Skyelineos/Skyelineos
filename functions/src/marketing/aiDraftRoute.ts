/**
 * AI marketing draft assist — GC/admin only, drafts only.
 * Returns text for human edit in Marketing form. Never posts/sends/schedules.
 * Input facts are staff-supplied; prompt forbids inventing prices/dates/claims.
 */
import type { Application } from 'express';
import { requireGcOnly } from '../middleware/rbac';

const CHANNELS = new Set(['instagram','facebook','tiktok','youtube','google','website','email','event','parade_of_homes','print','other']);
const clean = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);

export function buildMarketingDraftPrompt(input: any): { ok: true; prompt: string } | { ok: false; error: string } {
  const facts = clean(input?.facts, 3000);
  const channel = clean(input?.channel, 40) || 'instagram';
  if (!facts) return { ok: false, error: 'Add the real project facts first — AI will not invent them.' };
  if (!CHANNELS.has(channel)) return { ok: false, error: 'Pick a valid channel.' };
  const campaign = clean(input?.campaignName, 200);
  const goal = clean(input?.goal, 500);
  const tone = clean(input?.tone, 120) || 'warm, plain-spoken, premium but not salesy';
  return { ok: true, prompt: `Write ONE marketing post DRAFT for a custom home builder for channel: ${channel}.
Tone: ${tone}. ${campaign ? `Campaign: ${campaign}.` : ''} ${goal ? `Goal: ${goal}.` : ''}
Use ONLY these staff-supplied facts; do not invent prices, dates, locations, awards, client names, or results:
${facts}

Return exactly:
TITLE: <short title>
BODY: <post copy, channel-appropriate length>
HASHTAGS: <hashtags or NONE>
This is a draft for human approval. Do not claim it is posted or scheduled.` };
}

export function parseMarketingDraft(text: string) {
  const get = (label: string) => {
    const m = text.match(new RegExp(`${label}:\\s*([\\s\\S]*?)(?=\\n(?:TITLE|BODY|HASHTAGS):|$)`, 'i'));
    return (m?.[1] || '').trim();
  };
  const title = get('TITLE').slice(0, 160);
  const body = get('BODY').slice(0, 4000);
  let hashtags = get('HASHTAGS').slice(0, 500);
  if (/^none$/i.test(hashtags)) hashtags = '';
  if (!body) return null;
  return { title: title || 'AI draft — review before posting', body, hashtags, status: 'draft' as const };
}

/** Flag prices/dates/awards in the draft that are not in staff facts. */
export function scanDraftClaims(draftText: string, facts: string): string[] {
  const flags: string[] = [];
  const norm = (v: string) => v.toLowerCase().replace(/[,\s]+/g, '');
  const factsNorm = norm(facts);
  const patterns: Array<[RegExp, string]> = [
    [/\$[\d,]+(?:\.\d+)?[kKmM]?/g, 'price'],
    [/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?/gi, 'date'],
    [/\b\d{4}\b/g, 'year'],
    [/\b(?:award[- ]winning|best of|#1|number one|parade of homes winner)\b/gi, 'award claim'],
    [/\b\d+(?:\.\d+)?%\b/g, 'percent claim'],
  ];
  for (const [re, label] of patterns) {
    for (const m of draftText.matchAll(re)) {
      if (!factsNorm.includes(norm(m[0]))) flags.push(`${label}: ${m[0]}`);
    }
  }
  return [...new Set(flags)];
}

export function registerMarketingAiDraftRoute(app: Application) {
  app.post('/api/marketing/ai-draft', requireGcOnly, async (req: any, res: any) => {
    const built = buildMarketingDraftPrompt(req.body || {});
    if (built.ok === false) return res.status(400).json({ error: built.error });
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return res.status(503).json({ error: 'AI draft assist is not configured.' });
    try {
      const Anthropic = require('@anthropic-ai/sdk');
      const client = new Anthropic({ apiKey });
      const message = await client.messages.create({
        model: 'claude-sonnet-4-6', max_tokens: 700,
        messages: [{ role: 'user', content: built.prompt }],
      });
      const text = message.content?.find((c: any) => c.type === 'text')?.text || '';
      const draft = parseMarketingDraft(text);
      if (!draft) return res.status(502).json({ error: 'AI returned no usable draft. Nothing was saved or posted.' });
      const claimFlags = scanDraftClaims(`${draft.title} ${draft.body}`, clean(req.body?.facts, 3000));
      return res.json({ ok: true, draft, autoPosted: false, claimFlags, provenance: { factsSupplied: true, model: 'claude-sonnet-4-6' } });
    } catch (err: any) {
      console.error('Marketing AI draft error:', err?.message || err);
      return res.status(502).json({ error: 'AI draft failed. Nothing was saved or posted.' });
    }
  });
}
