import { describe, it, expect } from '@jest/globals';
import {
  awardActionForStatus,
  awardActionLabel,
  canDeselectBid,
  bidStatusLabel,
  poBudgetLabel,
  COMPLIANCE_REQUIRED_AT_BID_SUBMIT,
} from '../awardFlow';

describe('awardFlow — leveling award actions', () => {
  it('offers Award for received and pending_review bids', () => {
    expect(awardActionForStatus('received')).toBe('award');
    expect(awardActionForStatus('pending_review')).toBe('award');
    expect(awardActionLabel('award')).toBe('Award');
  });

  it('offers Finalize Award for selected-pending-paperwork bids', () => {
    expect(awardActionForStatus('selected_pending_paperwork')).toBe('finalize');
    expect(awardActionLabel('finalize')).toBe('Finalize Award');
  });

  it('offers no award action once awarded/declined/expired/unknown', () => {
    for (const s of ['awarded', 'declined', 'expired', '', undefined, null]) {
      expect(awardActionForStatus(s as any)).toBeNull();
    }
  });

  it('deselect only for awarded or selected-pending-paperwork', () => {
    expect(canDeselectBid('awarded')).toBe(true);
    expect(canDeselectBid('selected_pending_paperwork')).toBe(true);
    for (const s of ['received', 'pending_review', 'declined', 'expired', undefined]) {
      expect(canDeselectBid(s as any)).toBe(false);
    }
  });

  it('labels statuses in plain language, never raw enum', () => {
    expect(bidStatusLabel('selected_pending_paperwork')).toBe('Selected — pending paperwork');
    expect(bidStatusLabel('received')).toBe('Received');
    expect(bidStatusLabel('awarded')).toBe('Awarded');
    expect(bidStatusLabel(undefined)).toBe('Unknown');
  });

  it('insurance/W-9 are not required at bid submit — only after award', () => {
    expect(COMPLIANCE_REQUIRED_AT_BID_SUBMIT).toBe(false);
  });

  it('PO budget label keeps unknown unknown (never $0 / in-budget)', () => {
    expect(poBudgetLabel('within')).toContain('within');
    expect(poBudgetLabel('over')).toContain('OVER');
    expect(poBudgetLabel('no_budget_line')).toContain('not $0');
    expect(poBudgetLabel(null)).toContain('unknown');
    expect(poBudgetLabel(undefined)).toContain('unknown');
  });
});
