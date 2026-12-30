/**
 * Reports org isolation (Builder2): the five money lists must be
 * dual-read org-filtered. Legacy aggregates exclude other-org stamped
 * rows; a non-legacy org excludes unstamped + legacy rows;
 * needs-selection subscribes to nothing and shows no figures.
 * Helper semantics themselves are covered by settingsDoc.test.ts.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import React from 'react';
import { render, screen, act } from '@testing-library/react';

const authState: { activeOrgId: string | null; orgStatus: string } = {
  activeOrgId: null,
  orgStatus: 'legacy',
};
const listeners = new Map<string, (s: any) => void>();

jest.mock('@/hooks/use-auth', () => ({ useAuth: () => authState }));
jest.mock('@/lib/firebase', () => ({ db: {} }));
jest.mock('firebase/firestore', () => ({
  collection: (_db: any, name: string) => ({ name }),
  query: (c: any) => c,
  orderBy: () => ({}),
  onSnapshot: (ref: any, cb: any) => {
    listeners.set(ref.name, cb);
    return () => listeners.delete(ref.name);
  },
}));
jest.mock('@/components/layout/AppLayout', () => ({
  AppLayout: ({ children }: any) => <div>{children}</div>,
}));
jest.mock('@/components/common/PageHeader', () => ({
  PageHeader: ({ title }: any) => <h1>{title}</h1>,
}));
jest.mock('@/components/ui/card', () => ({
  Card: ({ children }: any) => <div>{children}</div>,
  CardContent: ({ children }: any) => <div>{children}</div>,
  CardHeader: ({ children }: any) => <div>{children}</div>,
  CardTitle: ({ children }: any) => <div>{children}</div>,
}));

import Reports from '../Reports';

const snap = (rows: any[]) => ({
  docs: rows.map((r, i) => ({ id: r.id ?? `doc${i}`, data: () => r })),
});

const CONTRACTS = [
  { id: 'c1', type: 'client_build', contractAmount: 100000 },
  { id: 'c2', type: 'client_build', contractAmount: 50000, orgId: 'skyeline' },
  { id: 'c3', type: 'client_build', contractAmount: 777000, orgId: 'orgB' },
];

function feedAll() {
  act(() => {
    listeners.get('contracts')?.(snap(CONTRACTS));
    for (const k of ['projects', 'estimates', 'clients', 'bills']) {
      listeners.get(k)?.(snap([]));
    }
  });
}

beforeEach(() => {
  listeners.clear();
  authState.activeOrgId = null;
  authState.orgStatus = 'legacy';
});

describe('Reports org filter', () => {
  test('legacy scope excludes other-org stamped contracts', () => {
    render(<Reports />);
    feedAll();
    expect(screen.getAllByText('$150,000')[0]).toBeTruthy();
    expect(screen.queryByText('$927,000')).toBeNull();
  });

  test('non-legacy org excludes unstamped and legacy contracts', () => {
    authState.activeOrgId = 'orgB';
    authState.orgStatus = 'active';
    render(<Reports />);
    feedAll();
    expect(screen.getAllByText('$777,000')[0]).toBeTruthy();
    expect(screen.queryByText('$150,000')).toBeNull();
  });

  test('needs-selection subscribes to nothing, shows no figures', () => {
    authState.activeOrgId = null;
    authState.orgStatus = 'needs-selection';
    render(<Reports />);
    expect(listeners.size).toBe(0);
    expect(screen.queryByText('$150,000')).toBeNull();
    expect(screen.queryByText('$777,000')).toBeNull();
  });
});
