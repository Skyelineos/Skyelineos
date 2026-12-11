#!/usr/bin/env node
/**
 * Validate Firebase config files (SKY-003 round 2, ChatGPT review).
 *
 * What this checks — and what it does NOT:
 *
 *  - firestore.indexes.json: valid JSON, `indexes` array present, every
 *    entry has a collectionGroup (string), a queryScope of COLLECTION or
 *    COLLECTION_GROUP, and a non-empty fields array where each field has a
 *    fieldPath and exactly one of order (ASCENDING/DESCENDING) or
 *    arrayConfig (CONTAINS). fieldOverrides, if present, must be an array
 *    of { collectionGroup, fieldPath, indexes: [...] }. Null / non-object
 *    entries anywhere in indexes[], fields[], or fieldOverrides[] are
 *    reported as validation failures, never crashes (SKY-003 round 4, P1).
 *    Plus a REQUIRED-INDEX check (SKY-003 round-10 follow-up, F1): the
 *    composite indexes live client queries need must be present with the
 *    right scope and fields — deleting one fails CI here instead of the
 *    query failing with failed-precondition in production. Presence
 *    only: it does NOT prove the index exists/enabled in production
 *    (the deploy creates it; the Firebase console confirms it).
 *  - firebase.json: valid JSON, and every file it references for rules and
 *    indexes (firestore.rules, storage.rules, firestore.indexes.json)
 *    exists on disk.
 *  - firestore.rules / storage.rules: exist, non-empty, and declare the
 *    expected service (cloud.firestore / firebase.storage).
 *  - The Dec 6 emergency cutoff (auth_time > 1796582400) in firestore.rules
 *    is reported as a WARNING when absent — it is temporary and will be
 *    removed deliberately inside the planned private-access/security merge,
 *    so its absence is not a failure here.
 *
 * What this does NOT prove (documented gap): the rules files are only
 * syntax-checked by COMPILATION, which happens when the emulators boot —
 * the listener-lifecycle workflow runs the tests with
 * `--only firestore,auth,storage`, so both firestore.rules and
 * storage.rules must compile or the workflow fails. There is no
 * firebase-tools command that dry-run validates an indexes file against a
 * live project without deploying; server-side index validity is proven by
 * the deploy itself (a bad index fails the deploy). Do not claim this
 * script validates indexes against production.
 *
 * Usage: node scripts/validate-firebase-config.mjs
 * Exit 0 on success, 1 on any validation failure.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const warnings = [];

function fail(msg) {
  failures.push(msg);
  console.error(`FAIL: ${msg}`);
}

function warn(msg) {
  warnings.push(msg);
  console.warn(`WARN: ${msg}`);
}

// SKY-003 round 3 (ChatGPT round-2 review, 2c109b1): readJson used to
// return null for BOTH a missing/invalid file AND a file that literally
// contains `null` — so a literal-null index config silently skipped its
// structural checks (the callers gate on `!== null`). Failures now return
// a dedicated sentinel, so a parsed null is still a VALUE that gets
// checked — and fails, as it should. Callers must compare against
// READ_JSON_FAILED, never against null.
const READ_JSON_FAILED = Symbol('readJson failed');

function readJson(rel) {
  const p = join(ROOT, rel);
  if (!existsSync(p)) {
    fail(`${rel} does not exist`);
    return READ_JSON_FAILED;
  }
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch (e) {
    fail(`${rel} is not valid JSON: ${e.message}`);
    return READ_JSON_FAILED;
  }
}

// --- firestore.indexes.json: structural validation ---
const indexes = readJson('firestore.indexes.json');
if (indexes !== READ_JSON_FAILED) {
  // A literal `null` file parses fine but is not a config: guard the
  // property access so it fails with a clean message instead of a
  // TypeError crash.
  if (!indexes || !Array.isArray(indexes.indexes)) {
    fail('firestore.indexes.json: top-level "indexes" must be an array');
  } else {
    indexes.indexes.forEach((entry, i) => {
      const where = `firestore.indexes.json: indexes[${i}]`;
      // SKY-003 round 4 (P1): a null / non-object entry (indexes: [null])
      // used to crash here with a TypeError on entry.collectionGroup.
      // Report it as a validation failure instead.
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail(`${where}: entry must be an object`);
        return;
      }
      if (typeof entry.collectionGroup !== 'string' || entry.collectionGroup === '') {
        fail(`${where}: collectionGroup must be a non-empty string`);
      }
      if (entry.queryScope !== 'COLLECTION' && entry.queryScope !== 'COLLECTION_GROUP') {
        fail(`${where}: queryScope must be COLLECTION or COLLECTION_GROUP`);
      }
      if (!Array.isArray(entry.fields) || entry.fields.length === 0) {
        fail(`${where}: fields must be a non-empty array`);
        return;
      }
      entry.fields.forEach((f, j) => {
        // SKY-003 round 4 (P1): same null-guard as the entry above —
        // fields: [null] used to crash on f.fieldPath.
        if (!f || typeof f !== 'object' || Array.isArray(f)) {
          fail(`${where}: fields[${j}] must be an object`);
          return;
        }
        if (typeof f.fieldPath !== 'string' || f.fieldPath === '') {
          fail(`${where}: fields[${j}].fieldPath must be a non-empty string`);
        }
        const hasOrder = typeof f.order === 'string';
        const hasArray = typeof f.arrayConfig === 'string';
        if (hasOrder === hasArray) {
          fail(`${where}: fields[${j}] must have exactly one of order or arrayConfig`);
        }
        if (hasOrder && f.order !== 'ASCENDING' && f.order !== 'DESCENDING') {
          fail(`${where}: fields[${j}].order must be ASCENDING or DESCENDING`);
        }
        if (hasArray && f.arrayConfig !== 'CONTAINS') {
          fail(`${where}: fields[${j}].arrayConfig must be CONTAINS`);
        }
      });
    });
  }
  if (indexes && indexes.fieldOverrides !== undefined) {
    if (!Array.isArray(indexes.fieldOverrides)) {
      fail('firestore.indexes.json: fieldOverrides must be an array');
    } else {
      indexes.fieldOverrides.forEach((o, i) => {
        // SKY-003 round 4 (P1): fieldOverrides: [null] used to crash on
        // o.collectionGroup. Same failure-not-crash guard.
        if (!o || typeof o !== 'object' || Array.isArray(o)) {
          fail(`firestore.indexes.json: fieldOverrides[${i}] must be an object`);
          return;
        }
        if (typeof o.collectionGroup !== 'string' || typeof o.fieldPath !== 'string'
          || !Array.isArray(o.indexes)) {
          fail(`firestore.indexes.json: fieldOverrides[${i}] must have collectionGroup, fieldPath, indexes[]`);
        }
      });
    }
  }

  // --- required query indexes (SKY-003 round-10 follow-up, F1) ---
  // A live client query that needs a composite index must have that
  // index present in firestore.indexes.json with the matching scope
  // and fields. Without it the query fails with failed-precondition
  // in production — and the tab's error handler would silently show
  // zero rows. The Firestore emulator does NOT enforce composite
  // indexes, so no test catches a missing entry; this presence check
  // is the pin. It does NOT prove the index exists/enabled in
  // production: the deploy creates it, and the Firebase console
  // confirms it after deploy.
  //
  // Each entry: { collectionGroup, queryScope, fields: [{fieldPath,
  // order? | arrayConfig?}...] in query order, where }.
  const REQUIRED_INDEXES = [
    {
      // SubBidRequestsTab.tsx per-project query (round 11, Fix 2 —
      // the EMAIL half of the two-query shape):
      //   collection(db, 'projects', pid, 'bidRequests'),
      //   where('invitedSubIds', 'array-contains', selfEmail),
      //   orderBy('createdAt', 'desc')
      // Array-contains needs the same CONTAINS index field as
      // array-contains-any. Scope must be COLLECTION: the existing
      // COLLECTION_GROUP entry with identical fields serves only
      // collection-group queries and does NOT serve this one.
      // The two-equality My Bids queries (subUserId == + ownerDisputed
      // ==) need NO composite index — Firestore merges single-field
      // indexes for equality-only queries — so they are not listed.
      collectionGroup: 'bidRequests',
      queryScope: 'COLLECTION',
      fields: [
        { fieldPath: 'invitedSubIds', arrayConfig: 'CONTAINS' },
        { fieldPath: 'createdAt', order: 'DESCENDING' },
      ],
      where: 'SubBidRequestsTab.tsx per-project bidRequests query (invitedSubIds array-contains + createdAt desc)',
    },
    {
      // SubBidRequestsTab.tsx per-project query (round 11, Fix 2 —
      // the UID half of the two-query shape):
      //   collection(db, 'projects', pid, 'bidRequests'),
      //   where('trustedInvitedSubIds', 'array-contains', selfUid),
      //   orderBy('createdAt', 'desc')
      // The read rule's UID arm trusts ONLY the server-maintained
      // trustedInvitedSubIds set, so the tab queries it — and that
      // shape needs its own COLLECTION-scope composite index. The
      // COLLECTION_GROUP entry does NOT serve it (scope must match).
      collectionGroup: 'bidRequests',
      queryScope: 'COLLECTION',
      fields: [
        { fieldPath: 'trustedInvitedSubIds', arrayConfig: 'CONTAINS' },
        { fieldPath: 'createdAt', order: 'DESCENDING' },
      ],
      where: 'SubBidRequestsTab.tsx per-project bidRequests query (trustedInvitedSubIds array-contains + createdAt desc)',
    },
  ];
  if (Array.isArray(indexes.indexes)) {
    const fieldMatches = (a, b) => {
      if (!a || !b || a.fieldPath !== b.fieldPath) return false;
      if (a.order !== undefined || b.order !== undefined) return a.order === b.order;
      return a.arrayConfig === b.arrayConfig;
    };
    for (const req of REQUIRED_INDEXES) {
      const found = indexes.indexes.some((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        if (entry.collectionGroup !== req.collectionGroup) return false;
        if (entry.queryScope !== req.queryScope) return false;
        if (!Array.isArray(entry.fields) || entry.fields.length !== req.fields.length) return false;
        return req.fields.every((f, i) => fieldMatches(entry.fields[i], f));
      });
      if (!found) {
        fail(
          `firestore.indexes.json: missing required index for ${req.where} — ` +
          `need ${req.collectionGroup} ${req.queryScope} ` +
          req.fields.map((f) => `${f.fieldPath}(${f.order ?? f.arrayConfig})`).join(' + '),
        );
      }
    }
  }
}

// --- firebase.json: parses + referenced files exist ---
const firebaseJson = readJson('firebase.json');
if (firebaseJson !== READ_JSON_FAILED) {
  // A literal `null` file parses fine but is not a config: guard the
  // property access so it fails with a clean message instead of a
  // TypeError crash — the same ambiguity class as the indexes.json fix,
  // one section down (SKY-003 round-3 follow-up: the indexes case was
  // fixed, the firebase.json case was not).
  if (!firebaseJson || typeof firebaseJson !== 'object' || Array.isArray(firebaseJson)) {
    fail('firebase.json: top-level value must be an object');
  } else {
    const refs = [
      firebaseJson.firestore?.rules,
      firebaseJson.firestore?.indexes,
      firebaseJson.storage?.rules,
    ].filter(Boolean);
    for (const rel of refs) {
      if (!existsSync(join(ROOT, rel))) {
        fail(`firebase.json references ${rel}, which does not exist`);
      }
    }
  }
}

// --- rules files: exist, non-empty, declare the expected service ---
for (const [rel, service] of [
  ['firestore.rules', 'service cloud.firestore'],
  ['storage.rules', 'service firebase.storage'],
]) {
  const p = join(ROOT, rel);
  if (!existsSync(p)) {
    fail(`${rel} does not exist`);
    continue;
  }
  const text = readFileSync(p, 'utf8');
  if (text.trim() === '') fail(`${rel} is empty`);
  if (!text.includes(service)) fail(`${rel} does not declare "${service}"`);
}

// --- emergency cutoff: warning only (see header) ---
const rulesText = existsSync(join(ROOT, 'firestore.rules'))
  ? readFileSync(join(ROOT, 'firestore.rules'), 'utf8')
  : '';
if (rulesText !== '' && !rulesText.includes('auth_time > 1796582400')) {
  warn('firestore.rules: Dec 6 emergency cutoff (auth_time > 1796582400) not found — expected only after the planned private-access/security merge removes it deliberately');
}

console.log(
  `validate-firebase-config: ${failures.length} failure(s), ${warnings.length} warning(s)` +
  (indexes?.indexes ? `, ${indexes.indexes.length} index(es) checked` : ''),
);
process.exit(failures.length === 0 ? 0 : 1);
