/**
 * set-maintenance-flag test driver (SKY-003 round 13, Fix 4).
 *
 * Proves scripts/set-maintenance-flag.mjs against an in-memory fake
 * Firestore — no emulator, no network, no live Firebase.
 * Run: `node --test scripts/set-maintenance-flag.test.mjs`
 *
 * What is proven here:
 *  1. Arg parsing/validation: --project required; exactly one of
 *     --on/--off/--status; production --on/--off refused without
 *     --allow-production; --status needs no --allow-production.
 *  2. setMaintenanceFlag writes exactly one doc (system/maintenance)
 *     with the flag, actor, and reason; --off clears the flag.
 *  3. getMaintenanceStatus reads the flag back; missing doc → null
 *     (which the CLI reports as NOT suspended).
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseArgs,
  validateArgs,
  setMaintenanceFlag,
  getMaintenanceStatus,
} from './set-maintenance-flag.mjs';

function makeFakeDb(seed = {}) {
  const store = new Map(Object.entries(seed));
  const docRef = (path) => ({
    path,
    get: async () => {
      const data = store.get(path);
      return { exists: data !== undefined, data: () => data };
    },
    set: async (data, opts) => {
      if (opts?.merge) {
        store.set(path, { ...(store.get(path) || {}), ...data });
      } else {
        store.set(path, data);
      }
    },
  });
  return {
    store,
    collection: (name) => ({
      doc: (id) => docRef(`${name}/${id}`),
    }),
  };
}

describe('set-maintenance-flag: arg parsing', () => {
  test('--project is required', () => {
    assert.throws(() => validateArgs(parseArgs(['--on'])), /--project is required/);
  });

  test('exactly one of --on/--off/--status is required', () => {
    assert.throws(() => validateArgs(parseArgs(['--project', 'skyelineos-staging'])), /Exactly one/);
    assert.throws(
      () => validateArgs(parseArgs(['--project', 'skyelineos-staging', '--on', '--off'])),
      /Exactly one/,
    );
  });

  test('production --on/--off refused without --allow-production', () => {
    assert.throws(
      () => validateArgs(parseArgs(['--project', 'skyelineos', '--on'])),
      /without --allow-production/,
    );
    assert.throws(
      () => validateArgs(parseArgs(['--project', 'skyelineos', '--off'])),
      /without --allow-production/,
    );
  });

  test('production --status needs no --allow-production (read-only)', () => {
    validateArgs(parseArgs(['--project', 'skyelineos', '--status']));
  });

  test('staging --on passes with no --allow-production', () => {
    validateArgs(parseArgs(['--project', 'skyelineos-staging', '--on']));
  });
});

describe('set-maintenance-flag: flag read/write', () => {
  test('--on writes the flag with actor + reason; status reads it back', async () => {
    const db = makeFakeDb();
    const written = await setMaintenanceFlag(db, true, 'tyler', 'round-13 migration');
    assert.equal(written.bidsWriteSuspended, true);
    assert.equal(written.setBy, 'tyler');
    assert.equal(written.reason, 'round-13 migration');
    // Exactly one doc written.
    assert.equal(db.store.size, 1);
    assert.ok(db.store.has('system/maintenance'));
    const status = await getMaintenanceStatus(db);
    assert.equal(status.suspended, true);
    assert.equal(status.setBy, 'tyler');
    assert.equal(status.reason, 'round-13 migration');
  });

  test('--off clears the flag and keeps the doc (merge, not delete)', async () => {
    const db = makeFakeDb({ 'system/maintenance': { bidsWriteSuspended: true, setBy: 'tyler', reason: 'round-13 migration' } });
    await setMaintenanceFlag(db, false, 'tyler', 'migration complete');
    const status = await getMaintenanceStatus(db);
    assert.equal(status.suspended, false);
    assert.equal(status.reason, 'migration complete');
    assert.equal(db.store.size, 1);
  });

  test('missing doc reads as null (CLI reports NOT suspended)', async () => {
    const db = makeFakeDb();
    assert.equal(await getMaintenanceStatus(db), null);
  });
});
