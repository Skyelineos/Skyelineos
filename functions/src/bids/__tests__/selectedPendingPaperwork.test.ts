import { isPaperworkOnlyMissing, paperworkRequestEmail, SELECTED_PENDING_PAPERWORK } from '../awardBidRoute';

describe('selected pending paperwork', () => {
  it('status constant', () => {
    expect(SELECTED_PENDING_PAPERWORK).toBe('selected_pending_paperwork');
  });
  it('paperwork-only missing', () => {
    expect(isPaperworkOnlyMissing(['W-9 tax form', 'Certificate of Insurance (expired 2025-01-01)', 'Signed Subcontractor Agreement', 'Contractor license number'])).toBe(true);
  });
  it('ownership/invitation blockers are not paperwork-only', () => {
    expect(isPaperworkOnlyMissing(['W-9 tax form', 'Bid invitation (not invited)'])).toBe(false);
    expect(isPaperworkOnlyMissing([])).toBe(false);
  });
  it('winner email lists only missing items, escapes html', () => {
    const { subject, html } = paperworkRequestEmail({
      firstName: '<Bob>', trade: 'framing', projectName: 'Provo Spec', amount: 12345.6,
      missingItems: ['W-9 tax form'],
    });
    expect(subject).toContain('paperwork needed');
    expect(html).toContain('W-9 tax form');
    expect(html).not.toContain('Certificate of Insurance');
    expect(html).toContain('&lt;Bob&gt;');
    expect(html).toContain('$12,345.60');
  });
});
