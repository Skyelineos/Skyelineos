/**
 * Toggle + inspect the production bid-write suspension flag
 * (SKY-003 round 13, Fix 4 — ChatGPT twelfth review, gate:
 * "finalize enforceable production write suspension").
 *
 * The flag lives at system/maintenance, field bidsWriteSuspended.
 * While true:
 *   - Firestore rules deny every client-SDK write to `bids` and to
 *     `projects/{projectId}/bidRequests` (maintenanceOn()).
 *   - Every Functions writer of bids/bidRequests 503s
 *     (functions/src/lib/maintenance.ts).
 *   - The migration driver refuses --apply unless the flag is on
 *     (assertWritesSuspended in scripts/migrate-bid-ownership.mjs).
 *
 * Usage:
 *   node scripts/set-maintenance-flag.mjs --project <id> --on [--reason "..."]
 *   node scripts/set-maintenance-flag.mjs --project <id> --off
 *   node scripts/set-maintenance-flag.mjs --project <id> --status
 *
 * --project is REQUIRED and never defaults. Production
 * (skyelineos) additionally requires --allow-production — flipping
 * the suspension on production is a consequential step; it needs
 * Tyler's yes (same bar as the migration's --allow-production).
 * --status needs no --allow-production (read-only).
 *
 * The set/get functions are exported for the test driver
 * (scripts/set-maintenance-flag.test.mjs), which proves the logic
 * against an in-memory fake Firestore. This script never touches
 * bids or bidRequests itself — it writes exactly one doc.
 */
import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

export const PRODUCTION_PROJECT_ID = 'skyelineos';
export const MAINTENANCE_DOC_PATH = 'system/maintenance';
export const BIDS_SUSPENDED_FIELD = 'bidsWriteSuspended';

const USAGE = `Usage: node scripts/set-maintenance-flag.mjs --project <id> (--on | --off | --status) [--allow-production] [--reason "..."]
  --project <id>        Firebase project id (REQUIRED; never defaults).
  --on                  Suspend bid writes (set bidsWriteSuspended = true).
  --off                 Resume bid writes (set bidsWriteSuspended = false).
  --status              Read-only: print the current flag + metadata.
  --allow-production    Required when --project is the production project
                        (${PRODUCTION_PROJECT_ID}) for --on/--off.
  --reason "..."        Optional note stored with the flag (why suspended).
  --help                Show this usage.`;

export function parseArgs(argv) {
  const args = { project: null, on: false, off: false, status: false, allowProduction: false, reason: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--project') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Error('--project requires a project id value');
      args.project = v;
    } else if (a === '--on') args.on = true;
    else if (a === '--off') args.off = true;
    else if (a === '--status') args.status = true;
    else if (a === '--allow-production') args.allowProduction = true;
    else if (a === '--reason') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Error('--reason requires a value');
      args.reason = v;
    } else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

export function validateArgs(args) {
  if (args.help) return;
  if (!args.project) {
    throw new Error('--project is required — refusing to run without an explicit project.\n' + USAGE);
  }
  const modes = [args.on, args.off, args.status].filter(Boolean).length;
  if (modes !== 1) {
    throw new Error('Exactly one of --on, --off, or --status is required.\n' + USAGE);
  }
  if (args.project === PRODUCTION_PROJECT_ID && !args.status && !args.allowProduction) {
    throw new Error(
      `Refusing to flip the suspension flag on the production project (${PRODUCTION_PROJECT_ID}) without --allow-production.\n` +
        'Suspending production bid writes needs Tyler\'s yes — re-run with --allow-production.',
    );
  }
}

/**
 * Set the suspension flag. `on` true suspends, false resumes.
 * Writes exactly one doc (system/maintenance, merge) with the flag,
 * who flipped it, when, and why. Returns the written fields.
 */
export async function setMaintenanceFlag(db, on, actor, reason) {
  const ref = db.collection('system').doc('maintenance');
  const fields = {
    [BIDS_SUSPENDED_FIELD]: on,
    setBy: actor || process.env.USER || process.env.USERNAME || 'unknown',
    setAt: FieldValue.serverTimestamp(),
    reason: reason || (on ? 'production migration window' : 'migration complete — writes resumed'),
  };
  await ref.set(fields, { merge: true });
  return fields;
}

/** Read the current flag + metadata. Returns null when the doc does not exist. */
export async function getMaintenanceStatus(db) {
  const snap = await db.collection('system').doc('maintenance').get();
  if (!snap.exists) return null;
  const data = snap.data() || {};
  return {
    suspended: data[BIDS_SUSPENDED_FIELD] === true,
    setBy: data.setBy ?? null,
    setAt: data.setAt ?? null,
    reason: data.reason ?? null,
  };
}

export async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  validateArgs(args);
  initializeApp({ credential: applicationDefault(), projectId: args.project });
  const db = getFirestore();

  if (args.status) {
    const status = await getMaintenanceStatus(db);
    if (!status) {
      console.log(`system/maintenance: no doc — bid writes are NOT suspended (missing doc means not suspended).`);
    } else {
      console.log(
        `system/maintenance: bidsWriteSuspended = ${status.suspended}` +
          (status.setBy ? ` (set by ${status.setBy}` : '') +
          (status.reason ? `, ${status.reason}` : '') +
          (status.setBy ? ')' : ''),
      );
    }
    return 0;
  }

  const actor = process.env.USER || process.env.USERNAME || 'unknown';
  await setMaintenanceFlag(db, args.on, actor, args.reason);
  console.log(
    `system/maintenance: bidsWriteSuspended = ${args.on} (${args.on ? 'bid writes SUSPENDED' : 'bid writes RESUMED'}).`,
  );
  if (args.on) {
    console.log('Verify suspension before the migration: re-run with --status, and confirm a test write is denied (rules) / 503s (API).');
  }
  return 0;
}

import { fileURLToPath } from 'node:url';

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error('set-maintenance-flag failed:', e?.message || e);
      if (e?.message && /credential|Could not load the default credentials|UNAUTHENTICATED/i.test(e.message)) {
        console.error('No Google credentials found — run `gcloud auth application-default login` or set GOOGLE_APPLICATION_CREDENTIALS first.');
      }
      process.exit(2);
    });
}
