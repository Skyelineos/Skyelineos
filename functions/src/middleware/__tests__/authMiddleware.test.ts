/**
 * Auth-middleware security regression tests (SKY-003 round 6, Priority 4).
 *
 * Tests createAuthMiddleware / isSessionAfterCutoff / resolveUserProfile
 * (functions/src/middleware/authMiddleware.ts) with a fake Express
 * req/res/next and an in-memory fake Firestore — no emulator, no
 * network, no live Firebase. firebase-admin is mocked; the
 * verifyIdToken mock is stashed on globalThis so individual tests can
 * change the decoded token (including auth_time).
 *
 * What is pinned here (each test fails if the guard regresses):
 *  1. A post-cutoff token passes: next() is called, req.user is the
 *     decoded token, and req.userProfile is resolved from the users
 *     doc (role from Firestore, not the token).
 *  2. A pre-cutoff token is REJECTED with 401 — an otherwise valid
 *     older session must not reach authenticated API endpoints
 *     (ChatGPT fifth review: authMiddleware did not enforce the
 *     emergency auth_time cutoff; the cutoff lived only in the
 *     Firestore rules, which the Admin SDK bypasses).
 *  3. A token minted EXACTLY at the cutoff is rejected (the rule is
 *     auth_time > cutoff, not >=).
 *  4. A token with NO auth_time is rejected (fail closed — the session
 *     cannot prove it was minted after the cutoff).
 *  5. A token with a non-numeric auth_time is rejected (fail closed).
 *  6. Missing auth header -> 401 'No token'; invalid token (verify
 *     throws) -> 401 'Invalid token' (existing behavior preserved).
 *  7. A post-cutoff token with NO user doc still passes, with the
 *     fallback client profile (legitimate first sign-ins are not
 *     blocked by the cutoff).
 *  8. isSessionAfterCutoff boundary values, unit-tested directly.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import {
  blockedRoleReason,
  createAuthMiddleware,
  isPendingRole,
  isSessionAfterCutoff,
  normalizeApiPath,
  resolveUserProfile,
  SESSION_CUTOFF_AUTH_TIME,
} from '../authMiddleware';

// --- firebase-admin mock ---
jest.mock('firebase-admin', () => {
  const verifyIdToken = jest.fn(async (_token: string) => ({
    uid: 'user-1',
    email: 'user@test.local',
    email_verified: true,
    auth_time: 1796582401,
  }));
  (globalThis as any).__mockAdmin = { verifyIdToken };
  return {
    auth: () => ({ verifyIdToken }),
    firestore: {
      FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
    },
  };
});

function getVerifyMock() {
  return (globalThis as any).__mockAdmin.verifyIdToken as any;
}

/** In-memory fake Firestore: users collection, doc get only. */
function makeDb(seedDocs: Record<string, any> = {}) {
  const store = new Map<string, any>();
  for (const [path, data] of Object.entries(seedDocs)) store.set(path, data);
  return {
    store,
    collection: (name: string) => ({
      doc: (id: string) => ({
        id,
        path: `${name}/${id}`,
        get: async () => {
          const data = store.get(`${name}/${id}`);
          return { exists: data !== undefined, data: () => data };
        },
      }),
    }),
  };
}

function makeReqRes(authHeader?: string, method = 'GET', path = '/projects') {
  const req: any = { headers: {}, method, path };
  if (authHeader !== undefined) req.headers.authorization = authHeader;
  let statusCode = 200;
  let payload: any;
  const res: any = {
    status: (code: number) => {
      statusCode = code;
      return res;
    },
    json: (data: any) => {
      payload = data;
      return res;
    },
    _get: () => ({ statusCode, payload }),
  };
  const next = jest.fn();
  return { req, res, next };
}

const defaultSeedDocs: Record<string, any> = {
  'users/user-1': { role: 'sub', email: 'user@test.local', permissions: ['read'], name: 'User One' },
};

function setToken(decoded: any) {
  getVerifyMock().mockImplementation(async (_token: string) => decoded);
}

beforeEach(() => {
  getVerifyMock().mockReset();
  setToken({
    uid: 'user-1',
    email: 'user@test.local',
    email_verified: true,
    auth_time: 1796582401,
  });
});

describe('createAuthMiddleware', () => {
  test('post-cutoff token passes and resolves the profile from Firestore', async () => {
    const db = makeDb(defaultSeedDocs);
    const handler = createAuthMiddleware(db as any);
    const { req, res, next } = makeReqRes('Bearer x');
    await handler(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res._get().statusCode).toBe(200);
    expect(req.user.uid).toBe('user-1');
    expect(req.userProfile.role).toBe('sub');
    expect(req.userProfile.email).toBe('user@test.local');
  });

  test('pre-cutoff token is rejected with 401 — next is NOT called (SKY-003 round 6, P4)', async () => {
    setToken({
      uid: 'user-1',
      email: 'user@test.local',
      email_verified: true,
      auth_time: 1700000000,
    });
    const db = makeDb(defaultSeedDocs);
    const handler = createAuthMiddleware(db as any);
    const { req, res, next } = makeReqRes('Bearer x');
    await handler(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/i);
    expect(req.user).toBeUndefined();
    expect(req.userProfile).toBeUndefined();
  });

  test('token minted EXACTLY at the cutoff is rejected (the rule is auth_time > cutoff, not >=)', async () => {
    setToken({
      uid: 'user-1',
      email: 'user@test.local',
      email_verified: true,
      auth_time: SESSION_CUTOFF_AUTH_TIME,
    });
    const db = makeDb(defaultSeedDocs);
    const handler = createAuthMiddleware(db as any);
    const { req, res, next } = makeReqRes('Bearer x');
    await handler(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res._get().statusCode).toBe(401);
  });

  test('token with NO auth_time is rejected (fail closed)', async () => {
    setToken({ uid: 'user-1', email: 'user@test.local', email_verified: true });
    const db = makeDb(defaultSeedDocs);
    const handler = createAuthMiddleware(db as any);
    const { req, res, next } = makeReqRes('Bearer x');
    await handler(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res._get().statusCode).toBe(401);
  });

  test('token with a non-numeric auth_time is rejected (fail closed)', async () => {
    setToken({
      uid: 'user-1',
      email: 'user@test.local',
      email_verified: true,
      auth_time: '1796582401',
    });
    const db = makeDb(defaultSeedDocs);
    const handler = createAuthMiddleware(db as any);
    const { req, res, next } = makeReqRes('Bearer x');
    await handler(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res._get().statusCode).toBe(401);
  });

  test('missing auth header -> 401, next not called', async () => {
    const db = makeDb(defaultSeedDocs);
    const handler = createAuthMiddleware(db as any);
    const { req, res, next } = makeReqRes();
    await handler(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toBe('No token');
  });

  test('verifyIdToken throwing -> 401 Invalid token', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => {
      throw new Error('bad token');
    });
    const db = makeDb(defaultSeedDocs);
    const handler = createAuthMiddleware(db as any);
    const { req, res, next } = makeReqRes('Bearer x');
    await handler(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toBe('Invalid token');
  });

  test('post-cutoff token with NO user doc still passes, with the fallback client profile', async () => {
    const db = makeDb({});
    const handler = createAuthMiddleware(db as any);
    const { req, res, next } = makeReqRes('Bearer x');
    await handler(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.userProfile.role).toBe('client');
    expect(req.userProfile.permissions).toEqual(['read']);
  });
});

describe('isSessionAfterCutoff', () => {
  test('boundary values', () => {
    expect(SESSION_CUTOFF_AUTH_TIME).toBe(1796582400);
    expect(isSessionAfterCutoff({ auth_time: 1796582401 })).toBe(true);
    expect(isSessionAfterCutoff({ auth_time: 1796582400 })).toBe(false);
    expect(isSessionAfterCutoff({ auth_time: 1700000000 })).toBe(false);
    expect(isSessionAfterCutoff({})).toBe(false);
    expect(isSessionAfterCutoff(null)).toBe(false);
    expect(isSessionAfterCutoff(undefined)).toBe(false);
    expect(isSessionAfterCutoff({ auth_time: '1796582401' })).toBe(false);
    expect(isSessionAfterCutoff({ auth_time: NaN })).toBe(false);
  });
});

describe('resolveUserProfile', () => {
  test('returns the Firestore doc role when present, client fallback when absent', async () => {
    const db = makeDb(defaultSeedDocs);
    const found = await resolveUserProfile(db as any, { uid: 'user-1', email: 'user@test.local' });
    expect(found.role).toBe('sub');
    expect(found.id).toBe('user-1');
    const missing = await resolveUserProfile(db as any, { uid: 'ghost-1', email: 'ghost@test.local' });
    expect(missing.role).toBe('client');
    expect(missing.permissions).toEqual(['read']);
  });
});

describe('wave11 deactivation revocation', () => {
  test('explicit deactivation strips role/permissions; legacy missing fields stay active', async () => {
    const db = makeDb({
      'users/designer-off': { role: 'designer', active: false, status: 'deactivated', permissions: ['all'] },
      'users/designer-legacy': { role: 'designer' },
    });
    const off = await resolveUserProfile(db as any, { uid: 'designer-off', email: 'd@test.local' });
    expect(off.role).toBe('deactivated');
    expect(off.permissions).toEqual([]);
    expect(off.active).toBe(false);
    const legacy = await resolveUserProfile(db as any, { uid: 'designer-legacy', email: 'd2@test.local' });
    expect(legacy.role).toBe('designer');
    expect(legacy.active).toBe(true);
  });
});

describe('wave25 central deactivated/pending block', () => {
  const seed = {
    'users/off-1': { role: 'gc', active: false, status: 'deactivated', permissions: ['all'] },
    'users/pend-1': { role: 'pending_gc', permissions: [] },
    'users/pend-2': { role: 'pending_team', status: 'pending_approval', permissions: [] },
    'users/user-1': { role: 'client', permissions: ['read'] },
  };
  async function run(uid: string, method: string, path: string) {
    setToken({ uid, email: `${uid}@test.local`, email_verified: true, auth_time: 1796582401 });
    const handler = createAuthMiddleware(makeDb(seed) as any);
    const { req, res, next } = makeReqRes('Bearer x', method, path);
    await handler(req, res, next);
    return { req, res, next };
  }

  test('deactivated is 403 on ordinary endpoints (mount-stripped and full paths)', async () => {
    for (const [method, path] of [
      ['GET', '/projects'],
      ['GET', '/api/projects'],
      ['POST', '/api/contacts/claim'],
      ['POST', '/designer/request-access'],
      ['GET', '/admin/users'],
      ['POST', '/feedback'],
      // post-signup-link is pending-only; deactivated stays blocked
      // (the handler 403s deactivated too — same outcome, earlier).
      ['POST', '/sub/post-signup-link'],
    ] as const) {
      const { res, next } = await run('off-1', method, path);
      expect(next).not.toHaveBeenCalled();
      expect(res._get().statusCode).toBe(403);
      expect(res._get().payload.code).toBe('account_deactivated');
    }
  });

  test('pending_gc and pending_team are 403 on ordinary endpoints', async () => {
    for (const uid of ['pend-1', 'pend-2']) {
      for (const [method, path] of [
        ['GET', '/projects'],
        ['GET', '/dashboard'],
        ['POST', '/api/contacts/claim'],
        ['PATCH', '/admin/users/x/role'],
      ] as const) {
        const { res, next } = await run(uid, method, path);
        expect(next).not.toHaveBeenCalled();
        expect(res._get().statusCode).toBe(403);
        expect(res._get().payload.code).toBe('account_pending_approval');
      }
    }
  });

  test('identity/onboarding allowlist stays reachable for both', async () => {
    for (const uid of ['off-1', 'pend-1', 'pend-2']) {
      for (const [method, path] of [
        ['GET', '/auth/me'],
        ['GET', '/api/auth/me'],
        ['GET', '/auth/profile'],
        ['POST', '/auth/profile'],
        ['POST', '/auth/firebase-exchange'],
        ['POST', '/auth/logout'],
        ['POST', '/api/auth/logout-all'],
      ] as const) {
        const { res, next } = await run(uid, method, path);
        expect(next).toHaveBeenCalledTimes(1);
        expect(res._get().statusCode).toBe(200);
      }
    }
  });

  test('pending keeps post-signup-link (signup linking); method matters', async () => {
    for (const uid of ['pend-1', 'pend-2']) {
      const ok = await run(uid, 'POST', '/sub/post-signup-link');
      expect(ok.next).toHaveBeenCalledTimes(1);
      const okFull = await run(uid, 'POST', '/api/sub/post-signup-link');
      expect(okFull.next).toHaveBeenCalledTimes(1);
    }
    // Wrong method on an allowlisted path is not allowlisted.
    const wrong = await run('pend-1', 'GET', '/sub/post-signup-link');
    expect(wrong.next).not.toHaveBeenCalled();
    expect(wrong.res._get().statusCode).toBe(403);
    const wrong2 = await run('off-1', 'DELETE', '/auth/me');
    expect(wrong2.next).not.toHaveBeenCalled();
  });

  test('active roles and no-profile fallback are untouched', async () => {
    const client = await run('user-1', 'GET', '/projects');
    expect(client.next).toHaveBeenCalledTimes(1);
    const ghost = await run('ghost-1', 'GET', '/projects');
    expect(ghost.next).toHaveBeenCalledTimes(1);
    expect(ghost.req.userProfile.role).toBe('client');
  });

  test('blockedRoleReason / normalizeApiPath / isPendingRole units', () => {
    expect(isPendingRole('pending_gc')).toBe(true);
    expect(isPendingRole('pending_team')).toBe(true);
    expect(isPendingRole('pending_review')).toBe(false);
    expect(isPendingRole('gc')).toBe(false);
    expect(normalizeApiPath('/api/auth/me')).toBe('/auth/me');
    expect(normalizeApiPath('/auth/me')).toBe('/auth/me');
    expect(normalizeApiPath('/api/auth/me/')).toBe('/auth/me');
    expect(normalizeApiPath(undefined)).toBe('');
    expect(blockedRoleReason('gc', 'GET', '/projects')).toBeNull();
    expect(blockedRoleReason('unknown-legacy', 'GET', '/projects')).toBeNull();
    expect(blockedRoleReason('deactivated', 'GET', '/projects')).toBe('deactivated');
    expect(blockedRoleReason('deactivated', undefined, undefined)).toBe('deactivated');
    expect(blockedRoleReason('pending_gc', 'POST', '/sub/post-signup-link')).toBeNull();
    expect(blockedRoleReason('deactivated', 'POST', '/sub/post-signup-link')).toBe('deactivated');
  });
});
