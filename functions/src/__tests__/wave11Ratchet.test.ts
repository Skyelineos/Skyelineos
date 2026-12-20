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
    expect(creates).toBeGreaterThanOrEqual(85);
    expect(updates).toBeGreaterThanOrEqual(82);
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

describe('wave13 subcollection ratchet', () => {
  test('parent join + wildcard expenses read-only', () => {
    expect(rules).toContain('function orgIdParentOk');
    expect((rules.match(/projectOrgParentOk\(projectId\)/g) || []).length).toBeGreaterThanOrEqual(20);
    const wild = rules.slice(rules.indexOf('match /{path=**}/expenses/{expenseId}'));
    expect(wild.slice(0, 400)).not.toContain('allow create');
    expect(wild.slice(0, 400)).not.toContain('allow update');
  });
  test('no unguarded combined create/update in project subcollections', () => {
    for (const pat of ['allow create, update: if isProjectScopedStaff(projectId);',
      'allow read, create, update: if isProjectScopedStaff(projectId)',
      'allow write: if isProjectScopedStaff(projectId);']) {
      expect(rules).not.toContain(pat);
    }
  });
});
