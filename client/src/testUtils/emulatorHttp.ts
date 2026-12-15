/**
 * Shared emulator-test helpers (SKY-003 fixes round).
 *
 * Two facts shape this file:
 *
 * 1. `fetch()` is UNDEFINED under jsdom (proven Dec 8, 2026: a Jest 30 +
 *    jest-environment-jsdom probe reports `typeof fetch === 'undefined'`).
 *    Emulator REST seeding therefore uses `node:http` directly, which works
 *    in the jsdom sandbox (proven the same way). Do not "simplify" this back
 *    to fetch.
 * 2. Emulator tests must never touch a real project. `assertEmulatorSafe`
 *    fails fast unless the project id starts with `demo-` and any emulator
 *    host env var points at localhost. The npm scripts also pass
 *    `--project demo-skyelineos-test` to `firebase emulators:exec` so the
 *    emulator never inherits the repo default project (`skyelineos`).
 */
import http from 'node:http';

/** Fail fast: refuse to run an emulator test against anything but a demo project on localhost. */
export function assertEmulatorSafe(projectId: string): void {
  if (!projectId.startsWith('demo-')) {
    throw new Error(
      `Refusing to run an emulator test against non-demo project "${projectId}". ` +
        'Emulator tests must use a demo-* project.',
    );
  }
  for (const name of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST']) {
    const value = process.env[name];
    if (value && !isLocalEmulatorHost(value)) {
      throw new Error(
        `Refusing to run an emulator test with ${name}=${value}: emulator tests must stay on localhost.`,
      );
    }
  }
}

/**
 * Exact hostname match for an emulator host value ("host:port"). A prefix
 * check would accept "localhost.evil.example:8080" — the host must be
 * exactly 127.0.0.1 or localhost (SKY-003 round 2, ChatGPT review).
 */
export function isLocalEmulatorHost(value: string): boolean {
  const host = value.split(':')[0].trim().toLowerCase();
  return host === '127.0.0.1' || host === 'localhost';
}

export async function httpJson(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown },
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = init.body === undefined ? undefined : JSON.stringify(init.body);
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname + u.search,
        method: init.method ?? 'GET',
        headers: {
          ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(init.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: unknown) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** Create a user in the Auth emulator; returns the uid (localId). */
export async function emulatorSignUp(authRest: string, email: string, password: string): Promise<string> {
  let out: { status: number; text: string };
  try {
    out = await httpJson(`${authRest}/accounts:signUp?key=fake-api-key`, {
      method: 'POST',
      body: { email, password, returnSecureToken: true },
    });
  } catch (e) {
    throw new Error(
      'Emulators not reachable at 127.0.0.1:8080/9099 — run this test via its npm script ' +
        '(firebase emulators:exec --project demo-skyelineos-test --only firestore,auth). ' +
        `Original error: ${(e as Error).message}`,
    );
  }
  if (out.status < 200 || out.status >= 300) {
    throw new Error(`Auth emulator signUp failed: ${out.status} ${out.text}`);
  }
  return (JSON.parse(out.text) as { localId: string }).localId;
}

/**
 * Mark an Auth-emulator user as email-verified and return a FRESH idToken
 * whose `email_verified` claim is true (SKY-003 round 5: the rules now
 * require a verified email for any email-based contact linkage, so tests
 * that prove the legitimate path must verify first).
 *
 * HOW (CI run 49081153205 fix): emailVerified is a PRIVILEGED field. The
 * Auth emulator (like production Identity Toolkit) only honors it on
 * accounts:update when the request is ADMIN-authenticated — the emulator
 * treats `Authorization: Bearer owner` as admin credentials, which is
 * exactly how firebase-admin's updateUser({ emailVerified: true }) reaches
 * the emulator. The previous version sent it with a user-scoped idToken
 * (ignored — the update returned 200 but the flag stayed false), after a
 * sendOobCode(VERIFY_EMAIL) that never returns an oobCode unless the
 * caller is admin and asks for returnOobLink, so the oob branch never
 * ran either. The `?key=fake-api-key` query is kept so the request
 * resolves to the same emulator project as signUp/signInWithPassword.
 *
 * Flow: sign in (resolve the uid) → admin accounts:update { localId,
 * emailVerified: true } → sign in AGAIN (a token minted before the update
 * carries email_verified=false; the rules read the claim from the token)
 * → fail-loud self-checks: the lookup must name the SAME uid and show
 * emailVerified true, and the fresh token's own email_verified claim must
 * be true. A silent no-op would make the dependent tests prove nothing.
 */
export async function emulatorVerifyEmail(
  authRest: string,
  email: string,
  password: string,
): Promise<string> {
  const signInOnce = async (label: string) => {
    const res = await httpJson(`${authRest}/accounts:signInWithPassword?key=fake-api-key`, {
      method: 'POST',
      body: { email, password, returnSecureToken: true },
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`verify: ${label} sign-in failed: ${res.status} ${res.text}`);
    }
    return JSON.parse(res.text) as { idToken: string; localId: string };
  };

  const first = await signInOnce('initial');
  const uid = first.localId;
  if (!uid) {
    throw new Error(`verify: sign-in for ${email} returned no localId`);
  }

  // Admin-authenticated update — the only path on which the emulator
  // honors emailVerified.
  const upd = await httpJson(`${authRest}/accounts:update?key=fake-api-key`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner' },
    body: { localId: uid, emailVerified: true },
  });
  if (upd.status < 200 || upd.status >= 300) {
    throw new Error(`verify: admin accounts:update failed: ${upd.status} ${upd.text}`);
  }

  // Fresh token, minted AFTER the flag flipped.
  const fresh = await signInOnce('post-verify');
  const freshToken = fresh.idToken;
  if (fresh.localId !== uid) {
    throw new Error(`verify: post-verify sign-in resolved a different user (${fresh.localId} != ${uid})`);
  }

  // Self-check 1: the account record, looked up with the fresh token,
  // must be the SAME user and show emailVerified true.
  const lookup = await httpJson(`${authRest}/accounts:lookup?key=fake-api-key`, {
    method: 'POST',
    body: { idToken: freshToken },
  });
  if (lookup.status < 200 || lookup.status >= 300) {
    throw new Error(`verify: accounts:lookup failed: ${lookup.status} ${lookup.text}`);
  }
  const user = (JSON.parse(lookup.text) as { users?: { localId?: string; emailVerified?: boolean }[] }).users?.[0];
  if (user?.localId !== uid) {
    throw new Error(`verify: lookup returned a different user (${user?.localId} != ${uid})`);
  }
  if (user.emailVerified !== true) {
    throw new Error('verify: emulator did not set emailVerified=true (lookup shows false)');
  }

  // Self-check 2: the rules read request.auth.token.email_verified, so
  // the token itself must carry the claim (emulator JWTs are unsigned;
  // the payload is plain base64url JSON).
  const payloadPart = freshToken.split('.')[1] ?? '';
  let claim: unknown;
  try {
    const b64 = payloadPart.replace(/-/g, '+').replace(/_/g, '/');
    claim = (JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as { email_verified?: unknown }).email_verified;
  } catch (e) {
    throw new Error(`verify: could not decode the fresh idToken payload: ${(e as Error).message}`);
  }
  if (claim !== true) {
    throw new Error(`verify: fresh idToken carries email_verified=${String(claim)}, expected true`);
  }
  return freshToken;
}

/**
 * Create a document through the Firestore emulator REST API with
 * `Authorization: Bearer owner` (the documented emulator bypass for test
 * seeding), so seeding does not depend on the rules being writable by the
 * test user. `fields` is a Firestore REST field map (e.g.
 * `{ status: { stringValue: 'awaiting_signoff' } }`).
 */
export async function emulatorCreateDoc(
  firestoreRest: string,
  collectionPath: string,
  docId: string,
  fields: Record<string, unknown>,
): Promise<void> {
  const out = await httpJson(`${firestoreRest}/${collectionPath}?documentId=${docId}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner' },
    body: { fields },
  });
  if (out.status < 200 || out.status >= 300) {
    throw new Error(`seed ${collectionPath}/${docId} failed: ${out.status} ${out.text}`);
  }
}
