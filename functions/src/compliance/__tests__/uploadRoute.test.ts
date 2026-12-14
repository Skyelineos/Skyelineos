/**
 * P0 round 2 / P1 — compliance upload must verify the real Storage object.
 * Pure helpers only (no emulator / network).
 */
import { describe, test, expect } from '@jest/globals';
import {
  checkComplianceObject,
  fileUrlMatchesPath,
  isValidCompliancePath,
} from '../uploadRoute';

const PATH = 'projects/projA/compliance/contactA/coi-1765700000000.pdf';

describe('isValidCompliancePath', () => {
  test('accepts the exact shape uploadComplianceDoc builds', () => {
    expect(isValidCompliancePath(PATH, 'projA', 'contactA', 'coi')).toBe(true);
  });
  test('rejects other project / contact / type / traversal / extra segments', () => {
    expect(isValidCompliancePath(PATH, 'projB', 'contactA', 'coi')).toBe(false);
    expect(isValidCompliancePath(PATH, 'projA', 'contactB', 'coi')).toBe(false);
    expect(isValidCompliancePath(PATH, 'projA', 'contactA', 'w9')).toBe(false);
    expect(isValidCompliancePath('projects/projA/compliance/contactA/../../projB/x/coi-1.pdf', 'projA', 'contactA', 'coi')).toBe(false);
    expect(isValidCompliancePath('projects/projA/compliance/contactA/sub/coi-1.pdf', 'projA', 'contactA', 'coi')).toBe(false);
    expect(isValidCompliancePath('projects/projA/compliance/contactA/coi-1.pdf', 'projA/x', 'contactA', 'coi')).toBe(false);
  });
});

describe('checkComplianceObject', () => {
  const good = { size: '1234', contentType: 'application/pdf', metadata: { uploaderUid: 'uid-sub' } };
  test('ok when object exists, matches size, allowed type, caller uploaded it', () => {
    expect(checkComplianceObject(good, 'uid-sub', 1234)).toBeNull();
  });
  test('missing object is rejected', () => {
    expect(checkComplianceObject(null, 'uid-sub', 1234)).toMatch(/not found/);
  });
  test('size mismatch / bad type / foreign uploader are rejected', () => {
    expect(checkComplianceObject(good, 'uid-sub', 999)).toMatch(/size/);
    expect(checkComplianceObject({ ...good, contentType: 'text/html' }, 'uid-sub', 1234)).toMatch(/type/);
    expect(checkComplianceObject(good, 'uid-other', 1234)).toMatch(/belong/);
    expect(checkComplianceObject({ ...good, metadata: null }, 'uid-sub', 1234)).toMatch(/belong/);
  });
});

describe('fileUrlMatchesPath', () => {
  test('download URL for the object matches; foreign URLs do not', () => {
    const url = `https://firebasestorage.googleapis.com/v0/b/skyelineos.firebasestorage.app/o/${encodeURIComponent(PATH)}?alt=media&token=t`;
    expect(fileUrlMatchesPath(url, PATH)).toBe(true);
    expect(fileUrlMatchesPath('https://evil.example/x.pdf', PATH)).toBe(false);
    expect(fileUrlMatchesPath('not a url', PATH)).toBe(false);
  });
});
