/**
 * PO acknowledge signer-check regression tests.
 * POST /api/projects/:projectId/purchase-orders/:poId/acknowledge
 * Previously any signed-in user could forge a vendor signature.
 */
import { describe, test, expect, jest } from '@jest/globals';
import { registerPoRoutes } from '../generatePoRoute';

jest.mock('firebase-admin', () => ({
  firestore: { FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' } },
}));
jest.mock('resend', () => ({ Resend: class {} }));

type Handler = (req: any, res: any) => Promise<any>;

function setup(poData: any) {
  const routes = new Map<string, Handler[]>();
  const app: any = {
    get: (p: string, ...h: Handler[]) => routes.set(`GET ${p}`, h),
    post: (p: string, ...h: Handler[]) => routes.set(`POST ${p}`, h),
  };
  let stored = poData ? { ...poData } : null;
  const poRef = {
    get: async () => ({ exists: !!stored, data: () => stored }),
    update: async (u: any) => { stored = { ...stored, ...u }; },
  };
  const db: any = {
    collection: () => ({ doc: () => ({ collection: () => ({ doc: () => poRef }) }) }),
    runTransaction: async (fn: any) => fn({
      get: async () => ({ exists: !!stored, data: () => stored }),
      update: (_ref: any, u: any) => { stored = { ...stored, ...u }; },
    }),
  };
  registerPoRoutes(app, db);
  const handler = routes.get('POST /api/projects/:projectId/purchase-orders/:poId/acknowledge')![0];
  const call = async (req: any) => {
    let code = 200; let payload: any;
    const res: any = {
      status: (c: number) => { code = c; return res; },
      json: (d: any) => { payload = d; return res; },
    };
    await handler({ params: { projectId: 'p1', poId: 'po1' }, body: {}, ...req }, res);
    return { code, payload, stored };
  };
  return { call };
}

const PO = {
  poNumber: 'PO-1', status: 'sent', vendorId: 'contact-9',
  vendorName: 'Acme Framing', vendorEmail: 'acme@test.local',
};

describe('PO acknowledge signer check', () => {
  test('unrelated signed-in user cannot forge signature (403, unchanged)', async () => {
    const { call } = setup(PO);
    const r = await call({
      user: { uid: 'attacker', email: 'evil@test.local', email_verified: true },
      userProfile: { role: 'sub', name: 'Evil' },
      body: { signerName: 'Acme Framing', signerEmail: 'acme@test.local' },
    });
    expect(r.code).toBe(403);
    expect(r.stored.status).toBe('sent');
  });

  test('vendor by verified email signs; identity from token, not body', async () => {
    const { call } = setup(PO);
    const r = await call({
      user: { uid: 'u-acme', email: 'Acme@Test.Local', email_verified: true },
      userProfile: { role: 'sub', name: 'Real Acme' },
      body: { signerName: 'Forged Name', signerEmail: 'forged@test.local' },
    });
    expect(r.code).toBe(200);
    expect(r.stored.status).toBe('signed');
    expect(r.stored.signedByName).toBe('Real Acme');
    expect(r.stored.signedByEmail).toBe('acme@test.local');
    expect(r.stored.signedOnBehalf).toBe(false);
  });

  test('unverified email match does not sign', async () => {
    const { call } = setup(PO);
    const r = await call({
      user: { uid: 'u2', email: 'acme@test.local', email_verified: false },
      userProfile: { role: 'sub' },
    });
    expect(r.code).toBe(403);
    expect(r.stored.status).toBe('sent');
  });

  test('vendor by uid signs', async () => {
    const { call } = setup({ ...PO, vendorId: 'u-acme' });
    const r = await call({
      user: { uid: 'u-acme', email: 'other@test.local', email_verified: true },
      userProfile: { role: 'sub', name: 'Acme' },
    });
    expect(r.code).toBe(200);
    expect(r.stored.status).toBe('signed');
  });

  test('admin/gc signs on behalf, stamped', async () => {
    const { call } = setup(PO);
    const r = await call({
      user: { uid: 'tyler', email: 'tyler@test.local', email_verified: true },
      userProfile: { role: 'gc', name: 'Tyler' },
    });
    expect(r.code).toBe(200);
    expect(r.stored.signedOnBehalf).toBe(true);
  });

  test('PM/client cannot sign on behalf', async () => {
    const { call } = setup(PO);
    const r = await call({
      user: { uid: 'pm1', email: 'pm@test.local', email_verified: true },
      userProfile: { role: 'projectManager' },
    });
    expect(r.code).toBe(403);
  });

  test('void PO 410, missing PO 404, no uid 401', async () => {
    expect((await setup({ ...PO, status: 'void' }).call({
      user: { uid: 'x', email: 'acme@test.local', email_verified: true }, userProfile: {},
    })).code).toBe(410);
    expect((await setup(null).call({
      user: { uid: 'x' }, userProfile: {},
    })).code).toBe(404);
    expect((await setup(PO).call({ user: {}, userProfile: {} })).code).toBe(401);
  });
});
