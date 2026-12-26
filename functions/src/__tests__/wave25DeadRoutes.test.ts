// Wave 25-B: branding / default-agreement / contact-import endpoints
// (formerly dead routes) + CSV parser. Handler-level with fakes; the
// multer middleware in each chain is skipped by invoking the final
// handler with req.file preset, and the role gate is exercised
// separately through the chain's first middleware.

import { describe, test, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { registerCompanySettingsRoutes } from '../settings/companySettingsRoutes';
import { registerContactImportRoute } from '../contacts/contactImportRoute';
import { parseContactImportCsv, parseCsv } from '../contacts/contactImport';

function fakeDb(opts: { memberships?: any[]; settings?: Record<string, any>; contacts?: any[] } = {}) {
  const settings: Record<string, any> = { ...(opts.settings || {}) };
  const addedContacts: any[] = [];
  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => ({
        get: async () => {
          if (name === 'companySettings') {
            return { exists: id in settings, data: () => settings[id] };
          }
          if (name === 'organizations') return { exists: true, data: () => ({ status: 'active' }) };
          return { exists: false, data: () => undefined };
        },
        set: async (data: any) => { settings[id] = { ...(settings[id] || {}), ...data }; },
      }),
      where: (_f: string, _op: string, uid: string) => ({
        get: async () => ({
          docs: (opts.memberships || [])
            .filter((m) => m.userId === uid)
            .map((m) => ({ id: `${m.orgId}_${m.userId}`, data: () => m })),
        }),
      }),
      select: () => ({
        get: async () => ({
          docs: (opts.contacts || []).map((c, i) => ({ id: `c${i}`, data: () => c })),
        }),
      }),
      add: async (data: any) => { addedContacts.push(data); return { id: `new${addedContacts.length}` }; },
    }),
  };
  return { db, settings, addedContacts };
}

function fakeBucket() {
  const saved: Array<{ path: string; contentType: string }> = [];
  const deleted: string[] = [];
  const bucket = () => ({
    file: (p: string) => ({
      save: async (_buf: any, o: any) => { saved.push({ path: p, contentType: o.contentType }); },
      delete: async () => { deleted.push(p); },
      getSignedUrl: async () => [`https://signed.test/${p}`],
    }),
  });
  return { bucket, saved, deleted };
}

function harness(db: any, bucket?: any) {
  const routes: Record<string, any[]> = {};
  const app: any = {};
  for (const method of ['get', 'post', 'put', 'delete']) {
    app[method] = (p: string, ...handlers: any[]) => { routes[`${method.toUpperCase()} ${p}`] = handlers; };
  }
  registerCompanySettingsRoutes(app, db, { bucket, now: () => 12345 });
  registerContactImportRoute(app, db);
  const call = async (key: string, req: any) => {
    const handlers = routes[key];
    if (!handlers) throw new Error(`route not registered: ${key}`);
    const res: any = { statusCode: 200, body: null };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: any) => { res.body = b; return res; };
    await handlers[handlers.length - 1]({ headers: {}, body: {}, ...req }, res);
    return res;
  };
  const gate = async (key: string, req: any) => {
    const res: any = { statusCode: 200, body: null };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: any) => { res.body = b; return res; };
    let nextCalled = false;
    routes[key][0]({ headers: {}, ...req }, res, () => { nextCalled = true; });
    return { res, nextCalled };
  };
  return { routes, call, gate };
}

const gc = { user: { uid: 'gc1' }, userProfile: { role: 'gc' } };
const pm = { user: { uid: 'pm1' }, userProfile: { role: 'projectManager' } };
const sub = { user: { uid: 'sub1' }, userProfile: { role: 'sub' } };

describe('wave25 branding + default agreement', () => {
  test('all six routes registered; writes are GC/admin gated', async () => {
    const { db } = fakeDb();
    const { routes, gate } = harness(db, fakeBucket().bucket);
    for (const key of [
      'GET /api/branding', 'PUT /api/branding/settings', 'POST /api/branding/logo', 'DELETE /api/branding/logo',
      'GET /api/system-settings/default_subcontractor_agreement',
      'POST /api/system-settings/file-upload',
      'DELETE /api/system-settings/default_subcontractor_agreement',
      'POST /api/contacts/import',
    ]) expect(routes[key]).toBeDefined();
    for (const key of ['PUT /api/branding/settings', 'POST /api/branding/logo', 'DELETE /api/branding/logo',
      'POST /api/system-settings/file-upload',
      'DELETE /api/system-settings/default_subcontractor_agreement',
      'POST /api/contacts/import']) {
      expect((await gate(key, pm)).res.statusCode).toBe(403);
      expect((await gate(key, sub)).res.statusCode).toBe(403);
      expect((await gate(key, gc)).nextCalled).toBe(true);
    }
  });

  test('branding GET is honest null with no logo; upload stores path, GET signs it, delete clears', async () => {
    const { db, settings } = fakeDb();
    const fb = fakeBucket();
    const { call } = harness(db, fb.bucket);
    let res = await call('GET /api/branding', gc);
    expect(res.body.logoUrl).toBeNull();

    res = await call('POST /api/branding/logo', {
      ...gc, file: { buffer: Buffer.from('x'), mimetype: 'image/png', originalname: 'logo.png' },
    });
    expect(res.statusCode).toBe(200);
    expect(fb.saved[0].path).toBe('company-settings/legacy/logo-12345.png');
    expect(settings.legacy.logoPath).toBe('company-settings/legacy/logo-12345.png');

    res = await call('GET /api/branding', sub); // any signed-in role reads
    expect(res.body.logoUrl).toBe('https://signed.test/company-settings/legacy/logo-12345.png');

    res = await call('POST /api/branding/logo', {
      ...gc, file: { buffer: Buffer.from('x'), mimetype: 'application/pdf', originalname: 'x.pdf' },
    });
    expect(res.statusCode).toBe(400);

    res = await call('DELETE /api/branding/logo', gc);
    expect(res.body.logoUrl).toBeNull();
    expect(settings.legacy.logoPath).toBeNull();
    expect(fb.deleted).toContain('company-settings/legacy/logo-12345.png');
  });

  test('setup branding is org-scoped, validated, and never inherits legacy for Builder 2', async () => {
    const memberships = [
      { orgId: 'orgA', userId: 'gcA', role: 'gc', status: 'active' },
      { orgId: 'orgB', userId: 'gcB', role: 'gc', status: 'active' },
      { orgId: 'orgB', userId: 'clientB', role: 'client', status: 'active' },
    ];
    const { db, settings } = fakeDb({ memberships, settings: { legacy: { companyName: 'Skyeline Homes', primaryColor: '#111111' } } });
    const { call } = harness(db, fakeBucket().bucket);
    let res = await call('PUT /api/branding/settings', { user:{uid:'gcB'}, userProfile:{role:'gc'}, body:{ companyName:'Builder B', primaryColor:'#123456', clientWelcome:'Welcome B', setupComplete:true } });
    expect(res.statusCode).toBe(200); expect(settings.orgB).toMatchObject({ orgId:'orgB', companyName:'Builder B', setupComplete:true });
    res = await call('GET /api/branding', { user:{uid:'gcA'}, userProfile:{role:'gc'} });
    expect(res.body.companyName).toBe('Your Company'); expect(res.body.primaryColor).toBe('#C9A96E');
    res = await call('GET /api/branding', { user:{uid:'gcB'}, userProfile:{role:'gc'} });
    expect(res.body).toMatchObject({ companyName:'Builder B', primaryColor:'#123456', clientWelcome:'Welcome B' });
    res = await call('PUT /api/branding/settings', { user:{uid:'gcB'}, userProfile:{role:'gc'}, headers:{'x-org-id':'orgA'}, body:{companyName:'Forged'} });
    expect(res.statusCode).toBe(403); expect(settings.orgA).toBeUndefined();
    res = await call('PUT /api/branding/settings', { user:{uid:'clientB'}, userProfile:{role:'gc'}, body:{companyName:'Nope'} });
    expect(res.statusCode).toBe(403);
    res = await call('PUT /api/branding/settings', { ...gc, body:{ primaryColor:'red;evil' } });
    expect(res.statusCode).toBe(400);
    res = await call('PUT /api/branding/settings', { ...gc, body:{ orgId:'orgB' } });
    expect(res.statusCode).toBe(400);
  });

  test('default agreement: null when unset, PDF-only, known settingKey only, sub can read', async () => {
    const { db, settings } = fakeDb();
    const fb = fakeBucket();
    const { call } = harness(db, fb.bucket);
    let res = await call('GET /api/system-settings/default_subcontractor_agreement', sub);
    expect(res.body.settingValue).toBeNull();

    res = await call('POST /api/system-settings/file-upload', {
      ...gc,
      body: { settingKey: 'something_else' },
      file: { buffer: Buffer.from('x'), mimetype: 'application/pdf', originalname: 'a.pdf' },
    });
    expect(res.statusCode).toBe(400);

    res = await call('POST /api/system-settings/file-upload', {
      ...gc,
      body: { settingKey: 'default_subcontractor_agreement' },
      file: { buffer: Buffer.from('x'), mimetype: 'image/png', originalname: 'a.png' },
    });
    expect(res.statusCode).toBe(400);

    res = await call('POST /api/system-settings/file-upload', {
      ...gc,
      body: { settingKey: 'default_subcontractor_agreement' },
      file: { buffer: Buffer.from('x'), mimetype: 'application/pdf', originalname: 'a.pdf' },
    });
    expect(res.statusCode).toBe(200);
    expect(settings.legacy.defaultAgreementPath).toBe('company-settings/legacy/default-agreement-12345.pdf');

    res = await call('GET /api/system-settings/default_subcontractor_agreement', sub);
    expect(res.body.settingValue).toContain('default-agreement-12345.pdf');

    res = await call('DELETE /api/system-settings/default_subcontractor_agreement', gc);
    expect(res.body.settingValue).toBeNull();
  });

  test('org scope: other org never reads legacy settings; legacy org dual-reads', async () => {
    const memberships = [
      { orgId: 'orgB', userId: 'gcB', role: 'gc', status: 'active' },
      { orgId: 'skyeline', userId: 'gcS', role: 'gc', status: 'active' },
    ];
    const { db } = fakeDb({
      memberships,
      settings: { legacy: { logoPath: 'company-settings/legacy/logo-1.png' } },
    });
    const { call } = harness(db, fakeBucket().bucket);
    let res = await call('GET /api/branding', { user: { uid: 'gcB' }, userProfile: { role: 'gc' } });
    expect(res.body.logoUrl).toBeNull();
    res = await call('GET /api/branding', { user: { uid: 'gcS' }, userProfile: { role: 'gc' } });
    expect(res.body.logoUrl).toContain('logo-1.png');
    res = await call('PUT /api/branding/settings', { user:{uid:'gcS'}, userProfile:{role:'gc'}, body:{companyName:'Skyeline Homes', setupComplete:true} });
    expect(res.statusCode).toBe(200); expect(res.body.branding.logoUrl).toContain('logo-1.png');
    // Forged org selection is a hard deny.
    res = await call('GET /api/branding', {
      user: { uid: 'gcB' }, userProfile: { role: 'gc' }, headers: { 'x-org-id': 'skyeline' },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('wave25 contact import', () => {
  test('parser: quoted commas, aliases, role validation, row errors', () => {
    expect(parseCsv('a,"b,c"\r\n1,"x""y"')).toEqual([['a', 'b,c'], ['1', 'x"y']]);
    const parsed = parseContactImportCsv([
      'Name,Email,Phone,Company,Role,Trade',
      '"Smith, Sam",SAM@x.com,555,Acme,subcontractor,Electrical; Plumbing',
      'Bad Email,not-an-email,,,,client,',
      'No Role,,,,wizard,',
      ',,,,,',
    ].join('\n'));
    expect(parsed.contacts).toHaveLength(1);
    expect(parsed.contacts[0]).toMatchObject({
      name: 'Smith, Sam', email: 'sam@x.com', role: 'subcontractor',
      trades: ['Electrical', 'Plumbing'],
    });
    expect(parsed.errors.map((e) => e.line)).toEqual([3, 4]);
    expect(parseContactImportCsv('email\na@b.com').errors[0].error).toContain('name column');
    expect(parseContactImportCsv('').errors[0].error).toContain('empty');
  });

  test('route: creates, skips existing + in-file duplicates, rejects xlsx', async () => {
    const { db, addedContacts } = fakeDb({ contacts: [{ email: 'taken@x.com' }] });
    const { call } = harness(db, fakeBucket().bucket);
    const csv = [
      'name,email,role',
      'New One,new@x.com,client',
      'Taken,taken@x.com,client',
      'Dupe,new@x.com,client',
      'No Email,,vendor',
    ].join('\n');
    let res = await call('POST /api/contacts/import', {
      ...gc, file: { buffer: Buffer.from(csv), mimetype: 'text/csv', originalname: 'c.csv' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ created: 2, skippedDuplicates: 2 });
    expect(addedContacts.map((c) => c.name)).toEqual(['New One', 'No Email']);
    expect(addedContacts[0].importedBy).toBe('gc1');

    res = await call('POST /api/contacts/import', {
      ...gc, file: { buffer: Buffer.from('x'), mimetype: 'application/vnd.ms-excel', originalname: 'c.xlsx' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toContain('CSV');
  });
});

describe('wave25 wiring ratchet', () => {
  test('index registers the routes and drops the fabricated logo path', () => {
    const idx = fs.readFileSync(path.join(__dirname, '../index.ts'), 'utf8');
    expect(idx).toContain('registerCompanySettingsRoutes(app, db)');
    expect(idx).toContain('registerContactImportRoute(app, db)');
    expect(idx).not.toContain('/assets/skyeline-logo.png');
  });
});
