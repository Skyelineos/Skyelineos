// Wave28: regression guard for the modular-FieldValue sweep.
//
// The functions emulator proxies firebase-admin and returns
// admin.firestore as a bound function, which drops the statics
// Object.assign'ed onto it — admin.firestore.FieldValue (and
// .Timestamp / .FieldPath / .GeoPoint) is undefined there, so any
// route using them 500s in the emulator while production works
// (Wave27 subdocs POST). All server code must import these from
// 'firebase-admin/firestore' instead. This scans every non-test
// source file so the pattern cannot creep back in one route at a
// time; the functions-emulator smoke in CI is the end-to-end proof.

import { describe, test, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const SRC = path.join(__dirname, '..');
const BANNED = /admin\.firestore\.(FieldValue|Timestamp|FieldPath|GeoPoint)\b/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('wave28 modular FieldValue sweep', () => {
  test('no server source uses admin.firestore statics (emulator drops them)', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const code = fs.readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => !l.trim().startsWith('//'))
        .join('\n');
      if (BANNED.test(code)) offenders.push(path.relative(SRC, file));
    }
    expect(offenders).toEqual([]);
  });

  test('sweep actually landed (modular imports are widespread)', () => {
    const withImport = sourceFiles(SRC).filter((f) =>
      fs.readFileSync(f, 'utf8').includes("from 'firebase-admin/firestore'"));
    // 76 files swept in wave28 plus pre-existing modular users.
    expect(withImport.length).toBeGreaterThanOrEqual(76);
  });
});
