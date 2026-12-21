#!/usr/bin/env node
// Test-password rotation — dry-run default, execution gated.
// Tyler approved item 6 (safety cleanup) Dec 20, 2026.
//
// Allowlist = the REAL test accounts verified in prod Auth Dec 20
// (the old list — testgc@, tyler+alex/nicole/sam/pat@ — matched
// nothing). Two groups:
//   ACTIVE (role-matrix + E2E): rotate, keep enabled.
//   STALE (May/Jun 2026 leftovers, incl. two admin accounts):
//     rotate AND disable — reversible, nobody uses them.
// Passwords: 32-char random, generated in memory, NEVER printed,
// logged, or passed via argv. Storage:
//   e2e-admin  -> GitHub Actions secret E2E_ADMIN_PASSWORD (stdin)
//   others     -> ~/.config/skyelineos/test-accounts.json (0600,
//                 outside git, same protection as the SA key)
// Order: stale first, active non-E2E next, e2e-admin LAST with the
// secret updated immediately after, so CI never holds a dead
// password for more than seconds. Verify each via Identity Toolkit
// signInWithPassword (public web API key) before moving on; any
// failure stops the run. Rollback = another fresh password, never
// the old one.
import { randomBytes } from 'node:crypto';
import { writeFileSync, readFileSync, existsSync, chmodSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

export const ACTIVE_TEST_EMAILS = [
  'tyler+super@skyelinehomes.com',
  'tyler+testclient@skyelinehomes.com',
  'tyler+potentialclient@skyelinehomes.com',
  'tyler+testdesigner@skyelinehomes.com',
  'tyler+testsub@skyelinehomes.com',
];
export const STALE_TEST_EMAILS = [
  'jarvis-test@skyelinehomes.com',
  'testpm@gmail.com',
  'test@gmail.com',
  'tester@gmail.com',
  'testadmin@skyelineos.com',
];
export const E2E_EMAIL = 'e2e-admin@skyelineos.com';
export const ALL_TEST_EMAILS = [...STALE_TEST_EMAILS, ...ACTIVE_TEST_EMAILS, E2E_EMAIL];

export function validateRotation({ project, emails, execute, allowProd, confirm }) {
  if (!project) return 'required --project';
  const bad = emails.filter((e) => !ALL_TEST_EMAILS.includes(e));
  if (bad.length) return `refused non-test accounts: ${bad.join(',')}`;
  if (execute && project === 'skyelineos' && !allowProd) return 'prod requires --allow-production';
  if (execute && !confirm) return 'execute requires --confirm-rotate';
  return null;
}

function newPassword() {
  // 32 chars from a 64-char alphabet, rejection-free (256 % 64 == 0).
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  return [...randomBytes(32)].map((b) => alphabet[b % 64]).join('');
}

async function verifySignIn(email, password) {
  const apiKey = process.env.VITE_FIREBASE_API_KEY || 'AIzaSyA4Yad3iMPyNGMiijucmJm5j4sa5O0I0E0';
  const r = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: false }),
    },
  );
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`sign-in verify failed for ${email}: ${j?.error?.message || r.status}`);
}

async function main() {
  const args = process.argv.slice(2);
  const get = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : ''; };
  const project = get('--project');
  const execute = args.includes('--execute');
  const emails = (get('--emails') || ALL_TEST_EMAILS.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
  const err = validateRotation({
    project, emails, execute,
    allowProd: args.includes('--allow-production'),
    confirm: args.includes('--confirm-rotate'),
  });
  if (err) { console.error(err); process.exit(2); }

  // Execution order: stale, active, e2e-admin last — regardless of
  // the order --emails listed them in.
  const ordered = ALL_TEST_EMAILS.filter((e) => emails.includes(e));
  if (!execute) {
    console.log(JSON.stringify({
      mode: 'dry-run', project,
      rotateAndDisable: ordered.filter((e) => STALE_TEST_EMAILS.includes(e)),
      rotateKeepEnabled: ordered.filter((e) => ACTIVE_TEST_EMAILS.includes(e)),
      rotateLastUpdateGithubSecret: ordered.filter((e) => e === E2E_EMAIL),
      storage: 'e2e-admin -> GitHub secret E2E_ADMIN_PASSWORD; others -> ~/.config/skyelineos/test-accounts.json (0600)',
    }, null, 2));
    return;
  }

  const admin = (await import('firebase-admin')).default;
  if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = join(homedir(), '.config/skyelineos/muse-service-account.json');
  }
  admin.initializeApp({ projectId: project });

  const storePath = join(homedir(), '.config/skyelineos/test-accounts.json');
  const store = existsSync(storePath) ? JSON.parse(readFileSync(storePath, 'utf8')) : {};
  const saveStore = () => {
    mkdirSync(dirname(storePath), { recursive: true });
    writeFileSync(storePath, JSON.stringify(store, null, 2), { mode: 0o600 });
    chmodSync(storePath, 0o600);
  };

  for (const email of ordered) {
    const user = await admin.auth().getUserByEmail(email);
    const password = newPassword();
    const disable = STALE_TEST_EMAILS.includes(email);
    await admin.auth().updateUser(user.uid, { password, ...(disable ? { disabled: true } : {}) });
    await admin.auth().revokeRefreshTokens(user.uid);
    if (email === E2E_EMAIL) {
      // Secret immediately after Auth, before verify, so the
      // Auth<->secret gap is seconds even if verify hiccups.
      execFileSync('gh', ['secret', 'set', 'E2E_ADMIN_PASSWORD', '--repo', 'Skyelineos/Skyelineos'], {
        input: password, stdio: ['pipe', 'inherit', 'inherit'],
      });
      store[email] = { storage: 'github-secret:E2E_ADMIN_PASSWORD', rotatedAt: new Date().toISOString() };
    } else {
      store[email] = { password, disabled: disable, rotatedAt: new Date().toISOString() };
    }
    saveStore();
    if (!disable) await verifySignIn(email, password);
    console.log(`rotated ${email}${disable ? ' (disabled)' : ''} verified=${!disable}`);
  }
  console.log(JSON.stringify({ mode: 'executed', project, accounts: ordered, store: storePath }, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
