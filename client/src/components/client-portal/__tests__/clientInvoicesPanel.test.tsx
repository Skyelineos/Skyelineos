/**
 * Homeowner invoice portal: status/balance/due render from the payments
 * core, pay button is disabled "coming soon" while ACH is off, a 503 from
 * the intent route flips it back to coming-soon without claiming a payment,
 * draft/void/other-project rows never render, unknowns are never $0.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const authFetchMock = jest.fn<any>();
jest.mock('@/lib/authFetch', () => ({
  authFetch: (...args: any[]) => authFetchMock(...args),
}));
jest.mock('@stripe/stripe-js', () => ({ loadStripe: jest.fn(async () => ({})) }));
jest.mock('@stripe/react-stripe-js', () => {
  const React = require('react');
  return {
    Elements: ({ children }: any) => React.createElement('div', null, children),
    PaymentElement: () => React.createElement('div', null, 'Bank details'),
    useStripe: () => ({ confirmPayment: jest.fn(async () => ({ paymentIntent: { status: 'processing' } })) }),
    useElements: () => ({}),
  };
});

import ClientInvoicesPanel from '../ClientInvoicesPanel';
import {
  fmtCents,
  isPayable,
  normalizePortalInvoices,
  summarizeInvoices,
} from '../clientInvoiceView';

const INVOICE = {
  id: 'inv-a',
  projectId: 'p1',
  drawNumber: 8,
  periodLabel: 'December 1–15, 2026',
  status: 'sent',
  effectiveStatus: 'overdue',
  currency: 'usd',
  amountDueCents: 25764682,
  amountPaidCents: 1000000,
  balanceCents: 24764682,
  dueDate: '2026-12-16',
  sentAt: null,
  paidAt: null,
  achStatus: 'none',
};

function jsonRes(status: number, body: any) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function mockApi(opts: {
  invoices?: any;
  achEnabled?: boolean;
  intent?: { status: number; body: any };
  listStatus?: number;
}) {
  authFetchMock.mockImplementation(async (url: string, init?: any) => {
    if (url.endsWith('/ach/config')) {
      return jsonRes(200, {
        achEnabled: !!opts.achEnabled,
        publishableKey: opts.achEnabled ? 'pk_test_public' : null,
      });
    }
    if (url.endsWith('/ach/payment-intent')) {
      const intent = opts.intent || { status: 503, body: { code: 'stripe_ach_not_configured' } };
      return jsonRes(intent.status, intent.body);
    }
    if (url.endsWith('/client-invoices')) {
      return jsonRes(opts.listStatus || 200, opts.invoices ?? [INVOICE]);
    }
    throw new Error(`unexpected fetch ${url} ${init?.method || ''}`);
  });
}

beforeEach(() => {
  authFetchMock.mockReset();
});

describe('ClientInvoicesPanel', () => {
  test('shows status/balance/due; pay disabled coming-soon while ACH off', async () => {
    mockApi({ achEnabled: false });
    render(<ClientInvoicesPanel projectId="p1" />);
    expect(await screen.findByText('Draw #8 invoice')).toBeTruthy();
    expect(screen.getByText('Overdue')).toBeTruthy();
    expect(screen.getAllByText('$247,646.82').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Due Dec 16, 2026/)).toBeTruthy();
    expect(screen.getByText(/\$10,000\.00 paid of \$257,646\.82/)).toBeTruthy();
    const button = screen.getByRole('button', { name: /Pay by bank — coming soon/ });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Bank pay coming soon/)).toBeTruthy();
    // Disabled means the intent route is never called.
    expect(
      authFetchMock.mock.calls.some(([u]: any[]) => String(u).includes('payment-intent')),
    ).toBe(false);
  });

  test('503 from intent route: coming-soon notice, never claims paid', async () => {
    mockApi({
      achEnabled: true,
      intent: { status: 503, body: { code: 'stripe_ach_not_configured' } },
    });
    render(<ClientInvoicesPanel projectId="p1" />);
    const button = await screen.findByRole('button', { name: /Pay by bank$/ });
    fireEvent.click(button);
    expect(
      await screen.findByText(/no payment was started/),
    ).toBeTruthy();
    expect(screen.queryByText(/payment (complete|successful|received)/i)).toBeNull();
    await waitFor(() => {
      const again = screen.getByRole('button', { name: /coming soon/ });
      expect((again as HTMLButtonElement).disabled).toBe(true);
    });
  });

  test('intent 200 opens Elements, requires authorization, never claims paid', async () => {
    mockApi({
      achEnabled: true,
      intent: { status: 200, body: { paymentIntentId: 'pi_1', clientSecret: 'pi_secret', publishableKey: 'pk_test_public' } },
    });
    render(<ClientInvoicesPanel projectId="p1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Pay by bank$/ }));
    expect(await screen.findByText('Bank details')).toBeTruthy();
    expect(screen.getByText(/authorize this one-time ACH debit/i)).toBeTruthy();
    const authorize = screen.getByRole('button', { name: /Authorize .* bank payment/ });
    expect((authorize as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/payment (complete|successful|received)/i)).toBeNull();
  });

  test('draft, void, and other-project rows never render', async () => {
    mockApi({
      invoices: [
        INVOICE,
        { ...INVOICE, id: 'inv-draft', drawNumber: 9, status: 'draft', effectiveStatus: 'draft' },
        { ...INVOICE, id: 'inv-void', drawNumber: 7, status: 'void', effectiveStatus: 'void' },
        { ...INVOICE, id: 'inv-other', projectId: 'p2', drawNumber: 3 },
      ],
    });
    render(<ClientInvoicesPanel projectId="p1" />);
    expect(await screen.findByText('Draw #8 invoice')).toBeTruthy();
    expect(screen.queryByText('Draw #9 invoice')).toBeNull();
    expect(screen.queryByText('Draw #7 invoice')).toBeNull();
    expect(screen.queryByText('Draw #3 invoice')).toBeNull();
  });

  test('empty list and 403 render honestly, no fabricated invoices', async () => {
    mockApi({ invoices: [] });
    const { unmount } = render(<ClientInvoicesPanel projectId="p1" />);
    expect(await screen.findByText('No invoices yet')).toBeTruthy();
    unmount();
    mockApi({ listStatus: 403, invoices: { error: 'No access to this project' } });
    render(<ClientInvoicesPanel projectId="p1" />);
    expect(
      await screen.findByText(/Invoices are not available for this account/),
    ).toBeTruthy();
    expect(screen.queryByText(/Draw #/)).toBeNull();
  });

  test('processing ACH disables pay with processing label', async () => {
    mockApi({ achEnabled: true, invoices: [{ ...INVOICE, achStatus: 'processing' }] });
    render(<ClientInvoicesPanel projectId="p1" />);
    const button = await screen.findByRole('button', {
      name: /Bank payment processing/,
    });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('clientInvoiceView helpers', () => {
  test('unknown money is null/—, never $0; summary excludes unknowns', () => {
    expect(fmtCents(null)).toBe('—');
    expect(fmtCents(0)).toBe('$0.00');
    const invoices = normalizePortalInvoices([
      INVOICE,
      { ...INVOICE, id: 'inv-x', balanceCents: 'oops', effectiveStatus: 'sent' },
      { ...INVOICE, id: 'inv-paid', status: 'paid', effectiveStatus: 'paid', balanceCents: 0 },
      null,
      { nope: true },
    ]);
    expect(invoices).toHaveLength(3);
    const summary = summarizeInvoices(invoices);
    expect(summary.balanceDueCents).toBe(24764682);
    expect(summary.overdueCount).toBe(1);
    expect(summary.unknownBalanceCount).toBe(1);
  });

  test('isPayable: collectible + positive known balance + not processing', () => {
    const [inv] = normalizePortalInvoices([INVOICE]);
    expect(isPayable(inv)).toBe(true);
    expect(isPayable({ ...inv, achStatus: 'processing' })).toBe(false);
    expect(isPayable({ ...inv, balanceCents: 0 })).toBe(false);
    expect(isPayable({ ...inv, balanceCents: null })).toBe(false);
    expect(
      isPayable({ ...inv, status: 'paid', effectiveStatus: 'paid' }),
    ).toBe(false);
  });
});
