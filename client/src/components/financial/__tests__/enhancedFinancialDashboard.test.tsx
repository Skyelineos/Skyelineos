/**
 * EnhancedFinancialDashboard consumes the enhanced-summary shape
 * (Claude NO-GO, Dec 16, 2026): nulls read "Unknown" (never $0, never
 * "Gross Profit"), a failed load (500 → fetcher throws → isError) and a
 * malformed body both show the unknown card, and negative money formats
 * as -$1,234.50, not $-1,234.50.
 */
import { describe, test, expect } from '@jest/globals';
import React from 'react';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import EnhancedFinancialDashboard, { isEnhancedSummary } from '../EnhancedFinancialDashboard';

const KEY = ['/api/financial/enhanced-summary'];

function renderWith(data: unknown) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(KEY, data);
  return render(
    <QueryClientProvider client={client}>
      <EnhancedFinancialDashboard />
    </QueryClientProvider>,
  );
}

const base = {
  totalContractValue: 1000000,
  projectsMissingContract: 0,
  totalCosts: 400000,
  hasCostData: true,
  contractValueMinusRecordedCosts: 600000,
  activeProjects: 2,
  completedProjects: 1,
};

describe('EnhancedFinancialDashboard', () => {
  test('renders the renamed field, never labeled Gross Profit', () => {
    renderWith(base);
    expect(screen.getByText('Contract value minus recorded costs')).toBeTruthy();
    expect(screen.getByText('$600,000.00')).toBeTruthy();
    expect(screen.queryByText(/gross profit/i)).toBeNull();
  });

  test('null difference with missing contracts reads Unknown with the reason', () => {
    renderWith({
      ...base,
      projectsMissingContract: 3,
      contractValueMinusRecordedCosts: null,
    });
    expect(screen.getByText(/3 project\(s\) have no contract amount, so contract value and costs would cover different projects/)).toBeTruthy();
    expect(screen.queryByText('$600,000.00')).toBeNull();
  });

  test('all-null summary reads Unknown, never $0', () => {
    renderWith({
      totalContractValue: null,
      projectsMissingContract: 11,
      totalCosts: null,
      hasCostData: false,
      contractValueMinusRecordedCosts: null,
      activeProjects: 0,
      completedProjects: 0,
    });
    expect(screen.getAllByText('Unknown').length).toBeGreaterThanOrEqual(3);
    expect(screen.queryByText('$0.00')).toBeNull();
  });

  test('negative money formats with the sign before the $', () => {
    renderWith({ ...base, contractValueMinusRecordedCosts: -1234.5 });
    expect(screen.getByText('-$1,234.50')).toBeTruthy();
    expect(screen.queryByText('$-1,234.50')).toBeNull();
  });

  test('failed load (500) shows the unknown card, no numbers', async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          queryFn: async () => { throw new Error('Firebase API request failed: 500'); },
        },
      },
    });
    render(
      <QueryClientProvider client={client}>
        <EnhancedFinancialDashboard />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/Financial summary is unknown right now/)).toBeTruthy();
    expect(screen.queryByText(/Recorded contract value/)).toBeNull();
  });

  test('malformed bodies (error object, mock [], old grossProfit shape) are unknown', () => {
    expect(isEnhancedSummary({ error: 'Failed to load financial summary' })).toBe(false);
    expect(isEnhancedSummary([])).toBe(false);
    expect(isEnhancedSummary(null)).toBe(false);
    const { contractValueMinusRecordedCosts: _dropped, ...oldShape } = base;
    expect(isEnhancedSummary({ ...oldShape, grossProfit: 600000 })).toBe(false);
    expect(isEnhancedSummary(base)).toBe(true);

    renderWith({ error: 'Failed to load financial summary' });
    expect(screen.getByText(/Financial summary is unknown right now/)).toBeTruthy();
  });
});
