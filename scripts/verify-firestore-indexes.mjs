#!/usr/bin/env node
/**
 * verify-firestore-indexes.mjs — P0 round 2 / P1 index readiness check.
 *
 * The isolation rounds rely on composite indexes in firestore.indexes.json
 * (project-scoped list queries: projectId + orderBy, array-contains on
 * assignedUserIds / invitedSubIds, collection-group bidRequests, ...). A
 * rules deploy that lands before its index is BUILT makes those queries
 * fail with FAILED_PRECONDITION — which in the UI looks exactly like a
 * permissions break. This script proves every REQUIRED composite index
 * exists in the target project AND is in state READY.
 *
 * Usage:
 *   node scripts/verify-firestore-indexes.mjs --project <id>
 *   node scripts/verify-firestore-indexes.mjs --project <id> --from-file live.json
 *   node scripts/verify-firestore-indexes.mjs --help
 *
 *   --project <id>     Firebase project id (REQUIRED; never defaults).
 *   --from-file <p>    Offline mode: compare against a saved REST response
 *                      (GET .../collectionGroups/-/indexes JSON) instead of
 *                      calling the API. Useful in CI without credentials.
 *   --indexes <p>      Required-index file (default: firestore.indexes.json).
 *
 * Auth (live mode): Application Default Credentials
 *   (`gcloud auth application-default login`, or
 *   GOOGLE_APPLICATION_CREDENTIALS -> a service account with
 *   datastore.indexes.list). Read-only: lists indexes, writes nothing.
 *
 * Exit codes: 0 = every required index present and READY;
 *             1 = missing or not-yet-READY indexes (listed);
 *             2 = usage / auth / API error.
 *
 * The comparison logic (normalizeIndex / diffIndexes) is exported and
 * unit-tested in scripts/verify-firestore-indexes.test.mjs
 * (`node --test scripts/verify-firestore-indexes.test.mjs`).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const USAGE = `Usage: node scripts/verify-firestore-indexes.mjs --project <id> [--from-file <live.json>] [--indexes <firestore.indexes.json>]`;

export function parseArgs(argv) {
  const out = { project: '', fromFile: '', indexes: 'firestore.indexes.json', help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--project') out.project = argv[++i] || '';
    else if (a === '--from-file') out.fromFile = argv[++i] || '';
    else if (a === '--indexes') out.indexes = argv[++i] || '';
    else throw new Error(`Unknown argument: ${a}`);
  }
  return out;
}

/** Canonical key for one composite index: scope|group|field:mode,...
 *  Accepts both the firestore.indexes.json shape and the REST shape
 *  (REST `name` = projects/../collectionGroups/{group}/indexes/{id};
 *  REST appends an implicit trailing `__name__` field, which is dropped
 *  so the two shapes compare equal). */
export function normalizeIndex(ix) {
  let group = ix.collectionGroup;
  if (!group && typeof ix.name === 'string') {
    const m = ix.name.match(/collectionGroups\/([^/]+)\/indexes\//);
    if (m) group = m[1];
  }
  const scope = ix.queryScope || 'COLLECTION';
  let fields = (ix.fields || []).map((f) => ({
    path: f.fieldPath,
    mode: f.order || (f.arrayConfig ? `ARRAY_${f.arrayConfig}` : f.vectorConfig ? 'VECTOR' : 'UNKNOWN'),
  }));
  if (fields.length > 1 && fields[fields.length - 1].path === '__name__') fields = fields.slice(0, -1);
  return `${scope}|${group}|${fields.map((f) => `${f.path}:${f.mode}`).join(',')}`;
}

/** required: firestore.indexes.json `indexes` array.
 *  live: REST `indexes` array (each with `state`).
 *  Returns { ready, missing, notReady } — arrays of keys (+ state). */
export function diffIndexes(required, live) {
  const liveByKey = new Map();
  for (const ix of live || []) {
    const key = normalizeIndex(ix);
    // Prefer a READY copy if duplicates exist.
    if (!liveByKey.has(key) || ix.state === 'READY') liveByKey.set(key, ix);
  }
  const ready = [];
  const missing = [];
  const notReady = [];
  const seen = new Set();
  for (const ix of required || []) {
    const key = normalizeIndex(ix);
    if (seen.has(key)) continue;
    seen.add(key);
    const hit = liveByKey.get(key);
    if (!hit) missing.push(key);
    else if (hit.state !== 'READY') notReady.push({ key, state: hit.state || 'UNKNOWN' });
    else ready.push(key);
  }
  return { ready, missing, notReady };
}

async function fetchLiveIndexes(project) {
  const { GoogleAuth } = await import('google-auth-library');
  const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/datastore'] });
  const client = await auth.getClient();
  const all = [];
  let pageToken = '';
  do {
    const url = new URL(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(project)}/databases/(default)/collectionGroups/-/indexes`);
    url.searchParams.set('pageSize', '200');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const res = await client.request({ url: url.toString() });
    all.push(...(res.data.indexes || []));
    pageToken = res.data.nextPageToken || '';
  } while (pageToken);
  return all;
}

export async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error(e.message);
    console.error(USAGE);
    return 2;
  }
  if (args.help) { console.log(USAGE); return 0; }
  if (!args.project && !args.fromFile) {
    console.error('--project is required (or --from-file for offline mode).');
    console.error(USAGE);
    return 2;
  }
  const required = JSON.parse(readFileSync(args.indexes, 'utf8')).indexes || [];
  let live;
  try {
    live = args.fromFile
      ? (JSON.parse(readFileSync(args.fromFile, 'utf8')).indexes || [])
      : await fetchLiveIndexes(args.project);
  } catch (e) {
    console.error('Could not list live indexes:', e?.message || e);
    console.error('Live mode needs ADC: `gcloud auth application-default login` or GOOGLE_APPLICATION_CREDENTIALS.');
    return 2;
  }
  const { ready, missing, notReady } = diffIndexes(required, live);
  console.log(`Required composite indexes: ${ready.length + missing.length + notReady.length}  READY: ${ready.length}  building/other: ${notReady.length}  missing: ${missing.length}`);
  for (const n of notReady) console.log(`NOT READY (${n.state}): ${n.key}`);
  for (const m of missing) console.log(`MISSING: ${m}`);
  if (missing.length || notReady.length) {
    console.log('Index readiness: FAIL — deploy indexes (`firebase deploy --only firestore:indexes --project <id>` — note `npm run deploy:rules` deploys RULES only) and wait for READY before deploying dependent rules/code.');
    return 1;
  }
  console.log('Index readiness: OK — every required composite index is READY.');
  return 0;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((e) => {
    console.error('verify-firestore-indexes failed:', e?.message || e);
    process.exit(2);
  });
}
