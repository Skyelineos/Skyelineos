/**
 * Stripe ACH checklist card: staff-only rendering (non-finance roles see
 * nothing and never probe the endpoint), honest OFF/TEST/LIVE badge, manual
 * items labeled as manual, malformed payloads never read as "enabled".
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';

const authFetchMock = jest.fn<any>();
jest.mock('@/lib/authFetch', () => ({
  authFetch: (...args: any[]) => authFetchMock(...args),
}));

let staff = true;
jest.mock('@/hooks/useRoleAccess', () => ({
  useRoleAccess: () => ({ canAccessFinancials: () => staff }),
}));

import {
  StripeAchChecklistCard,
  normalizeStripeChecklist,
} from '../StripeAchChecklistCard';

const OFF = {
  enabled: false,
  mode: null,
  missing: ['STRIPE_ACH_ENABLED'],
  problems: [],
  items: [
    { id: 'secret_key', label: 'Secret key set (server only)', ok: false, detail: 'not set' },
    { id: 'webhook_endpoint', label: 'Webhook endpoint registered', ok: null, detail: 'manual' },
  ],
};

beforeEach(() => {
  authFetchMock.mockReset();
  staff = true;
});

describe('normalizeStripeChecklist', () => {
  test('malformed payloads never read as enabled', () => {
    for (const bad of [null, undefined, 'x', 42, {}, { enabled: 'true' }, { enabled: 1 }]) {
      expect(normalizeStripeChecklist(bad).enabled).toBe(false);
    }
    expect(normalizeStripeChecklist({ enabled: true, mode: 'banana' }).mode).toBeNull();
    expect(normalizeStripeChecklist(OFF).items[1].ok).toBeNull();
  });
});

describe('StripeAchChecklistCard', () => {
  test('non-staff roles see nothing and never call the endpoint', () => {
    staff = false;
    const { container } = render(<StripeAchChecklistCard />);
    expect(container.textContent).toBe('');
    expect(authFetchMock).not.toHaveBeenCalled();
  });

  test('staff see OFF badge, failing item, and manual item labeled manual', async () => {
    authFetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => OFF });
    render(<StripeAchChecklistCard />);
    await waitFor(() => expect(screen.getByText(/OFF — disabled by default/)).toBeTruthy());
    expect(screen.getByText(/Secret key set/)).toBeTruthy();
    expect(screen.getByText(/confirm manually/)).toBeTruthy();
    expect(authFetchMock).toHaveBeenCalledWith('/api/stripe/ach/checklist');
  });

  test('live mode is labeled as real money; fetch failure reads as OFF', async () => {
    authFetchMock.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ ...OFF, enabled: true, mode: 'live', missing: [] }),
    });
    render(<StripeAchChecklistCard />);
    await waitFor(() => expect(screen.getByText(/LIVE — real money/)).toBeTruthy());
  });

  test('403/error never claims enabled', async () => {
    authFetchMock.mockResolvedValue({ ok: false, status: 403, json: async () => ({}) });
    render(<StripeAchChecklistCard />);
    await waitFor(() => expect(screen.getByText(/Treat bank payments as OFF/)).toBeTruthy());
  });
});
