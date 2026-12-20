// Wave 26-A client contract pins: EditUser/UserManagement uid-string
// ids + canonical roles + sequential submit; SubcontractorDocuments
// explicit queryFn + modern apiRequest signature. (Server behavior is
// covered in functions/src/__tests__/wave26AdminDocs.test.ts.)
import { describe, test, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const src = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

describe('wave26 admin user client', () => {
  const modal = src('../../components/admin/EditUserModal.tsx');
  const um = src('../../components/admin/UserManagement.tsx');

  test('user id is the uid string everywhere', () => {
    expect(modal).toContain('id: string;');
    expect(um).toContain('id: string;');
    expect(modal).not.toContain('id: number');
    expect(um).not.toContain('userId: number');
    expect(um).not.toContain('as unknown as string');
  });

  test('role vocabulary matches the server allowlist', () => {
    for (const role of ['admin', 'gc', 'projectManager', 'client', 'sub', 'designer', 'pending_gc']) {
      expect(modal).toContain(`value: '${role}'`);
    }
    expect(modal).not.toContain("value: 'accountant'");
    expect(modal).not.toContain("value: 'subcontractor'");
  });

  test('string JSON bodies carry an explicit JSON content-type', () => {
    // Claude NO-GO (PR #171): EditUser relied on apiRequest's default.
    // The default does set application/json for non-FormData bodies
    // (pinned below), but every string-body callsite here states it.
    expect(modal.match(/headers: \{ 'Content-Type': 'application\/json' \}/g)).toHaveLength(3);
    expect(um.match(/headers: \{ 'Content-Type': 'application\/json' \}/g)?.length)
      .toBeGreaterThanOrEqual(2);
    const queryClient = src('../queryClient.ts');
    expect(queryClient).toContain("headers['Content-Type'] = 'application/json'");
    expect(queryClient).toContain("delete headers['Content-Type']"); // FormData boundary
  });

  test('submit is one sequential mutation (profile -> role -> status)', () => {
    expect(modal).not.toContain('updateRoleMutation');
    expect(modal).not.toContain('updateStatusMutation');
    const profile = modal.indexOf('await apiRequest(`/api/admin/users/${user.id}`');
    const role = modal.indexOf('await apiRequest(`/api/admin/users/${user.id}/role`');
    const status = modal.indexOf('await apiRequest(`/api/admin/users/${user.id}/status`');
    expect(profile).toBeGreaterThan(-1);
    expect(role).toBeGreaterThan(profile);
    expect(status).toBeGreaterThan(role);
  });
});

describe('wave26 subcontractor documents client', () => {
  const docs = src('../../components/contacts/SubcontractorDocuments.tsx');

  test('explicit queryFn fetches this contact documents, not the directory', () => {
    expect(docs).toContain('queryFn: () => apiRequest(`/api/contacts/${contact.id}/documents`)');
  });

  test('upload/delete use the modern apiRequest(url, options) signature', () => {
    expect(docs).toContain("{ method: 'POST', body: formData }");
    expect(docs).toContain("{ method: 'DELETE' }");
    // The broken legacy-order calls sent requests to the URL 'POST'.
    expect(docs).not.toContain("documents`, 'POST'");
    expect(docs).not.toContain("documents/${type}`, 'DELETE'");
  });
});
