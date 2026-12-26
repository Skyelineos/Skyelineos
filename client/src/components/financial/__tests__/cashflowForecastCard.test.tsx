/**
 * CashflowForecastCard: unknown weeks read "Unknown" (never $0), known
 * nets render, malformed body shows the unknown card.
 */
import { describe, test, expect } from '@jest/globals';
import React from 'react';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import CashflowForecastCard, { isCashflowForecast } from '../CashflowForecastCard';

const KEY = ['/api/financial/cashflow-forecast'];
function renderWith(data: unknown) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(KEY, data);
  return render(
    <QueryClientProvider client={client}>
      <CashflowForecastCard />
    </QueryClientProvider>,
  );
}

const week = (over: any) => ({
  week: 1, startDate: '2026-12-17', endDate: '2026-12-23',
  inflowCents: 100000, outflowCents: null, netCents: null,
  cumulativeCents: null, inflowCount: 1, outflowCount: 2,
  pendingReviewOutflowCents: null, overdueInflowCents: 100000,
  overdueOutflowCents: null, unknownInflowCount: 0, unknownOutflowCount: 1,
  ...over,
});

const forecast = {
  asOf: '2026-12-17',
  weeks: [week({}), week({ week: 2, startDate: '2026-12-24', endDate: '2026-12-30', inflowCents: 0, outflowCents: 0, netCents: 0 })],
  openingBalanceCents: null,
  totals: { inflowCents: 100000, outflowCents: null, netCents: null, pendingReviewOutflowCents: null, inflowCount: 1, outflowCount: 2 },
  beyondHorizon: { inflowCents: 0, outflowCents: 0, inflowCount: 0, outflowCount: 0, unknownCount: 0 },
  unscheduled: { inflowCents: 50000, outflowCents: 0, inflowCount: 1, outflowCount: 0 },
  unknownUndatedCount: 0, notYetBilledCount: 1, excludedRecords: 0,
};

describe('CashflowForecastCard', () => {
  test('unknown outflow/net read Unknown; known inflow and unscheduled render', () => {
    renderWith(forecast);
    expect(screen.getAllByText('Unknown').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('$1,000.00').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/have no due date and are not in any week/)).toBeTruthy();
    expect(screen.getByText(/not billed yet and are not forecast/)).toBeTruthy();
  });

  test('malformed body shows the unknown card', () => {
    renderWith({ error: 'Failed' });
    expect(screen.getByText(/forecast is unknown right now/)).toBeTruthy();
    expect(isCashflowForecast(forecast)).toBe(true);
    expect(isCashflowForecast(null)).toBe(false);
  });
});
