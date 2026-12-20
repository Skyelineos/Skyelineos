import { buildMarketingDraftPrompt, parseMarketingDraft, scanDraftClaims } from '../aiDraftRoute';

describe('marketing AI draft (drafts only)', () => {
  test('requires staff facts, forbids invention', () => {
    expect(buildMarketingDraftPrompt({ facts: '' })).toEqual({ ok: false, error: expect.stringMatching(/real project facts/) });
    const ok = buildMarketingDraftPrompt({ facts: 'Framing finished on a mountain home.', channel: 'instagram' });
    expect(ok.ok && ok.prompt).toMatch(/do not invent prices/);
    expect(ok.ok && ok.prompt).toMatch(/human approval/);
  });
  test('parses draft, forces draft status', () => {
    expect(parseMarketingDraft('TITLE: Framing day\nBODY: Walls up.\nHASHTAGS: #customhome')).toEqual({
      title: 'Framing day', body: 'Walls up.', hashtags: '#customhome', status: 'draft',
    });
    expect(parseMarketingDraft('no labels')).toBeNull();
  });
  test('claim scanner flags invented price/date, passes fact-backed', () => {
    const flags = scanDraftClaims('Only $500,000 in June 2027!', 'Framing finished.');
    expect(flags.some((f) => f.startsWith('price'))).toBe(true);
    expect(flags.some((f) => f.startsWith('date'))).toBe(true);
    expect(scanDraftClaims('Sold for $500,000', 'Price was $500,000 per staff.')).toEqual([]);
  });
});
