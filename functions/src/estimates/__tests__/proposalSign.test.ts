/**
 * Proposal e-sign (feat/70-ai): staff mint a single-use hashed-token link
 * for a sent estimate; client types their signature + consent; audit
 * stamp binds signer, time, IP/UA, and the proposal content hash.
 */
import { describe, test, expect, jest } from '@jest/globals';
import {
  registerProposalSignStaffRoutes, registerProposalSignPublicRoutes,
  hashSignToken, proposalContentHash,
} from '../proposalSignRoutes';

jest.mock('firebase-admin', () => ({
  firestore: Object.assign(() => (globalThis as any).__fakeDb, {
    FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
    Timestamp: {
      now: () => ({ toMillis: () => Date.now() }),
      fromMillis: (ms: number) => ({ toMillis: () => ms }),
    },
  }),
}));

function makeDb(seed: Record<string, any> = {}) {
  const store = new Map<string, any>(Object.entries(seed));
  let auto = 0;
  const docRef = (path: string): any => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return { id: path.split('/').pop(), exists: data !== undefined, data: () => data, ref: docRef(path) };
    },
    set: async (data: any) => { store.set(path, { ...data }); },
    update: async (data: any) => { store.set(path, { ...(store.get(path) || {}), ...data }); },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const collectionRef = (path: string): any => {
    const query = (filters: Array<[string, any]>): any => ({
      where: (f: string, _op: string, v: any) => query([...filters, [f, v]]),
      get: async () => {
        const docs = Array.from(store.entries())
          .filter(([p]) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/'))
          .filter(([, d]) => filters.every(([f, v]) => d?.[f] === v))
          .map(([p, d]) => ({ id: p.split('/').pop() as string, exists: true, data: () => d, ref: docRef(p) }));
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    });
    return {
      doc: (id?: string) => docRef(`${path}/${id || `auto-${++auto}`}`),
      where: (f: string, _op: string, v: any) => query([[f, v]]),
      get: () => query([]).get(),
    };
  };
  return {
    store,
    collection: (name: string) => collectionRef(name),
    runTransaction: async (fn: (tx: any) => Promise<any>) => fn({
      get: async (ref: any) => ref.get(),
      set: async (ref: any, data: any) => ref.set(data),
      update: async (ref: any, data: any) => ref.update(data),
    }),
  };
}

const ESTIMATE = {
  title: 'Gardanier Proposal', projectId: 'p1', totalAmount: 2740674.8,
  status: 'sent',
  lineItems: [{ description: 'Framing', total: 100000, subCost: 80000 }],
};

function setup(seed: Record<string, any> = {}, role = 'gc') {
  const db = makeDb({
    'users/tyler-1': { role },
    'projects/p1': { name: 'Gardanier Residence' },
    'estimates/est-1': { ...ESTIMATE },
    ...seed,
  });
  (globalThis as any).__fakeDb = db;
  const routes = new Map<string, any[]>();
  const register = (m: string) => (path: string, ...h: any[]) => routes.set(`${m} ${path}`, h);
  const app: any = { get: register('GET'), post: register('POST') };
  registerProposalSignStaffRoutes(app, db as any);
  registerProposalSignPublicRoutes(app, db as any);
  const invoke = async (method: string, path: string, body: any = {}, params: any = {}) => {
    let statusCode = 200; let payload: any;
    const res: any = { status: (c: number) => { statusCode = c; return res; }, json: (d: any) => { payload = d; return res; } };
    for (const h of routes.get(`${method} ${path}`)!) {
      let advanced = false;
      await h({
        user: { uid: 'tyler-1' }, userProfile: { role }, params, body, query: {},
        headers: { 'user-agent': 'TestBrowser/1.0' }, ip: '203.0.113.9',
      }, res, () => { advanced = true; });
      if (!advanced) break;
    }
    return { statusCode, payload };
  };
  const issue = async (body: any = {}) => {
    const r = await invoke('POST', '/api/estimates/:id/sign-link',
      { recipientName: 'Steve Gardanier', recipientEmail: 'steve@example.com', ...body },
      { id: 'est-1' });
    const token = r.payload?.signUrl?.split('/sign/')[1];
    return { ...r, token };
  };
  return { db, invoke, issue };
}

describe('issue sign link', () => {
  test('sent estimate → link; raw token never stored, only its hash', async () => {
    const { db, issue } = setup();
    const r = await issue();
    expect(r.statusCode).toBe(201);
    // Canonical client page (client/src/pages/ProposalSign.tsx).
    expect(r.payload.signUrl).toContain('/proposals/sign/');
    expect(r.token.length).toBeGreaterThanOrEqual(32);
    const keys = Array.from(db.store.keys());
    expect(keys.some((k) => k.includes(r.token))).toBe(false);
    expect(db.store.has(`proposalSignTokens/${hashSignToken(r.token)}`)).toBe(true);
    const tok = db.store.get(`proposalSignTokens/${hashSignToken(r.token)}`);
    expect(tok.status).toBe('pending');
    expect(tok.contentHash).toBe(proposalContentHash(ESTIMATE));
  });

  test('draft estimate → 409; non-staff → 403', async () => {
    const draft = setup({ 'estimates/est-1': { ...ESTIMATE, status: 'draft' } });
    expect((await draft.issue()).statusCode).toBe(409);
    const client = setup({}, 'client');
    expect((await client.issue()).statusCode).toBe(403);
  });

  test('reissue revokes the prior link', async () => {
    const { invoke, issue } = setup();
    const first = await issue();
    const second = await issue();
    expect(second.token).not.toBe(first.token);
    const oldView = await invoke('GET', '/api/proposals/sign/:token', {}, { token: first.token });
    expect(oldView.statusCode).toBe(410);
    const newView = await invoke('GET', '/api/proposals/sign/:token', {}, { token: second.token });
    expect(newView.statusCode).toBe(200);
  });
});

describe('public view + sign', () => {
  test('view is minimal (no line internals); sign accepts + audit-stamps; replay 409', async () => {
    const { db, invoke, issue } = setup();
    const { token } = await issue();
    const view = await invoke('GET', '/api/proposals/sign/:token', {}, { token });
    expect(view.payload.proposal).toMatchObject({
      title: 'Gardanier Proposal', projectName: 'Gardanier Residence',
      totalAmount: 2740674.8, recipientName: 'Steve Gardanier',
    });
    expect(JSON.stringify(view.payload)).not.toContain('subCost');

    const sign = await invoke('POST', '/api/proposals/sign/:token', {
      typedSignature: 'Steve Gardanier', signerName: 'Steve Gardanier',
      signerEmail: 'steve@example.com', consent: true,
    }, { token });
    expect(sign.statusCode).toBe(200);
    expect(sign.payload.status).toBe('accepted');
    const est = db.store.get('estimates/est-1');
    expect(est.status).toBe('accepted');
    expect(est.signature).toMatchObject({
      typedSignature: 'Steve Gardanier', signerName: 'Steve Gardanier',
      ip: '203.0.113.9', userAgent: 'TestBrowser/1.0',
      contentHash: proposalContentHash(ESTIMATE), method: 'typed_signature_link',
    });
    const auditRows = Array.from(db.store.keys())
      .filter((k) => k.startsWith('estimates/est-1/estimateSignatures/'));
    expect(auditRows).toHaveLength(1);

    const replay = await invoke('POST', '/api/proposals/sign/:token', {
      typedSignature: 'Steve Gardanier', consent: true,
    }, { token });
    expect(replay.statusCode).toBe(409);
  });

  test('consent required; typed signature must match signer name', async () => {
    const { invoke, issue } = setup();
    const { token } = await issue();
    const noConsent = await invoke('POST', '/api/proposals/sign/:token',
      { typedSignature: 'Steve Gardanier' }, { token });
    expect(noConsent.statusCode).toBe(400);
    const mismatch = await invoke('POST', '/api/proposals/sign/:token',
      { typedSignature: 'S G', signerName: 'Steve Gardanier', consent: true }, { token });
    expect(mismatch.statusCode).toBe(400);
  });

  test('expired / unknown / malformed tokens fail closed', async () => {
    const expiredToken = 'x'.repeat(43);
    const { invoke } = setup({
      [`proposalSignTokens/${hashSignToken(expiredToken)}`]: {
        estimateId: 'est-1', status: 'pending',
        contentHash: proposalContentHash(ESTIMATE),
        expiresAt: { toMillis: () => Date.now() - 1000 },
      },
    });
    expect((await invoke('GET', '/api/proposals/sign/:token', {}, { token: expiredToken })).statusCode).toBe(410);
    expect((await invoke('GET', '/api/proposals/sign/:token', {}, { token: 'y'.repeat(43) })).statusCode).toBe(404);
    expect((await invoke('GET', '/api/proposals/sign/:token', {}, { token: 'short' })).statusCode).toBe(400);
  });

  test('proposal changed after issue → sign fails closed 409', async () => {
    const { db, invoke, issue } = setup();
    const { token } = await issue();
    db.store.set('estimates/est-1', { ...ESTIMATE, totalAmount: 999 });
    const sign = await invoke('POST', '/api/proposals/sign/:token',
      { typedSignature: 'Steve Gardanier', consent: true }, { token });
    expect(sign.statusCode).toBe(409);
    expect(db.store.get('estimates/est-1').status).toBe('sent');
  });
});
