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
