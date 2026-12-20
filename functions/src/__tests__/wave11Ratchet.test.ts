import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Wave 11 tenant ratchet: client direct-create collections must deny a
// forged orgId (orgIdCreateOk) and orgId moves (orgIdImmutable). Absent
// orgId stays legacy dual-read — no prod backfill/enforcement here.
const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');

describe('wave11 org ratchet + PM contacts rules', () => {
  test('ratchet guards cover the widened collection set', () => {
    const creates = (rules.match(/orgIdCreateOk\(request\.resource\.data\)/g) || []).length;
    const updates = (rules.match(/orgIdImmutable\(\)/g) || []).length;
    expect(creates).toBeGreaterThanOrEqual(30);
    expect(updates).toBeGreaterThanOrEqual(28);
  });
  test('contacts direct read/create/update is GC-only (PM uses API DTO)', () => {
    const block = rules.slice(rules.indexOf('match /contacts/{contactId}'));
    expect(block).toContain('allow read: if isGCOnly();');
    expect(block).toContain('allow create: if isGCOnly()');
    expect(block).toContain('allow update: if isGCOnly()');
  });
  test('deactivation predicate in rules + storage', () => {
    expect(rules).toContain("'deactivated'");
    const storage = readFileSync(resolve(process.cwd(), 'storage.rules'), 'utf8');
    expect(storage).toContain("'deactivated'");
  });
});
