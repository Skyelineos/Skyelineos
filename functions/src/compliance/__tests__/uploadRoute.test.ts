/**
 * P0 round 2 / P1 — compliance upload must verify the real Storage object.
 * Pure helpers only (no emulator / network).
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';

jest.mock('../../notifications/fireTrigger', () => ({
  fireTriggerForMany: jest.fn(async () => undefined),
}));
jest.mock('../../notifications/audienceResolvers', () => ({
  resolveAudience: jest.fn(async () => ['gc-1', 'pm-1', 'sub-uid']),
}));

import {
  checkComplianceObject,
  complianceDocKindLabel,
  fileUrlMatchesPath,
  isValidCompliancePath,
  notifyComplianceDocUploaded,
} from '../uploadRoute';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { fireTriggerForMany } = require('../../notifications/fireTrigger');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { resolveAudience } = require('../../notifications/audienceResolvers');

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

describe('notifyComplianceDocUploaded (wave28)', () => {
  beforeEach(() => {
    fireTriggerForMany.mockClear();
    resolveAudience.mockClear();
    resolveAudience.mockResolvedValue(['gc-1', 'pm-1', 'sub-uid']);
  });

  test('fires compliance_doc_uploaded to staff_on_project, uploader excluded', async () => {
    const db = {} as any;
    const recipients = await notifyComplianceDocUploaded(db, {
      projectId: 'projA', subContactId: 'contactA', subName: 'Acme Framing',
      type: 'coi', uploaderUid: 'sub-uid',
    });
    expect(recipients).toEqual(['gc-1', 'pm-1']);
    expect(resolveAudience).toHaveBeenCalledWith(db, 'staff_on_project', { projectId: 'projA' });
    expect(fireTriggerForMany).toHaveBeenCalledTimes(1);
    const [base, uids] = fireTriggerForMany.mock.calls[0];
    expect(uids).toEqual(['gc-1', 'pm-1']);
    expect(base.triggerKey).toBe('compliance_doc_uploaded');
    expect(base.audience).toBe('team');
    expect(base.projectId).toBe('projA');
    expect(base.variables).toEqual({
      subName: 'Acme Framing',
      docKind: 'certificate of insurance',
      link: '/contacts/contactA',
    });
  });

  test('no staff recipients -> no fire, empty result', async () => {
    resolveAudience.mockResolvedValue(['sub-uid']);
    const recipients = await notifyComplianceDocUploaded({} as any, {
      projectId: 'projA', subContactId: 'contactA', type: 'w9', uploaderUid: 'sub-uid',
    });
    expect(recipients).toEqual([]);
    expect(fireTriggerForMany).not.toHaveBeenCalled();
  });

  test('doc kind labels cover every compliance type', () => {
    expect(complianceDocKindLabel('w9')).toBe('W-9');
    expect(complianceDocKindLabel('coi')).toBe('certificate of insurance');
    expect(complianceDocKindLabel('agreement')).toBe('subcontractor agreement');
    expect(complianceDocKindLabel('contractorLicense')).toBe('contractor license');
  });
});
