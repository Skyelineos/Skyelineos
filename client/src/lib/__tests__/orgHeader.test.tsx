import { describe, test, expect, afterEach } from '@jest/globals';
import {
  clearActiveOrgSelection, setActiveOrgSelection, withOrgHeader,
} from '../orgHeader';

const ORIGIN = 'https://skyelineos.web.app';
const auth = { Authorization: 'Bearer token' };
afterEach(() => clearActiveOrgSelection());

describe('withOrgHeader (raw fetch closure)', () => {
  test('authenticated same-origin /api raw fetch gains active X-Org-Id', () => {
    setActiveOrgSelection('u1', 'orgA', 'active');
    const [, init] = withOrgHeader('/api/projects/p1/selections', { headers: auth }, ORIGIN);
    const h = new Headers(init?.headers);
    expect(h.get('X-Org-Id')).toBe('orgA');
    expect(h.get('Authorization')).toBe('Bearer token');
  });
  test('stale X-Org-Id is deleted when no active selection', () => {
    setActiveOrgSelection('u1', null, 'legacy');
    const [, init] = withOrgHeader('/api/projects', {
      headers: { ...auth, 'X-Org-Id': 'orgStale' },
    }, ORIGIN);
    expect(new Headers(init?.headers).has('X-Org-Id')).toBe(false);
  });
  test('public/token, cross-origin, and non-api requests pass through untouched', () => {
    setActiveOrgSelection('u1', 'orgA', 'active');
    const pub = { method: 'POST' };
    expect(withOrgHeader('/api/leads/public-intake', pub, ORIGIN)[1]).toBe(pub);
    const cross = { headers: auth };
    expect(withOrgHeader('https://example.com/api/x', cross, ORIGIN)[1]).toBe(cross);
    const other = { headers: auth };
    expect(withOrgHeader('/assets/app.js', other, ORIGIN)[1]).toBe(other);
  });
});
