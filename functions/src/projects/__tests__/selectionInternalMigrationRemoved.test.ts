/**
 * The one-shot selection-internal sweep completed clean in prod
 * (marker _admin/selectionInternalMigration: scanned=1, moved=0,
 * errors=0, Dec 17 2026) and was removed so it does not run every
 * 5 minutes forever. The guard trigger stays as the permanent
 * backstop. This pins both halves so neither regresses silently.
 */
import { describe, test, expect } from '@jest/globals';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SRC = resolve(__dirname, '../..');
const indexSrc = readFileSync(resolve(SRC, 'index.ts'), 'utf8');

describe('selection internal one-shot migration removal', () => {
  test('migration module and export are gone', () => {
    expect(existsSync(resolve(SRC, 'projects/selectionInternalMigration.ts'))).toBe(false);
    expect(indexSrc).not.toContain("from './projects/selectionInternalMigration'");
    expect(indexSrc).not.toMatch(/export \{ oneShotSelectionInternalMigration \}/);
  });

  test('guard trigger remains exported (permanent backstop)', () => {
    expect(existsSync(resolve(SRC, 'projects/selectionInternalGuard.ts'))).toBe(true);
    expect(indexSrc).toContain("export { selectionInternalGuard } from './projects/selectionInternalGuard'");
  });

  test('removal is documented with the completed marker result', () => {
    expect(indexSrc).toContain('scanned=1, moved=0');
    expect(indexSrc).toContain('do not delete it');
  });
});
