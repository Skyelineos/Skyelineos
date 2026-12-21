import { describe, test, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import {
  staffOrgAccessOk, singletonScope, TenantAuthError, type TenantDb,
} from '../lib/tenantAuth';
import { callerCanAccessProject } from '../middleware/requireProjectAccess';
import { staffProjectAccess } from '../bids/pmAssignment';
import { qboConnectionDocId } from '../qbo/client';
import { notificationRulesDoc } from '../notifications/fireTrigger';

function mockDb(memberships: Array<Record<string, unknown>>, extra: Record<string, any> = {}): any {
  return {
    collection: (name: string) => ({
      doc: (id: string) => ({
        get: async () => {
          if (name === 'users') return { exists: true, data: () => ({ role: extra.role || 'gc', status: 'active' }) };
          if (name === 'projects') {
            const p = (extra.projects || {})[id];
            return p ? { exists: true, data: () => p } : { exists: false, data: () => undefined };
          }
          return { exists: true, data: () => ({ status: 'active' }) };
        },
      }),
      where: () => ({
        get: async () => ({
          docs: memberships.map((m) => ({ id: `${m.orgId}_u1`, data: () => m })),
        }),
      }),
    }),
  };
}
const mem = (orgId: string) => ({ orgId, userId: 'u1', role: 'gc', status: 'active' });

describe('staffOrgAccessOk matrix', () => {
  test('orgB member denied legacy doc, allowed own', () => {
    expect(staffOrgAccessOk(['orgB'], undefined)).toBe(false);
    expect(staffOrgAccessOk(['orgB'], 'skyeline')).toBe(false);
    expect(staffOrgAccessOk(['orgB'], 'orgB')).toBe(true);
  });
  test('skyeline member allowed legacy, denied orgB', () => {
    expect(staffOrgAccessOk(['skyeline'], undefined)).toBe(true);
    expect(staffOrgAccessOk(['skyeline'], 'orgB')).toBe(false);
  });
  test('legacy no-membership: bypass role denied other-org, assigned PM kept', () => {
    expect(staffOrgAccessOk([], undefined, { denyLegacyCallerStampedOther: true })).toBe(true);
    expect(staffOrgAccessOk([], 'orgB', { denyLegacyCallerStampedOther: true })).toBe(false);
    expect(staffOrgAccessOk([], 'orgB', { denyLegacyCallerStampedOther: false })).toBe(true);
  });
  test('selected org must match doc and membership', () => {
    expect(staffOrgAccessOk(['skyeline', 'orgB'], 'orgB', { requestedOrgId: 'orgB' })).toBe(true);
    expect(staffOrgAccessOk(['skyeline', 'orgB'], 'orgB', { requestedOrgId: 'skyeline' })).toBe(false);
    expect(staffOrgAccessOk(['orgB'], 'orgC', { requestedOrgId: 'orgC' })).toBe(false);
    expect(staffOrgAccessOk([], 'orgB', { requestedOrgId: 'orgB' })).toBe(false);
    expect(staffOrgAccessOk([], undefined, { requestedOrgId: 'skyeline' })).toBe(true);
  });
});

describe('singletonScope', () => {
  test('legacy modes return null, orgB returns orgB, forged throws', async () => {
    await expect(singletonScope(mockDb([]) as TenantDb, 'u1')).resolves.toBeNull();
    await expect(singletonScope(mockDb([mem('skyeline')]) as TenantDb, 'u1')).resolves.toBeNull();
    await expect(singletonScope(mockDb([mem('orgB')]) as TenantDb, 'u1')).resolves.toBe('orgB');
    await expect(singletonScope(mockDb([mem('orgB')]) as TenantDb, 'u1', 'orgC'))
      .rejects.toBeInstanceOf(TenantAuthError);
  });
  test('singleton doc ids', () => {
    expect(qboConnectionDocId(null)).toBe('global');
    expect(qboConnectionDocId('skyeline')).toBe('global');
    expect(qboConnectionDocId('orgB')).toBe('orgB');
    expect(notificationRulesDoc(null)).toBe('settings/notificationRules');
    expect(notificationRulesDoc('orgB')).toBe('settings/notificationRules__orgB');
  });
});

describe('callerCanAccessProject org gate', () => {
  test('Builder2 GC denied legacy project, allowed own', async () => {
    const db = mockDb([mem('orgB')]);
    await expect(callerCanAccessProject(db, 'u1', 'gc', { orgId: undefined })).resolves.toBe(false);
    await expect(callerCanAccessProject(db, 'u1', 'gc', { orgId: 'orgB' })).resolves.toBe(true);
  });
  test('Skyeline GC denied orgB; legacy GC denied orgB, allowed legacy', async () => {
    await expect(callerCanAccessProject(mockDb([mem('skyeline')]), 'u1', 'gc', { orgId: 'orgB' })).resolves.toBe(false);
    await expect(callerCanAccessProject(mockDb([]), 'u1', 'gc', { orgId: 'orgB' })).resolves.toBe(false);
    await expect(callerCanAccessProject(mockDb([]), 'u1', 'gc', {})).resolves.toBe(true);
  });
  test('assigned PM with orgB membership denied legacy project', async () => {
    const db = mockDb([mem('orgB')]);
    await expect(callerCanAccessProject(db, 'u1', 'projectManager', { assignedUserIds: ['u1'] })).resolves.toBe(false);
    await expect(callerCanAccessProject(db, 'u1', 'projectManager', { orgId: 'orgB', assignedUserIds: ['u1'] })).resolves.toBe(true);
  });
  test('client explicit grant spans org stamp (shared client)', async () => {
    const db = mockDb([mem('orgB')]);
    await expect(callerCanAccessProject(db, 'u1', 'client', { orgId: 'skyeline', clientId: 'u1' }, [])).resolves.toBe(true);
  });
});

describe('staffProjectAccess org gate', () => {
  test('orgB GC denied legacy project, allowed own, missing keeps shape', async () => {
    const db = mockDb([mem('orgB')], { projects: { pLegacy: {}, pB: { orgId: 'orgB' } } });
    await expect(staffProjectAccess(db, 'u1', 'pLegacy')).resolves.toMatchObject({ allowed: false });
    await expect(staffProjectAccess(db, 'u1', 'pB')).resolves.toMatchObject({ allowed: true });
    await expect(staffProjectAccess(db, 'u1', 'missing')).resolves.toMatchObject({ allowed: true });
    await expect(staffProjectAccess(db, 'u1', '')).resolves.toMatchObject({ allowed: true });
  });
});

describe('rules source sweep (not emulator proof)', () => {
  const rules = fs.readFileSync(path.join(__dirname, '../../../firestore.rules'), 'utf8');
  test('settings suffix + description parent + ai config binding present', () => {
    expect(rules).toContain("function settingOrgOk()");
    expect(rules).toContain("settingsDoc == 'shared' || orgMemberOf(settingsDoc)");
    expect(rules).toContain("docId == 'global' || orgMemberOf(docId)");
  });
  test('global collection writes org-bound', () => {
    for (const coll of ['trades', 'costCodes', 'onboardingChecklists', 'marketingCampaigns', 'hrOpenings']) {
      const i = rules.indexOf(`match /${coll}/`);
      expect(i).toBeGreaterThan(-1);
      expect(rules.slice(i, i + 900)).toContain('orgReadOk(resource.data)');
    }
  });
});
