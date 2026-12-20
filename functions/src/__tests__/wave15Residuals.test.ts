import { effectiveRole, isDeactivatedProfile } from '../middleware/authMiddleware';
import { filterDocsForOrg, filterFinancialRowsForOrg, resolveCallerOrgId, requestedOrgIdFromReq, TenantAuthError } from '../lib/tenantAuth';
import * as fs from 'fs';
import * as path from 'path';

describe('wave15 residuals', () => {
  it('archived/dead-status raw role is deactivated', () => {
    expect(effectiveRole({ role: 'gc', archived: true })).toBe('deactivated');
    expect(effectiveRole({ role: 'admin', status: 'Suspended' })).toBe('deactivated');
    expect(effectiveRole({ role: 'designer', active: false })).toBe('deactivated');
    expect(effectiveRole({ role: 'gc' })).toBe('gc');
    expect(isDeactivatedProfile({ archived: true })).toBe(true);
  });
  it('legacy-null filter drops other-org stamped rows only', () => {
    const rows = [{ id: 'a' }, { id: 'b', orgId: 'skyeline' }, { id: 'c', orgId: 'orgB' }, { id: 'd', orgId: '' }];
    expect(filterDocsForOrg(rows as any, null).map((r: any) => r.id)).toEqual(['a', 'b', 'd']);
    expect(filterFinancialRowsForOrg(rows as any, null).map((r: any) => r.id)).toEqual(['a', 'b', 'd']);
    expect(filterDocsForOrg(rows as any, 'orgB').map((r: any) => r.id)).toEqual(['c']);
  });
  it('forged requested org denied even with zero memberships', async () => {
    const db: any = { collection: () => ({ where: () => ({ get: async () => ({ docs: [] }) }), doc: () => ({ get: async () => ({ exists: false, data: () => undefined }) }) }) };
    await expect(resolveCallerOrgId(db, 'u1', 'orgB')).rejects.toBeInstanceOf(TenantAuthError);
    await expect(resolveCallerOrgId(db, 'u1', 42 as any)).rejects.toBeInstanceOf(TenantAuthError);
    await expect(resolveCallerOrgId(db, 'u1')).resolves.toBeNull();
  });
  it('header org selection validated', () => {
    expect(requestedOrgIdFromReq({ headers: {} })).toBeUndefined();
    expect(requestedOrgIdFromReq({ headers: { 'x-org-id': 'orgB' } })).toBe('orgB');
    expect(() => requestedOrgIdFromReq({ headers: { 'x-org-id': '' } })).toThrow(TenantAuthError);
  });
  it('rules archived + lower status; signup no whole scans; switcher present', () => {
    const root = path.join(__dirname, '..', '..', '..');
    for (const f of ['firestore.rules', 'storage.rules']) {
      const t = fs.readFileSync(path.join(root, f), 'utf8');
      expect(t).toContain("u.get('archived', false) == true");
      expect(t).toContain(".lower() in ['deactivated'");
    }
    const signin = fs.readFileSync(path.join(root, 'client/src/pages/SignIn.tsx'), 'utf8');
    expect(signin).not.toContain("getDocs(collection(db, 'contacts'))");
    expect(signin).not.toContain("getDocs(query(collection(db, 'clients')))");
    const auth = fs.readFileSync(path.join(root, 'client/src/auth/AuthContext.tsx'), 'utf8');
    expect(auth).toContain('switchOrg');
    expect(auth).toContain('legacyMode: LEGACY_MODE');
    const idx = fs.readFileSync(path.join(root, 'functions/src/index.ts'), 'utf8');
    expect(idx).toContain('const designerId = req.user.uid;');
    expect(idx).toContain('arrayRemove(prevDesigner)');
  });
});
