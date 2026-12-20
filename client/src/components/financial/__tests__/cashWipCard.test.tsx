/**
 * CashWipCard consumes the /api/financial/cash-wip shape: unknown
 * contract/billed/AP read "Unknown" (never $0), known balance due and
 * overdue counts render, and a malformed body shows the unknown card.
 */
import { describe, test, expect } from '@jest/globals';
import React from 'react';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import CashWipCard, { isCashWipSummary } from '../CashWipCard';

const KEY = ['/api/financial/cash-wip'];

function renderWith(data: unknown) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(KEY, data);
  return render(
    <QueryClientProvider client={client}>
      <CashWipCard />
    </QueryClientProvider>,
  );
}

const row = {
  projectId: 'p1', projectName: 'Gardanier', projectStatus: 'active',
  contractTotal: null, billed: 100000, collected: 40000, balanceDue: 60000,
  unbilledContract: null, percentBilled: null,
  apUnpaid: null, apUnpaidCount: 0, apOverdueCount: 0,
  overdueCount: 2, invoiceCount: 3, legacyDrawCount: 0, drawInvoiceConflicts: 0, excludedRecords: 0,
};

const summary = {
  asOf: '2026-12-17',
  projects: [row],
  totals: {
    contractTotal: null, projectsMissingContract: 1,
    billed: 100000, collected: 40000, balanceDue: 60000,
    projectsMissingBilling: 0, apUnpaid: null, projectsMissingAp: 1, apUnpaidCount: 0,
    apOverdueCount: 0, overdueCount: 2, projectCount: 1,
  },
  unassignedAp: { apUnpaid: 5000, apUnpaidCount: 1, apOverdueCount: 0, ambiguousCount: 0 },
  excludedRecords: 1,
};

describe('CashWipCard', () => {
  test('unknown contract/AP read Unknown, never $0; balance + overdue render', () => {
    renderWith(summary);
    expect(screen.getByText('Gardanier')).toBeTruthy();
    expect(screen.getAllByText('Unknown').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText('$0.00')).toBeNull();
    expect(screen.getAllByText('$60,000.00').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/1 AP invoice\(s\) totaling \$5,000\.00 match no job name/)).toBeTruthy();
    expect(screen.getByText(/excluded, not counted as \$0/)).toBeTruthy();
  });

  test('malformed body shows the unknown card', () => {
    renderWith({ error: 'Failed to load cash/WIP summary' });
    expect(screen.getByText(/Cash \/ WIP by job is unknown right now/)).toBeTruthy();
  });

  test('isCashWipSummary rejects a row with a string amount', () => {
    expect(isCashWipSummary(summary)).toBe(true);
    expect(isCashWipSummary({
      ...summary,
      projects: [{ ...row, billed: '100000' }],
    })).toBe(false);
  });
});
