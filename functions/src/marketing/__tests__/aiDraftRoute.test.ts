import { buildMarketingDraftPrompt, parseMarketingDraft } from '../aiDraftRoute';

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
});
