import { describe, test, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import {
  resolveCallerOrgId, resolveOrgIdForWrite, requestedOrgIdFromReq,
  financialOrgScope, TenantAuthError,
} from '../lib/tenantAuth';
import { isArchivedContact, isUsableContact } from '../contacts/archivedContact';
import { listUnclaimedSubsForCaller, listMineForCaller, preferredVendorsForCaller } from '../contacts/contactScope';
import { blacklistedVendorIndexes } from '../bids/blacklist';
import { changedProtectedContactFields } from '../middleware/projectScope';

const root = path.join(__dirname, '..', '..', '..');
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');

/** Fake tenant db: orgMemberships for uid u1 in orgA+orgB, orgs active. */
function tenantDb(memberships: any[]) {
  return {
    collection: (name: string) => ({
      where: (_f: string, _o: string, _v: any) => ({
        get: async () => ({
          docs: memberships.map((m) => ({ id: `${m.orgId}_${m.userId}`, data: () => m })),
        }),
      }),
      doc: (id: string) => ({
        get: async () => name === 'organizations'
          ? { exists: true, data: () => ({ status: 'active' }) }
          : { exists: false, data: () => undefined },
      }),
      select: () => ({ get: async () => ({ docs: [] }) }),
    }),
  } as any;
}
const multi = tenantDb([
  { orgId: 'orgA', userId: 'u1', role: 'gc', status: 'active' },
  { orgId: 'orgB', userId: 'u1', role: 'gc', status: 'active' },
]);
const none = tenantDb([]);

describe('wave17 X-Org threading', () => {
  test('multi-org: header selection resolves, no selection denies', async () => {
    await expect(resolveCallerOrgId(multi, 'u1', 'orgB')).resolves.toBe('orgB');
    await expect(resolveCallerOrgId(multi, 'u1')).rejects.toBeInstanceOf(TenantAuthError);
    const scope = await financialOrgScope(multi, 'u1', requestedOrgIdFromReq({ headers: { 'x-org-id': 'orgA' } }));
    expect(scope.orgId).toBe('orgA');
  });
  test('forged org denied; legacy exception only skyeline + zero memberships', async () => {
    await expect(resolveCallerOrgId(multi, 'u1', 'orgC')).rejects.toBeInstanceOf(TenantAuthError);
    await expect(resolveCallerOrgId(none, 'u1', 'orgB')).rejects.toBeInstanceOf(TenantAuthError);
    await expect(resolveCallerOrgId(none, 'u1', 'skyeline')).resolves.toBeNull();
    // skyeline requested by a member of other orgs only = still forged
    await expect(resolveCallerOrgId(multi, 'u1', 'skyeline')).rejects.toBeInstanceOf(TenantAuthError);
  });
  test('write stamp: validated requested org for multi-org, forged never stamps', async () => {
    await expect(resolveOrgIdForWrite(multi, { uid: 'u1', requestedOrgId: 'orgB' })).resolves.toBe('orgB');
    await expect(resolveOrgIdForWrite(multi, { uid: 'u1', requestedOrgId: 'orgC' })).resolves.toBeUndefined();
    await expect(resolveOrgIdForWrite(multi, { uid: 'u1' })).resolves.toBeUndefined();
  });
  test('client header builder + fetchers wired; server call sites threaded', () => {
    expect(read('client/src/lib/orgHeader.ts')).toContain("sel.status === 'active'");
    for (const f of ['client/src/lib/authFetch.ts', 'client/src/lib/queryClient.ts',
      'client/src/hooks/use-auth.ts']) {
      expect(read(f)).toMatch(/orgHeader|applyOrgHeader/);
    }
    // Wave26-C: lib/firestore-api.ts was unreachable dead code and deleted;
    // pin that it stays gone rather than re-adding an unthreaded fetcher.
    expect(fs.existsSync(path.join(root, 'client/src/lib/firestore-api.ts'))).toBe(false);
    expect(read('client/src/hooks/use-auth.ts')).toContain('Authorization');
    for (const f of ['functions/src/ap/apRoutes.ts', 'functions/src/qbo/exportRoutes.ts',
      'functions/src/qbo/reconcileRoute.ts', 'functions/src/financial/cashflowRoutes.ts',
      'functions/src/financial/costLedgerRoutes.ts', 'functions/src/ap/invoiceReviewQueue.ts',
      'functions/src/contacts/contactRoutes.ts', 'functions/src/index.ts']) {
      expect(read(f)).toContain('requestedOrgIdFromReq(req)');
      expect(read(f)).toContain('TenantAuthError');
    }
  });
});

describe('wave17 archived contact gates', () => {
  test('canonical predicate', () => {
    for (const d of [{ isActive: false }, { archived: true }, { status: 'Archived' },
      { status: 'deactivated' }, { active: false }]) {
      expect(isArchivedContact(d)).toBe(true);
      expect(isUsableContact(d)).toBe(false);
    }
    expect(isUsableContact({ isActive: true, status: 'active' })).toBe(true);
    expect(isUsableContact({ blacklisted: true })).toBe(false);
    expect(isArchivedContact(null)).toBe(false);
    // client mirror in sync
    expect(read('shared/contactArchive.ts')).toContain("'archived', 'deactivated'");
  });
  test('PM cannot change archive/blacklist/status', () => {
    const denied = changedProtectedContactFields(
      { isActive: false, blacklisted: true, status: 'archived', name: 'X' },
      { isActive: true, blacklisted: false, status: 'active', name: 'Y' },
    );
    expect(denied).toEqual(expect.arrayContaining(['isActive', 'blacklisted', 'status']));
    expect(denied).not.toContain('name');
  });
  test('bid gate blocks archived by id/email/phone', async () => {
    const contacts: Record<string, any> = {
      arch: { email: 'Arch@X.com', phone: '(801) 555-0100', isActive: false },
      clean: { email: 'clean@x.com', phone: '8015550101' },
    };
    const db: any = {
      collection: () => ({
        where: (f: string, op: string, value: any) => ({
          get: async () => ({
            docs: Object.entries(contacts)
              .filter(([, c]) => op === 'in' ? value.includes(c[f]) : c[f] === value)
              .map(([id, c]) => ({ id, data: () => c })),
          }),
        }),
      }),
    };
    const blocked = await blacklistedVendorIndexes(db, [
      { contactId: 'arch' }, { email: 'arch@x.com' }, { phone: '8015550100' }, { contactId: 'clean' },
    ]);
    expect([...blocked].sort()).toEqual([0, 1, 2]);
  });
  test('list-unclaimed / list-mine / preferred exclude archived+blacklisted', async () => {
    const docs = [
      { id: 'a', data: () => ({ email: 'me@x.com', role: 'sub', isActive: false }) },
      { id: 'b', data: () => ({ email: 'me@x.com', role: 'sub', blacklisted: true, preferredCategories: ['tile'] }) },
      { id: 'c', data: () => ({ email: 'me@x.com', role: 'sub', preferredCategories: ['tile'] }) },
      { id: 'd', data: () => ({ email: 'me@x.com', role: 'sub', status: 'archived', preferredCategories: ['tile'] }) },
    ];
    const db: any = {
      collection: (name: string) => name === 'orgMemberships'
        ? { where: () => ({ get: async () => ({ docs: [] }) }), doc: () => ({ get: async () => ({ exists: false, data: () => undefined }) }) }
        : {
            where: () => ({ limit: () => ({ get: async () => ({ docs }) }), get: async () => ({ docs }) }),
            limit: () => ({ get: async () => ({ docs }) }),
          },
    };
    const unclaimed: any = await listUnclaimedSubsForCaller(db,
      { uid: 'u1', role: 'sub', email: 'me@x.com', emailVerified: true }, 'me@x.com');
    expect(unclaimed.contacts.map((c: any) => c.id)).toEqual(['c']);
    const mine = await listMineForCaller(db, { uid: 'u1', email: 'me@x.com', emailVerified: true });
    expect(mine.map((c: any) => c.id)).toEqual(['c']);
    const pref: any = await preferredVendorsForCaller(db, 'u1', 'designer', 'tile');
    expect(pref.vendors.map((v: any) => v.id)).toEqual(['c']);
  });
});

describe('wave17 signup + rules static gates', () => {
  test('post-signup: deactivated/archived/ambiguous/dedupe/role allowlist', () => {
    const t = read('functions/src/auth/postSignupLinkRoute.ts');
    expect(t).toContain('isDeactivatedProfile(existingUser)');
    expect(t).toContain("outcome: 'ambiguous_email_match'");
    expect(t).toContain('.limit(10)');
    expect(t).toContain('saturated');
    expect(t).toContain('signup_${uid}');
    expect(t).toContain('const stampRole = roleFromContactRole(invNow.role)');
    expect(t).not.toContain('contactUpdate.role = invNow.role');
    expect(t).toContain('isInviteExpired(inv.expiresAt)');
    expect(t).toContain('if (d.linkedUserId || !isUsableContact(d)) continue;');
    const lq = read('functions/src/auth/linkQueueResolveRoute.ts');
    expect(lq).toContain('Only GC/admin can override an existing contact link');
    expect(lq).toContain('cleanNew');
  });
  test('firestore rules: designer owner-binding, invites GCOnly, templates, memberships', () => {
    const r = read('firestore.rules');
    expect(r).toContain('function contactUsableData(data)');
    expect(r).toContain('contactId == clientLinkedContactId()');
    expect(r).toContain('resource.data.clientUid == request.auth.uid');
    expect(r).toMatch(/match \/portalInvites\/\{inviteId\} \{[^}]*allow create: if isGCOnly\(\)/s);
    expect(r).toContain("isClient() && resource.data.get('category', '') == 'styleQuiz'");
    expect(r).not.toContain("|| resource.data.get('category', '') == 'styleQuiz'");
    expect(r).toContain("data.orgId.matches('^[A-Za-z0-9][A-Za-z0-9-]*$')");
    expect(r).toContain('isActiveSignedIn() && resource.data.userId == request.auth.uid');
    expect(r).toContain("request.resource.data.get('designerId', '') == resource.data.get('designerId', '')");
    const s = read('storage.rules');
    expect(s).toMatch(/match \/styleLibrary\/\{allPaths=\*\*\} \{\s+allow read: if true;\s+\/\/ Wave17[^\n]*\n\s+allow create, update: if isGCOnly\(\)/); // Wave34 delete-split
  });
  test('archive UI auth + restore + filter; dispatch/audience gates', () => {
    const d = read('client/src/components/contacts/ContactDetailView.tsx');
    expect(d).toContain('authFetch(`/api/contacts/${id}`');
    expect(d).toContain('restoreContactMutation');
    expect(d).not.toContain('await fetch(`/api/contacts/');
    expect(read('client/src/pages/Contacts.tsx')).toContain('archivedFilter');
    expect(read('functions/src/notifications/dispatch.ts')).toContain('dispatch skipped');
    expect(read('functions/src/notifications/audienceResolvers.ts')).toContain('dropDeactivated');
  });
});
