/**
 * Calendar token refresh persistence: dot-path update with a real
 * Firestore Timestamp (the old set/merge replaced the calendar map and
 * carried a function-valued expiresAt Firestore rejects).
 */
import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { Timestamp } from 'firebase-admin/firestore';
import { getServerCalendarToken } from '../calendarService';

function fakeDb(calendar: any) {
  const update = jest.fn(async () => undefined);
  const set = jest.fn(async () => undefined);
  const db: any = {
    collection: () => ({
      doc: () => ({
        get: async () => ({ exists: true, data: () => ({ calendar }) }),
        update,
        set,
      }),
    }),
  };
  return { db, update, set };
}

const OLD_ENV = { ...process.env };
beforeEach(() => {
  process.env.GOOGLE_CLIENT_ID = 'cid';
  process.env.GOOGLE_CLIENT_SECRET = 'secret';
});
afterEach(() => {
  process.env = { ...OLD_ENV };
  jest.restoreAllMocks();
});

describe('getServerCalendarToken', () => {
  test('returns cached token while still valid, no refresh call', async () => {
    const { db, update } = fakeDb({
      refreshToken: 'r1',
      accessToken: 'cached',
      expiresAt: Timestamp.fromMillis(Date.now() + 3600_000),
    });
    const fetchSpy = jest.spyOn(globalThis, 'fetch' as any);
    await expect(getServerCalendarToken(db)).resolves.toBe('cached');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  test('expired token refreshes and persists via dot-path update with Timestamp expiry', async () => {
    const { db, update, set } = fakeDb({
      refreshToken: 'r1',
      accessToken: 'stale',
      expiresAt: Timestamp.fromMillis(Date.now() - 1000),
      email: 'tyler@example.com',
      scope: 'calendar.events',
    });
    jest.spyOn(globalThis, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: 'fresh', expires_in: 3600 }),
    } as any);

    await expect(getServerCalendarToken(db)).resolves.toBe('fresh');
    expect(set).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    const patch = (update.mock.calls[0] as any[])[0];
    expect(patch['calendar.accessToken']).toBe('fresh');
    expect(patch['calendar.refreshToken']).toBe('r1'); // preserved when Google omits it
    expect(patch['calendar.expiresAt']).toBeInstanceOf(Timestamp);
    expect(patch['calendar.expiresAt'].toMillis()).toBeGreaterThan(Date.now());
    // No whole-map replacement: email/scope/orgId survive untouched.
    expect(patch.calendar).toBeUndefined();
  });

  test('no stored connection -> null', async () => {
    const { db } = fakeDb(undefined);
    await expect(getServerCalendarToken(db)).resolves.toBeNull();
  });
});
