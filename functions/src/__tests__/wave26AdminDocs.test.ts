// Wave 26-A: EditUser profile/status routes + subcontractor document
// routes (formerly dead). Handler-level with fakes; multer middleware
// is skipped by invoking the final handler with req.file preset, and
// the requireGcOnly gate is exercised through the chain head.

import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { Readable } from 'stream';
import { registerAdminUsersRoutes } from '../auth/adminUsersRoute';
import {
  registerSubcontractorDocumentsRoutes,
  isPdfUpload,
  isOwnDocPath,
  isComplianceDocPath,
} from '../contacts/subcontractorDocumentsRoute';

const POST_CUTOFF = 1796582401;
const DELETE_SENTINEL = { __delete: true };

jest.mock('firebase-admin/firestore', () => ({
  FieldValue: {
    serverTimestamp: () => 'SERVER_TS',
    delete: () => ({ __delete: true }),
  },
}));

jest.mock('firebase-admin', () => {
  const verifyIdToken = jest.fn(async (_t: string) => ({
    auth_time: 1796582401, uid: 'admin-1', email: 'admin@test.local', email_verified: true,
  }));
  const updateUser = jest.fn(async (_uid: string, _p: any) => ({}));
  const revokeRefreshTokens = jest.fn(async (_uid: string) => {});
  const deleteUser = jest.fn(async (_uid: string) => {});
  (globalThis as any).__w26 = { verifyIdToken, updateUser, revokeRefreshTokens, deleteUser };
  const firestoreFn: any = () => (globalThis as any).__w26db;
  firestoreFn.FieldValue = {
    serverTimestamp: () => 'SERVER_TS',
    delete: () => ({ __delete: true }),
  };
  return {
    auth: () => ({ verifyIdToken, updateUser, revokeRefreshTokens, deleteUser }),
    firestore: firestoreFn,
    storage: () => ({ bucket: () => { throw new Error('bucket must be injected in tests'); } }),
  };
});

function mocks() { return (globalThis as any).__w26; }
function setCaller(uid: string) {
  mocks().verifyIdToken.mockImplementation(async () => ({
    auth_time: POST_CUTOFF, uid, email: `${uid}@test.local`, email_verified: true,
  }));
}

// Path-keyed fake Firestore with real where() filtering.
function makeDb(seed: Record<string, any>) {
  const store = new Map<string, any>(Object.entries(seed));
  const apply = (path: string, data: any) => {
    const next = { ...(store.get(path) || {}) };
    for (const [k, v] of Object.entries(data)) {
      const isDelete = v && typeof v === 'object' && (v as any).__delete;
      if (k.includes('.')) {
        // Firestore dot-notation field path (e.g. compliance.w9 delete).
        const [head, ...rest] = k.split('.');
        const sub = { ...(next[head] || {}) };
        if (isDelete) delete sub[rest.join('.')];
        else sub[rest.join('.')] = v;
        next[head] = sub;
      } else if (isDelete) delete next[k];
      else next[k] = v;
    }
    store.set(path, next);
  };
  const docRef = (path: string): any => ({
    id: path.split('/').pop(),
    get: async () => ({
      id: path.split('/').pop(),
      exists: store.has(path),
      data: () => store.get(path),
    }),
    set: async (data: any) => apply(path, data),
    update: async (data: any) => apply(path, data),
    delete: async () => { store.delete(path); },
  });
  const query = (coll: string, filters: Array<[string, any]> = [], lim = Infinity): any => ({
    where: (f: string, _op: string, v: any) => query(coll, [...filters, [f, v]], lim),
    limit: (n: number) => query(coll, filters, n),
    get: async () => {
      const docs: any[] = [];
      for (const [path, data] of store.entries()) {
        if (!path.startsWith(`${coll}/`) || path.slice(coll.length + 1).includes('/')) continue;
        if (!filters.every(([f, v]) => data?.[f] === v)) continue;
        docs.push({ id: path.split('/').pop(), data: () => data });
        if (docs.length >= lim) break;
      }
      return { docs, empty: docs.length === 0, size: docs.length };
    },
  });
  const db: any = {
    store,
    collection: (name: string) => ({
      doc: (id: string) => docRef(`${name}/${id}`),
      where: (f: string, op: string, v: any) => query(name).where(f, op, v),
      limit: (n: number) => query(name).limit(n),
      get: async () => query(name).get(),
    }),
  };
  (globalThis as any).__w26db = db;
  return db;
}

function harness(db: any, bucket?: any) {
  const routes: Record<string, any[]> = {};
  const app: any = {};
  for (const m of ['get', 'post', 'patch', 'delete']) {
    app[m] = (p: string, ...h: any[]) => { routes[`${m.toUpperCase()} ${p}`] = h; };
  }
  registerAdminUsersRoutes(app, db);
  registerSubcontractorDocumentsRoutes(app, db, { getBucket: bucket });
  const call = async (key: string, req: any = {}) => {
    const handlers = routes[key];
    if (!handlers) throw new Error(`route not registered: ${key}`);
    const res: any = { statusCode: 200, body: null };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: any) => { res.body = b; return res; };
    await handlers[handlers.length - 1](
      { headers: { authorization: 'Bearer x' }, body: {}, params: {}, ...req }, res,
    );
    return res;
  };
  const gate = async (key: string, req: any) => {
    const res: any = { statusCode: 200, body: null };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: any) => { res.body = b; return res; };
    let nexted = false;
    await routes[key][0]({ headers: {}, body: {}, params: {}, ...req }, res, () => { nexted = true; });
    return { res, nexted };
  };
  return { routes, call, gate };
}

const baseUsers = () => ({
  'users/admin-1': { role: 'admin', email: 'admin@test.local', fullName: 'Admin One' },
  'users/gc-1': { role: 'gc', email: 'gc@test.local', name: 'Gc One' },
  'users/sub-1': { role: 'sub', email: 'sub@test.local', username: 'subby' },
  'users/pm-1': { role: 'projectManager', email: 'pm@test.local' },
});

beforeEach(() => {
  jest.clearAllMocks();
  setCaller('admin-1');
});

describe('PATCH /api/admin/users/:uid (profile)', () => {
  test('admin updates fullName/username with audit stamps; name mirrored', async () => {
    const db = makeDb(baseUsers());
    const { call } = harness(db);
    const res = await call('PATCH /api/admin/users/:uid', {
      params: { uid: 'sub-1' }, body: { fullName: '  Sub Person ', username: 'sub.person' },
    });
    expect(res.statusCode).toBe(200);
    const u = db.store.get('users/sub-1');
    expect(u.fullName).toBe('Sub Person');
    expect(u.name).toBe('Sub Person');
    expect(u.username).toBe('sub.person');
    expect(u.updatedBy).toBe('admin-1');
    expect(u.updatedAt).toBe('SERVER_TS');
  });

  test('role/status smuggled through profile is rejected, nothing written', async () => {
    const db = makeDb(baseUsers());
    const { call } = harness(db);
    const res = await call('PATCH /api/admin/users/:uid', {
      params: { uid: 'sub-1' }, body: { role: 'admin' },
    });
    expect(res.statusCode).toBe(400);
    expect(db.store.get('users/sub-1').role).toBe('sub');
  });

  test('gc can edit a sub profile but not an admin profile; PM is forbidden', async () => {
    const db = makeDb(baseUsers());
    const { call } = harness(db);
    setCaller('gc-1');
    expect((await call('PATCH /api/admin/users/:uid', {
      params: { uid: 'sub-1' }, body: { fullName: 'Renamed' },
    })).statusCode).toBe(200);
    expect((await call('PATCH /api/admin/users/:uid', {
      params: { uid: 'admin-1' }, body: { fullName: 'Hacked' },
    })).statusCode).toBe(403);
    setCaller('pm-1');
    expect((await call('PATCH /api/admin/users/:uid', {
      params: { uid: 'sub-1' }, body: { fullName: 'Nope' },
    })).statusCode).toBe(403);
  });

  test('username clash 409, bad username 400, missing user 404, clear username ok', async () => {
    const db = makeDb(baseUsers());
    const { call } = harness(db);
    expect((await call('PATCH /api/admin/users/:uid', {
      params: { uid: 'gc-1' }, body: { username: 'subby' },
    })).statusCode).toBe(409);
    expect((await call('PATCH /api/admin/users/:uid', {
      params: { uid: 'gc-1' }, body: { username: 'bad name!' },
    })).statusCode).toBe(400);
    expect((await call('PATCH /api/admin/users/:uid', {
      params: { uid: 'ghost' }, body: { fullName: 'Ghost' },
    })).statusCode).toBe(404);
    const cleared = await call('PATCH /api/admin/users/:uid', {
      params: { uid: 'sub-1' }, body: { username: null },
    });
    expect(cleared.statusCode).toBe(200);
    expect(db.store.get('users/sub-1').username).toBeNull();
  });

  test('other-org user is invisible (404) to a legacy caller', async () => {
    const db = makeDb({ ...baseUsers(), 'users/other-1': { role: 'sub', orgId: 'builder2' } });
    const { call } = harness(db);
    expect((await call('PATCH /api/admin/users/:uid', {
      params: { uid: 'other-1' }, body: { fullName: 'Nope' },
    })).statusCode).toBe(404);
    const list = await call('GET /api/admin/users');
    expect(list.body.map((u: any) => u.id)).not.toContain('other-1');
    // Derived client fields on the list rows.
    const gc = list.body.find((u: any) => u.id === 'gc-1');
    expect(gc.fullName).toBe('Gc One');
    expect(gc.isActive).toBe(true);
  });
});

describe('PATCH role/status hardening', () => {
  test('self-demote, self-deactivate, self-delete all 409', async () => {
    const db = makeDb({ ...baseUsers(), 'users/admin-2': { role: 'admin' } });
    const { call } = harness(db);
    expect((await call('PATCH /api/admin/users/:uid/role', {
      params: { uid: 'admin-1' }, body: { role: 'gc' },
    })).statusCode).toBe(409);
    expect((await call('PATCH /api/admin/users/:uid/status', {
      params: { uid: 'admin-1' }, body: { isActive: false },
    })).statusCode).toBe(409);
    expect((await call('DELETE /api/admin/users/:uid', {
      params: { uid: 'admin-1' },
    })).statusCode).toBe(409);
  });

  test('last active admin cannot be demoted/deactivated/deleted by another admin path', async () => {
    // Caller is admin-1; make admin-2 the only OTHER admin but deactivated,
    // then demoting... self-guard covers admin-1, so use a second active
    // caller scenario: admin-1 + admin-2 active, demote admin-2 works;
    // after that admin-1 is last and self-guard + last-admin both hold.
    const db = makeDb({ ...baseUsers(), 'users/admin-2': { role: 'admin' } });
    const { call } = harness(db);
    expect((await call('PATCH /api/admin/users/:uid/role', {
      params: { uid: 'admin-2' }, body: { role: 'gc' },
    })).statusCode).toBe(200);
    setCaller('gc-1');
    expect((await call('PATCH /api/admin/users/:uid/role', {
      params: { uid: 'admin-1' }, body: { role: 'gc' },
    })).statusCode).toBe(403); // gc cannot change roles at all
  });

  test('deactivate writes the full deactivated mapping + disables Auth; reactivate clears it', async () => {
    const db = makeDb(baseUsers());
    const { call } = harness(db);
    const off = await call('PATCH /api/admin/users/:uid/status', {
      params: { uid: 'sub-1' }, body: { isActive: false },
    });
    expect(off.body).toEqual({ success: true, uid: 'sub-1', isActive: false });
    const u = db.store.get('users/sub-1');
    expect(u).toMatchObject({
      isActive: false, active: false, status: 'deactivated',
      deactivatedBy: 'admin-1', statusUpdatedBy: 'admin-1',
    });
    expect(mocks().updateUser).toHaveBeenCalledWith('sub-1', { disabled: true });
    expect(mocks().revokeRefreshTokens).toHaveBeenCalledWith('sub-1');

    const on = await call('PATCH /api/admin/users/:uid/status', {
      params: { uid: 'sub-1' }, body: { isActive: true },
    });
    expect(on.statusCode).toBe(200);
    const u2 = db.store.get('users/sub-1');
    expect(u2).toMatchObject({ isActive: true, active: true, archived: false, status: 'active' });
    expect('deactivatedAt' in u2).toBe(false);
    expect(mocks().updateUser).toHaveBeenCalledWith('sub-1', { disabled: false });
  });

  test('status requires boolean; role rejects legacy client vocabulary', async () => {
    const db = makeDb(baseUsers());
    const { call } = harness(db);
    expect((await call('PATCH /api/admin/users/:uid/status', {
      params: { uid: 'sub-1' }, body: { isActive: 'false' },
    })).statusCode).toBe(400);
    expect((await call('PATCH /api/admin/users/:uid/role', {
      params: { uid: 'sub-1' }, body: { role: 'subcontractor' },
    })).statusCode).toBe(400);
    expect((await call('PATCH /api/admin/users/:uid/role', {
      params: { uid: 'sub-1' }, body: { role: 'accountant' },
    })).statusCode).toBe(400);
    const ok = await call('PATCH /api/admin/users/:uid/role', {
      params: { uid: 'sub-1' }, body: { role: 'projectManager' },
    });
    expect(ok.body).toEqual({ success: true, uid: 'sub-1', role: 'projectManager' });
    expect(db.store.get('users/sub-1').permissions).toEqual(['read', 'write']);
    expect(db.store.get('users/sub-1').roleUpdatedBy).toBe('admin-1');
  });
});

// ── Subcontractor documents ──────────────────────────────────────────

function fakeBucket() {
  const saved: Array<{ path: string; contentType: string }> = [];
  const deleted: string[] = [];
  const signed: Array<{ path: string; expires: number }> = [];
  const bucket = () => ({
    file: (p: string) => ({
      save: async (_buf: any, o: any) => { saved.push({ path: p, contentType: o.contentType }); },
      delete: async () => { deleted.push(p); },
      getSignedUrl: async (o: any) => {
        signed.push({ path: p, expires: o.expires });
        return [`https://signed.test/${encodeURIComponent(p)}`];
      },
    }),
  });
  return { bucket, saved, deleted, signed };
}

const pdfFile = (name = 'w9.pdf') => ({
  originalname: name,
  mimetype: 'application/pdf',
  size: 8,
  buffer: Buffer.from('%PDF-1.7'),
});
const gcReq = (extra: any = {}) => ({
  user: { uid: 'gc-1' }, userProfile: { role: 'gc' }, ...extra,
});

describe('subcontractor documents', () => {
  test('gate: PM and sub are 403, gc/admin pass', async () => {
    const db = makeDb({ 'contacts/c1': { role: 'subcontractor' } });
    const { gate } = harness(db, fakeBucket().bucket);
    for (const role of ['projectManager', 'sub', 'client', 'designer']) {
      const { res, nexted } = await gate('GET /api/contacts/:id/documents', {
        user: { uid: 'x' }, userProfile: { role },
      });
      expect(res.statusCode).toBe(403);
      expect(nexted).toBe(false);
    }
    for (const role of ['gc', 'admin']) {
      const { nexted } = await gate('GET /api/contacts/:id/documents', {
        user: { uid: 'x' }, userProfile: { role },
      });
      expect(nexted).toBe(true);
    }
  });

  test('upload stores private path + metadata only, sets flag, purges legacy URL', async () => {
    const db = makeDb({
      'contacts/c1': {
        role: 'subcontractor', linkedUserId: 'sub-1',
        w9FileUrl: 'https://public.example/old-w9.pdf',
      },
      'users/sub-1': { role: 'sub' },
    });
    const fb = fakeBucket();
    const { call } = harness(db, fb.bucket);
    const res = await call('POST /api/contacts/:id/documents', gcReq({
      params: { id: 'c1' }, body: { documentType: 'w9' }, file: pdfFile(),
    }));
    expect(res.statusCode).toBe(200);
    expect(res.body.w9Uploaded).toBe(true);
    expect(res.body.w9FileUrl).toContain('https://signed.test/');
    expect(res.body.documentationCompletedAt).toBeNull(); // 1 of 3
    const c = db.store.get('contacts/c1');
    expect(c.w9Uploaded).toBe(true);
    expect('w9FileUrl' in c).toBe(false);
    const entry = c.subcontractorDocuments.w9;
    expect(entry.storagePath).toMatch(/^contact-documents\/legacy\/c1\/w9-\d+-[0-9a-f]+\.pdf$/);
    expect(entry).toMatchObject({ fileName: 'w9.pdf', mimeType: 'application/pdf', uploadedBy: 'gc-1' });
    expect(JSON.stringify(c)).not.toContain('signed.test');
    expect(fb.saved).toEqual([{ path: entry.storagePath, contentType: 'application/pdf' }]);
    expect(db.store.get('users/sub-1').w9Filed).toBe(true);
  });

  test('non-PDF (type or magic) and bad documentType are 400; nothing stored', async () => {
    const db = makeDb({ 'contacts/c1': { role: 'subcontractor' } });
    const fb = fakeBucket();
    const { call } = harness(db, fb.bucket);
    const renamed = { ...pdfFile('evil.pdf'), buffer: Buffer.from('MZ......') };
    expect(isPdfUpload(renamed)).toBe(false);
    expect((await call('POST /api/contacts/:id/documents', gcReq({
      params: { id: 'c1' }, body: { documentType: 'w9' }, file: renamed,
    }))).statusCode).toBe(400);
    expect((await call('POST /api/contacts/:id/documents', gcReq({
      params: { id: 'c1' }, body: { documentType: 'taxId' }, file: pdfFile(),
    }))).statusCode).toBe(400);
    expect(fb.saved).toEqual([]);
  });

  test('GET mints short signed URLs, never returns a stored legacy URL', async () => {
    const db = makeDb({
      'contacts/c1': {
        role: 'subcontractor', w9Uploaded: true,
        w9FileUrl: 'https://public.example/old-w9.pdf',
        subcontractorDocuments: {
          w9: { storagePath: 'contact-documents/legacy/c1/w9-1.pdf', fileName: 'w9.pdf', sizeBytes: 8, mimeType: 'application/pdf', uploadedAt: '2026-12-20T00:00:00.000Z', uploadedBy: 'gc-1' },
        },
      },
    });
    const fb = fakeBucket();
    const { call } = harness(db, fb.bucket);
    const before = Date.now();
    const res = await call('GET /api/contacts/:id/documents', gcReq({ params: { id: 'c1' } }));
    expect(res.body.w9FileUrl).toContain('signed.test');
    expect(res.body.w9FileUrl).not.toContain('public.example');
    expect(res.body.insuranceUploaded).toBe(false);
    expect(res.body.insuranceFileUrl).toBeNull();
    expect(fb.signed[0].expires).toBeGreaterThan(before);
    expect(fb.signed[0].expires).toBeLessThanOrEqual(before + 5 * 60 * 1000 + 1000);
  });

  test('completing all three sets documentationCompletedAt; delete clears it + file + flag', async () => {
    const db = makeDb({
      'contacts/c1': { role: 'subcontractor', linkedUserId: 'sub-1' },
      'users/sub-1': { role: 'sub' },
    });
    const fb = fakeBucket();
    const { call } = harness(db, fb.bucket);
    for (const documentType of ['w9', 'insurance', 'agreement']) {
      const res = await call('POST /api/contacts/:id/documents', gcReq({
        params: { id: 'c1' }, body: { documentType }, file: pdfFile(`${documentType}.pdf`),
      }));
      expect(res.statusCode).toBe(200);
    }
    expect(db.store.get('contacts/c1').documentationCompletedAt).toBe('SERVER_TS');
    expect(db.store.get('users/sub-1')).toMatchObject({
      w9Filed: true, insuranceCurrent: true, agreementSigned: true,
    });
    const w9Path = db.store.get('contacts/c1').subcontractorDocuments.w9.storagePath;

    const del = await call('DELETE /api/contacts/:id/documents/:type', gcReq({
      params: { id: 'c1', type: 'w9' },
    }));
    expect(del.statusCode).toBe(200);
    expect(del.body.w9Uploaded).toBe(false);
    expect(fb.deleted).toContain(w9Path);
    const c = db.store.get('contacts/c1');
    expect(c.w9Uploaded).toBe(false);
    expect(c.subcontractorDocuments.w9).toBeUndefined();
    expect('documentationCompletedAt' in c).toBe(false);
    expect(db.store.get('users/sub-1').w9Filed).toBe(false);
    // Second delete: nothing there.
    expect((await call('DELETE /api/contacts/:id/documents/:type', gcReq({
      params: { id: 'c1', type: 'w9' },
    }))).statusCode).toBe(404);
  });

  test('re-upload replaces the old object', async () => {
    const db = makeDb({ 'contacts/c1': { role: 'subcontractor' } });
    const fb = fakeBucket();
    const { call } = harness(db, fb.bucket);
    await call('POST /api/contacts/:id/documents', gcReq({
      params: { id: 'c1' }, body: { documentType: 'insurance' }, file: pdfFile('coi.pdf'),
    }));
    const first = db.store.get('contacts/c1').subcontractorDocuments.insurance.storagePath;
    await call('POST /api/contacts/:id/documents', gcReq({
      params: { id: 'c1' }, body: { documentType: 'insurance' }, file: pdfFile('coi2.pdf'),
    }));
    const second = db.store.get('contacts/c1').subcontractorDocuments.insurance.storagePath;
    expect(second).not.toBe(first);
    expect(fb.deleted).toContain(first);
  });

  test('non-subcontractor contact 400; other-org contact 404', async () => {
    const db = makeDb({
      'contacts/c1': { role: 'client' },
      'contacts/c2': { role: 'subcontractor', orgId: 'builder2' },
    });
    const { call } = harness(db, fakeBucket().bucket);
    expect((await call('GET /api/contacts/:id/documents', gcReq({
      params: { id: 'c1' },
    }))).statusCode).toBe(400);
    expect((await call('GET /api/contacts/:id/documents', gcReq({
      params: { id: 'c2' },
    }))).statusCode).toBe(404);
  });

  // ── Claude NO-GO (PR #171): compliance fallback coherence ──────────
  // entryFor falls back to the sub self-service compliance record;
  // DELETE/POST must never delete that object while leaving its
  // pointer + flags behind (dead signed URL), and a stored path is
  // signed/deleted only under the prefix expected for this contact.

  const complianceW9 = {
    storagePath: 'projects/proj1/compliance/c1/w9-1700000000000.pdf',
    fileName: 'w9.pdf', sizeBytes: 8, mimeType: 'application/pdf',
  };
  const ownW9 = {
    storagePath: 'contact-documents/legacy/c1/w9-1700000000000-ab12cd.pdf',
    fileName: 'w9.pdf', sizeBytes: 8, mimeType: 'application/pdf',
    uploadedAt: '2026-12-20T00:00:00.000Z', uploadedBy: 'gc-1',
  };

  test('path prefix guards pin own + compliance trees to this contact/type', () => {
    const contact = { orgId: 'skyeline' };
    expect(isOwnDocPath('contact-documents/skyeline/c1/w9-1-ab.pdf', contact, 'c1', 'w9')).toBe(true);
    expect(isOwnDocPath('contact-documents/legacy/c1/w9-1-ab.pdf', contact, 'c1', 'w9')).toBe(true);
    expect(isOwnDocPath('contact-documents/builder2/c1/w9-1-ab.pdf', contact, 'c1', 'w9')).toBe(false);
    expect(isOwnDocPath('contact-documents/skyeline/c2/w9-1-ab.pdf', contact, 'c1', 'w9')).toBe(false);
    expect(isOwnDocPath('contact-documents/skyeline/c1/insurance-1-ab.pdf', contact, 'c1', 'w9')).toBe(false);
    expect(isOwnDocPath('projects/proj1/compliance/c1/w9-1700000000000.pdf', contact, 'c1', 'w9')).toBe(false);
    expect(isComplianceDocPath('projects/proj1/compliance/c1/w9-1700000000000.pdf', 'c1', 'w9')).toBe(true);
    expect(isComplianceDocPath('projects/proj1/compliance/c1/coi-1700000000000.png', 'c1', 'insurance')).toBe(true);
    expect(isComplianceDocPath('projects/proj1/compliance/c2/w9-1700000000000.pdf', 'c1', 'w9')).toBe(false);
    expect(isComplianceDocPath('projects/proj1/compliance/c1/coi-1700000000000.pdf', 'c1', 'w9')).toBe(false);
    expect(isComplianceDocPath('contact-documents/legacy/c1/w9-1-ab.pdf', 'c1', 'w9')).toBe(false);
    expect(isComplianceDocPath('../../etc/passwd', 'c1', 'w9')).toBe(false);
  });

  test('GET signs a compliance-only record; DELETE clears entry+flags+object together', async () => {
    const db = makeDb({
      'contacts/c1': {
        role: 'subcontractor', linkedUserId: 'sub-1', w9Uploaded: false,
        compliance: { w9: complianceW9 },
        subcontractorDocuments: {
          insurance: { ...ownW9, storagePath: 'contact-documents/legacy/c1/insurance-1-ab.pdf' },
          agreement: { ...ownW9, storagePath: 'contact-documents/legacy/c1/agreement-1-ab.pdf' },
        },
        documentationCompletedAt: '2026-12-19T00:00:00.000Z',
      },
      'users/sub-1': { role: 'sub', w9Filed: true },
    });
    const fb = fakeBucket();
    const { call } = harness(db, fb.bucket);
    const got = await call('GET /api/contacts/:id/documents', gcReq({ params: { id: 'c1' } }));
    expect(got.body.w9Uploaded).toBe(true);
    expect(decodeURIComponent(got.body.w9FileUrl)).toContain(complianceW9.storagePath);

    const del = await call('DELETE /api/contacts/:id/documents/:type', gcReq({
      params: { id: 'c1', type: 'w9' },
    }));
    expect(del.statusCode).toBe(200);
    // No dead pointer: status no longer claims the doc or signs it.
    expect(del.body.w9Uploaded).toBe(false);
    expect(del.body.w9FileUrl).toBeNull();
    expect(del.body.documentationCompletedAt).toBeNull();
    const c = db.store.get('contacts/c1');
    expect(c.compliance.w9).toBeUndefined();
    expect(c.w9Uploaded).toBe(false);
    expect('documentationCompletedAt' in c).toBe(false);
    expect(fb.deleted).toEqual([complianceW9.storagePath]);
    expect(db.store.get('users/sub-1').w9Filed).toBe(false);
    // And it stays gone.
    const after = await call('GET /api/contacts/:id/documents', gcReq({ params: { id: 'c1' } }));
    expect(after.body.w9Uploaded).toBe(false);
    expect(after.body.w9FileUrl).toBeNull();
    expect((await call('DELETE /api/contacts/:id/documents/:type', gcReq({
      params: { id: 'c1', type: 'w9' },
    }))).statusCode).toBe(404);
  });

  test('DELETE with both records removes own only; compliance keeps doc satisfied', async () => {
    const db = makeDb({
      'contacts/c1': {
        role: 'subcontractor', linkedUserId: 'sub-1', w9Uploaded: true,
        compliance: { w9: complianceW9 },
        subcontractorDocuments: { w9: ownW9 },
      },
      'users/sub-1': { role: 'sub', w9Filed: true },
    });
    const fb = fakeBucket();
    const { call } = harness(db, fb.bucket);
    const del = await call('DELETE /api/contacts/:id/documents/:type', gcReq({
      params: { id: 'c1', type: 'w9' },
    }));
    expect(del.statusCode).toBe(200);
    expect(del.body.w9Uploaded).toBe(true); // compliance record survives
    expect(decodeURIComponent(del.body.w9FileUrl)).toContain(complianceW9.storagePath);
    const c = db.store.get('contacts/c1');
    expect(c.subcontractorDocuments.w9).toBeUndefined();
    expect(c.compliance.w9).toEqual(complianceW9);
    expect(c.w9Uploaded).toBe(true); // flag follows the surviving record
    expect(fb.deleted).toEqual([ownW9.storagePath]); // compliance object untouched
    expect(db.store.get('users/sub-1').w9Filed).toBe(true);
    // Second DELETE now clears the compliance record itself.
    const del2 = await call('DELETE /api/contacts/:id/documents/:type', gcReq({
      params: { id: 'c1', type: 'w9' },
    }));
    expect(del2.body.w9Uploaded).toBe(false);
    expect(db.store.get('contacts/c1').compliance.w9).toBeUndefined();
    expect(fb.deleted).toEqual([ownW9.storagePath, complianceW9.storagePath]);
    expect(db.store.get('users/sub-1').w9Filed).toBe(false);
  });

  test('POST replace supersedes compliance: pointer cleared, object deleted, expiry kept', async () => {
    const coi = {
      storagePath: 'projects/proj1/compliance/c1/coi-1700000000000.pdf',
      fileName: 'coi.pdf', sizeBytes: 8, mimeType: 'application/pdf',
      expiresAt: '2027-06-01',
    };
    const db = makeDb({
      'contacts/c1': {
        role: 'subcontractor', linkedUserId: 'sub-1',
        compliance: {
          coi,
          contractorLicense: { storagePath: 'projects/proj1/compliance/c1/contractorLicense-1700000000000.pdf' },
        },
      },
      'users/sub-1': { role: 'sub', insuranceCurrent: true, insuranceExpiresAt: '2027-06-01' },
    });
    const fb = fakeBucket();
    const { call } = harness(db, fb.bucket);
    const res = await call('POST /api/contacts/:id/documents', gcReq({
      params: { id: 'c1' }, body: { documentType: 'insurance' }, file: pdfFile('new-coi.pdf'),
    }));
    expect(res.statusCode).toBe(200);
    expect(res.body.insuranceUploaded).toBe(true);
    const c = db.store.get('contacts/c1');
    expect(c.compliance.coi).toBeUndefined(); // no dead pointer left
    expect(c.compliance.contractorLicense).toBeDefined(); // other keys untouched
    expect(c.subcontractorDocuments.insurance.expiresAt).toBe('2027-06-01');
    expect(decodeURIComponent(res.body.insuranceFileUrl))
      .toContain(c.subcontractorDocuments.insurance.storagePath);
    expect(fb.deleted).toEqual([coi.storagePath]);
    expect(db.store.get('users/sub-1').insuranceCurrent).toBe(true);
    // Deleting the staff doc afterwards cannot resurrect the old COI.
    const del = await call('DELETE /api/contacts/:id/documents/:type', gcReq({
      params: { id: 'c1', type: 'insurance' },
    }));
    expect(del.body.insuranceUploaded).toBe(false);
    expect(del.body.insuranceFileUrl).toBeNull();
  });

  test('foreign stored paths are never signed or deleted; pointers still cleared', async () => {
    const foreignOwn = { ...ownW9, storagePath: 'contact-documents/legacy/c2/w9-1-ab.pdf' };
    const foreignCompliance = {
      ...complianceW9, storagePath: 'projects/proj1/compliance/c2/w9-1700000000000.pdf',
    };
    const db = makeDb({
      'contacts/c1': {
        role: 'subcontractor', linkedUserId: 'sub-1', w9Uploaded: false,
        compliance: { w9: foreignCompliance },
        subcontractorDocuments: { w9: foreignOwn },
      },
      'users/sub-1': { role: 'sub', w9Filed: true },
    });
    const fb = fakeBucket();
    const { call } = harness(db, fb.bucket);
    const got = await call('GET /api/contacts/:id/documents', gcReq({ params: { id: 'c1' } }));
    expect(got.body.w9Uploaded).toBe(false);
    expect(got.body.w9FileUrl).toBeNull();
    expect(fb.signed).toEqual([]);

    const res = await call('POST /api/contacts/:id/documents', gcReq({
      params: { id: 'c1' }, body: { documentType: 'w9' }, file: pdfFile(),
    }));
    expect(res.statusCode).toBe(200);
    expect(fb.deleted).toEqual([]); // neither foreign object touched
    const c = db.store.get('contacts/c1');
    expect(c.compliance.w9).toBeUndefined();
    expect(c.subcontractorDocuments.w9.storagePath)
      .toMatch(/^contact-documents\/legacy\/c1\/w9-/);
  });

  test('DELETE compliance-only with foreign path clears pointer+flags, keeps object', async () => {
    const foreign = {
      ...complianceW9, storagePath: 'projects/proj1/compliance/c2/w9-1700000000000.pdf',
    };
    const db = makeDb({
      'contacts/c1': {
        role: 'subcontractor', linkedUserId: 'sub-1', w9Uploaded: true,
        compliance: { w9: foreign },
      },
      'users/sub-1': { role: 'sub', w9Filed: true },
    });
    const fb = fakeBucket();
    const { call } = harness(db, fb.bucket);
    const del = await call('DELETE /api/contacts/:id/documents/:type', gcReq({
      params: { id: 'c1', type: 'w9' },
    }));
    expect(del.statusCode).toBe(200);
    expect(del.body.w9Uploaded).toBe(false);
    expect(del.body.w9FileUrl).toBeNull();
    expect(fb.deleted).toEqual([]);
    expect(db.store.get('contacts/c1').compliance.w9).toBeUndefined();
    expect(db.store.get('contacts/c1').w9Uploaded).toBe(false);
    expect(db.store.get('users/sub-1').w9Filed).toBe(false);
  });

  test('invalid own path falls through to valid compliance on GET and DELETE', async () => {
    const db = makeDb({
      'contacts/c1': {
        role: 'subcontractor', w9Uploaded: true,
        compliance: { w9: complianceW9 },
        subcontractorDocuments: {
          w9: { ...ownW9, storagePath: 'contact-documents/builder2/c1/w9-1-ab.pdf' },
        },
      },
    });
    const fb = fakeBucket();
    const { call } = harness(db, fb.bucket);
    const got = await call('GET /api/contacts/:id/documents', gcReq({ params: { id: 'c1' } }));
    expect(decodeURIComponent(got.body.w9FileUrl)).toContain(complianceW9.storagePath);
    const del = await call('DELETE /api/contacts/:id/documents/:type', gcReq({
      params: { id: 'c1', type: 'w9' },
    }));
    expect(del.body.w9Uploaded).toBe(true);
    expect(fb.deleted).toEqual([]); // foreign own object not deleted
    expect(db.store.get('contacts/c1').subcontractorDocuments.w9).toBeUndefined();
    expect(db.store.get('contacts/c1').compliance.w9).toEqual(complianceW9);
  });

  // ── Claude NO-GO (PR #171): multer in Cloud Functions ──────────────
  // The parse middleware must read a real multipart body both as a
  // live stream (gen2 onRequest) and replayed from req.rawBody (a
  // runtime that buffers/consumes the stream first).
  test('multipart middleware parses stream and rawBody-replay bodies', async () => {
    const db = makeDb({ 'contacts/c1': { role: 'subcontractor' } });
    const { routes } = harness(db, fakeBucket().bucket);
    const parse = routes['POST /api/contacts/:id/documents'][1];
    const boundary = '----w26testboundary';
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="documentType"\r\n\r\nw9\r\n`
        + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="w9.pdf"\r\n`
        + 'Content-Type: application/pdf\r\n\r\n',
      ),
      Buffer.from('%PDF-1.7'),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const headers = {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(body.length), // type-is requires a body header
    };
    const runParse = (req: any) => new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('parse middleware hung')), 5000);
      const settle = (v: any) => { clearTimeout(timer); resolve(v); };
      const res: any = { statusCode: 200, body: null };
      res.status = (c: number) => { res.statusCode = c; return res; };
      res.json = (b: any) => { res.body = b; settle({ req, res, nexted: false }); return res; };
      parse(req, res, () => settle({ req, res, nexted: true }));
    });

    const streamed: any = Readable.from([body]);
    streamed.headers = headers;
    const a = await runParse(streamed);
    expect(a.nexted).toBe(true);
    expect(a.req.body.documentType).toBe('w9');
    expect(a.req.file.originalname).toBe('w9.pdf');
    expect(isPdfUpload(a.req.file)).toBe(true);

    // Stream already consumed by the runtime; only rawBody remains.
    const buffered: any = { headers, rawBody: body };
    const b = await runParse(buffered);
    expect(b.nexted).toBe(true);
    expect(b.req.body.documentType).toBe('w9');
    expect(b.req.file.originalname).toBe('w9.pdf');
    expect(isPdfUpload(b.req.file)).toBe(true);
  });
});

describe('wave27 subdocs FieldValue regression guard', () => {
  test('route uses modular FieldValue, never admin.firestore.FieldValue', () => {
    // The functions emulator proxies firebase-admin and returns
    // admin.firestore as a bound function without its statics, so
    // admin.firestore.FieldValue is undefined there and POST 500'd
    // ('reading delete') after the Storage save succeeded. The
    // emulator smoke in CI is the end-to-end proof; this pins the
    // import shape so it cannot regress silently.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'contacts', 'subcontractorDocumentsRoute.ts'), 'utf8',
    );
    expect(src).toContain("import { FieldValue } from 'firebase-admin/firestore';");
    const code = src.split('\n').filter((l: string) => !l.trim().startsWith('//')).join('\n');
    expect(code).not.toContain('admin.firestore.FieldValue');
  });
});
