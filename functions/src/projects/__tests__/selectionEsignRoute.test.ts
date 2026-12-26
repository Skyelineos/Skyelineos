/**
 * Grouped selection proposal e-sign — route-level tests against an
 * in-memory fake Firestore (serialized transactions), driving the real
 * requireRole + requireProjectAccess chain. No emulator, no network.
 *
 * RUN: ./node_modules/.bin/jest --config functions/jest.config.cjs \
 *        functions/src/projects/__tests__/selectionEsignRoute.test.ts --runInBand
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import {
  registerSelectionEsignRoutes,
  validateSignature,
  sanitizeProposalForClient,
  canonicalJson,
  sha256Hex,
  ESIGN_CONSENT_VERSION,
  ESIGN_CONSENT_TEXT,
} from '../selectionEsignRoute';

jest.mock('firebase-admin', () => {
  const firestoreFn: any = () => (globalThis as any).__fakeDb;
  firestoreFn.FieldValue = {
    serverTimestamp: () => 'SERVER_TIMESTAMP',
    delete: () => '__DELETE__',
  };
  firestoreFn.FieldPath = { documentId: () => '__name__' };
  return { firestore: firestoreFn, auth: () => ({}), messaging: () => ({ send: async () => 'noop' }) };
});

// --- Fake Firestore ---------------------------------------------------------
function makeFakeDb(seed: Record<string, any>) {
  const store = new Map<string, any>(Object.entries(seed));
  const docRef = (path: string): any => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return { id: path.split('/').pop() as string, exists: data !== undefined, data: () => data, ref: docRef(path) };
    },
    set: async (data: any, opts?: any) => {
      store.set(path, opts?.merge ? { ...(store.get(path) || {}), ...data } : { ...data });
    },
    update: async (data: any) => {
      if (!store.has(path)) throw new Error(`fake db: update on missing doc ${path}`);
      store.set(path, { ...store.get(path), ...data });
    },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const queryRef = (path: string, filters: Array<{ field: string; value: any }>): any => {
    const q: any = {
      where: (field: string, _op: string, value: any) => queryRef(path, [...filters, { field, value }]),
      orderBy: () => q,
      limit: () => q,
      get: async () => {
        const docs: any[] = [];
        for (const [key, data] of store.entries()) {
          if (!key.startsWith(`${path}/`) || key.slice(path.length + 1).includes('/')) continue;
          if (!filters.every((f) => data?.[f.field] === f.value)) continue;
          docs.push({ id: key.split('/').pop() as string, data: () => data, ref: docRef(key) });
        }
        return { docs, empty: docs.length === 0, size: docs.length, forEach: (cb: any) => docs.forEach(cb) };
      },
    };
    return q;
  };
  const collectionRef = (path: string): any => ({
    ...queryRef(path, []),
    doc: (id: string) => docRef(`${path}/${id}`),
  });
  let lock: Promise<unknown> = Promise.resolve();
  const runTransaction = (fn: (tx: any) => Promise<any>) => {
    const run = lock.then(async () => {
      const writes: Array<() => void> = [];
      // Enforce real Firestore ordering: all reads before all writes.
      let wrote = false;
      const tx = {
        get: async (ref: any) => {
          if (wrote) throw new Error('Firestore transactions require all reads to be executed before all writes');
          return ref.get();
        },
        set: (ref: any, data: any, opts?: any) => {
          wrote = true;
          writes.push(() => store.set(ref.path, opts?.merge ? { ...(store.get(ref.path) || {}), ...data } : { ...data }));
        },
        update: (ref: any, data: any) => {
          wrote = true;
          if (!store.has(ref.path)) throw new Error(`fake db: tx.update on missing doc ${ref.path}`);
          writes.push(() => store.set(ref.path, { ...store.get(ref.path), ...data }));
        },
        create: (ref: any, data: any) => {
          wrote = true;
          if (store.has(ref.path)) throw new Error('ALREADY_EXISTS');
          writes.push(() => store.set(ref.path, { ...data }));
        },
      };
      const out = await fn(tx);
      writes.forEach((w) => w());
      return out;
    });
    lock = run.catch(() => undefined);
    return run;
  };
  return { store, collection: (name: string) => collectionRef(name), doc: (path: string) => docRef(path), runTransaction };
}

// --- Identities / seed ------------------------------------------------------
const UID = {
  gc: 'u-gc', pm: 'u-pm', designer: 'u-designer', designerB: 'u-designer-b',
  client: 'u-client', spouse: 'u-spouse', clientB: 'u-client-b', sub: 'u-sub',
} as const;
type Who = keyof typeof UID;
const ROLE: Record<Who, string> = {
  gc: 'gc', pm: 'projectManager', designer: 'designer', designerB: 'designer',
  client: 'client', spouse: 'client', clientB: 'client', sub: 'sub',
};

function seed() {
  const s: Record<string, any> = {};
  for (const who of Object.keys(UID) as Who[]) {
    s[`users/${UID[who]}`] = { role: ROLE[who], name: `Name ${who}` };
  }
  s[`users/${UID.client}`].linkedContactId = 'contact-client';
  s[`users/${UID.spouse}`].linkedContactId = 'contact-spouse';
  s[`users/${UID.clientB}`].linkedContactId = 'contact-client-b';
  s['projects/projA'] = {
    name: 'Gardanier', assignedUserIds: [UID.pm, UID.designer, UID.sub],
    assignedDesignerId: UID.designer, clientIds: ['contact-client', 'contact-spouse'],
  };
  s['projects/projB'] = { name: 'Other', assignedUserIds: [UID.designerB], clientIds: ['contact-client-b'] };
  s['contacts/contact-client'] = { linkedUserId: UID.client };
  s['contacts/contact-spouse'] = { linkedUserId: UID.spouse };
  s['contacts/contact-client-b'] = { linkedUserId: UID.clientB };
  const itemsSel = (extra: Record<string, any>) => ({
    room: 'Kitchen', category: 'Tile', allowanceAmount: 5000,
    clientApprovalStatus: 'Checking w/ Client', status: 'pending_approval',
    locked: false, purchaseAuthorization: 'not_authorized',
    items: [{ id: 'i1', productName: 'Marble tile', status: 'proposed', totalCost: 3000 }],
    ...extra,
  });
  s['projects/projA/selections/sel1'] = itemsSel({});
  s['projects/projA/selections/sel2'] = itemsSel({
    category: 'Paint',
    items: [{ id: 'i2', productName: 'Eggshell', status: 'proposed', totalCost: 1000 }],
  });
  s['projects/projA/selections/sel3'] = itemsSel({
    category: 'Lighting',
    items: [{ id: 'i3', productName: 'Pendant', status: 'proposed', totalCost: 2000 }],
  });
  s['projects/projA/selections/selOver'] = itemsSel({
    allowanceAmount: 1000,
    items: [{ id: 'i9', productName: 'Gold faucet', status: 'proposed', totalCost: 9000 }],
  });
  s['projects/projA/selections/selLocked'] = itemsSel({ locked: true });
  s['projects/projA/selections/selOrdered'] = itemsSel({ pipelineStatus: 'ordered' });
  s['projects/projA/selections/selNotAwaiting'] = itemsSel({ clientApprovalStatus: 'Checking w/ Builder' });
  s['projects/projA/selections/selLegacyApproved'] = itemsSel({
    clientApprovalStatus: 'Approved', status: 'approved',
  });
  s['projects/projA/selections/selOptions'] = {
    room: 'Bath', category: 'Vanity', allowanceAmount: 5000,
    status: 'pending_approval', locked: false,
    options: [
      { id: 'optA', name: 'Oak', totalCost: 4000 },
      { id: 'optB', name: 'Walnut', totalCost: 6000 },
    ],
  };
  return s;
}

let db: ReturnType<typeof makeFakeDb>;
beforeEach(() => {
  db = makeFakeDb(seed());
  (globalThis as any).__fakeDb = db;
});

// --- Fake Express -----------------------------------------------------------
type Handler = (req: any, res: any, next: any) => any;
function makeApp() {
  const routes = new Map<string, Handler[]>();
  const reg = (m: string) => (path: string, ...handlers: Handler[]) => { routes.set(`${m} ${path}`, handlers); };
  const app: any = { routes, get: reg('GET'), post: reg('POST') };
  registerSelectionEsignRoutes(app, db as any);
  return app;
}
function makeReq(who: Who | 'anon', opts: { body?: any; params?: any; headers?: any; ip?: string } = {}): any {
  const req: any = {
    params: { projectId: 'projA', ...(opts.params || {}) },
    body: opts.body ?? {},
    query: {},
    headers: { 'user-agent': 'TestBrowser/1.0', ...(opts.headers || {}) },
    ip: opts.ip ?? '203.0.113.7',
  };
  if (who !== 'anon') {
    req.user = { uid: UID[who], email: `${who}@test.local` };
    req.userProfile = { role: ROLE[who], name: `Name ${who}`, email: `${who}@test.local` };
  }
  return req;
}
async function call(app: any, key: string, req: any) {
  const handlers = app.routes.get(key);
  if (!handlers) throw new Error(`route not registered: ${key}`);
  let status = 200;
  let body: any;
  const res: any = {
    status(c: number) { status = c; return res; },
    json(b: any) { body = b; return res; },
  };
  const pending: Promise<unknown>[] = [];
  let i = 0;
  const next = (): Promise<void> => {
    const h = handlers[i++];
    if (!h) return Promise.resolve();
    const p = Promise.resolve(h(req, res, next));
    pending.push(p);
    return p.then(() => undefined);
  };
  next();
  for (let settled = 0; settled < pending.length; settled++) await pending[settled];
  return { status, body };
}
const CREATE = 'POST /api/projects/:projectId/selection-proposals';
const LIST = 'GET /api/projects/:projectId/selection-proposals';
const GET = 'GET /api/projects/:projectId/selection-proposals/:proposalId';
const DECIDE = 'POST /api/projects/:projectId/selection-proposals/:proposalId/decision';
const REVOKE = 'POST /api/projects/:projectId/selection-proposals/:proposalId/revoke';
const REISSUE = 'POST /api/projects/:projectId/selection-proposals/:proposalId/reissue';

async function createProposal(app: any, items: any[], who: Who = 'designer', extra: any = {}) {
  return call(app, CREATE, makeReq(who, { body: { title: 'Kitchen selections', items, ...extra } }));
}
const signedApprove = (extra: any = {}) => ({
  decision: 'approve',
  consent: true,
  intentAcknowledged: true,
  consentVersion: ESIGN_CONSENT_VERSION,
  signature: { type: 'typed', typedName: 'Name client' },
  idempotencyKey: 'dec-key-0001',
  ...extra,
});
const auditDocs = (proposalId: string) =>
  [...db.store.entries()].filter(([k]) => k.startsWith(`projects/projA/selectionProposals/${proposalId}/audit/`));
const sel = (id: string) => db.store.get(`projects/projA/selections/${id}`);

// --- Tests ------------------------------------------------------------------
describe('create: authz + guards', () => {
  test('designer/pm/gc assigned create; client/sub/other-project designer cannot', async () => {
    const app = makeApp();
    expect((await createProposal(app, [{ selectionId: 'sel1' }], 'designer')).status).toBe(201);
    expect((await createProposal(app, [{ selectionId: 'sel2' }], 'pm')).status).toBe(201);
    expect((await createProposal(app, [{ selectionId: 'sel3' }], 'gc')).status).toBe(201);
    expect((await createProposal(app, [{ selectionId: 'sel1' }], 'client')).status).toBe(403);
    expect((await createProposal(app, [{ selectionId: 'sel1' }], 'sub')).status).toBe(403);
    // designerB is not assigned to projA
    expect((await createProposal(app, [{ selectionId: 'sel1' }], 'designerB')).status).toBe(403);
    expect((await call(app, CREATE, makeReq('anon', { body: { items: [{ selectionId: 'sel1' }] } }))).status).toBe(401);
  });

  test('overage fails closed to single approve; nothing created, no CO', async () => {
    const app = makeApp();
    const out = await createProposal(app, [{ selectionId: 'sel1' }, { selectionId: 'selOver' }]);
    expect(out.status).toBe(409);
    expect(out.body.code).toBe('OVERAGE_REQUIRES_SINGLE_APPROVE');
    expect(out.body.blocked).toEqual([
      { selectionId: 'selOver', code: 'OVERAGE_REQUIRES_SINGLE_APPROVE', overageAmount: 8000 },
    ]);
    expect([...db.store.keys()].filter((k) => k.includes('selectionProposals'))).toHaveLength(0);
    expect([...db.store.keys()].filter((k) => k.startsWith('changeOrders'))).toHaveLength(0);
  });

  test('locked / fulfillment / not-awaiting / legacy-unsigned / option guards', async () => {
    const app = makeApp();
    const cases: Array<[any[], string]> = [
      [[{ selectionId: 'selLocked' }], 'LOCKED'],
      [[{ selectionId: 'selOrdered' }], 'IN_FULFILLMENT'],
      [[{ selectionId: 'selNotAwaiting' }], 'NOT_AWAITING_CLIENT'],
      [[{ selectionId: 'selLegacyApproved' }], 'LEGACY_UNSIGNED_ALREADY_APPROVED'],
      [[{ selectionId: 'selOptions' }], 'OPTION_REQUIRED'],
      [[{ selectionId: 'selOptions', optionId: 'nope' }], 'OPTION_NOT_FOUND'],
      [[{ selectionId: 'selOptions', optionId: 'optB' }], 'OVERAGE_REQUIRES_SINGLE_APPROVE'],
      [[{ selectionId: 'missing' }], 'SELECTION_NOT_FOUND'],
    ];
    for (const [items, code] of cases) {
      const out = await createProposal(app, items);
      expect([code, out.status >= 400]).toEqual([code, true]);
      expect(out.body.code).toBe(code);
    }
    expect((await createProposal(app, [{ selectionId: 'selOptions', optionId: 'optA' }])).status).toBe(201);
    expect((await createProposal(app, [{ selectionId: 'sel1' }, { selectionId: 'sel1' }])).status).toBe(400);
    expect((await createProposal(app, [])).status).toBe(400);
  });

  test('keyed create is idempotent; key reuse with different payload 409', async () => {
    const app = makeApp();
    const first = await createProposal(app, [{ selectionId: 'sel1' }], 'gc', { idempotencyKey: 'create-key-1' });
    const replay = await createProposal(app, [{ selectionId: 'sel1' }], 'gc', { idempotencyKey: 'create-key-1' });
    expect(first.status).toBe(201);
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body.replay).toBe(true);
    const diff = await createProposal(app, [{ selectionId: 'sel2' }], 'gc', { idempotencyKey: 'create-key-1' });
    expect(diff.status).toBe(409);
    expect(auditDocs(first.body.id).map(([, v]) => v.action)).toEqual(['created']);
  });
});

describe('GET: sanitized full-screen proposal', () => {
  test('client sees consent/items/totals, never signature/IP/email/internal pricing', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }, { selectionId: 'sel2' }]);
    // Poison the stored doc with internal fields — DTO must strip them.
    const path = `projects/projA/selectionProposals/${created.body.id}`;
    db.store.set(path, {
      ...db.store.get(path),
      signaturePayload: 'SECRET-SIG', actorIp: '198.51.100.9',
      signerEmail: 'client@test.local', createdByUid: 'u-designer',
      internalPricing: { actualCost: 1, bids: [{ amount: 2 }] },
    });
    const out = await call(app, GET, makeReq('client', { params: { proposalId: created.body.id } }));
    expect(out.status).toBe(200);
    expect(out.body.consentText).toBe(ESIGN_CONSENT_TEXT);
    expect(out.body.purchaseAuthorizationNotice).toMatch(/not purchase authorization/);
    expect(out.body.items).toHaveLength(2);
    expect(out.body.totalSelectedAmount).toBe(4000);
    const json = JSON.stringify(out.body);
    for (const secret of ['SECRET-SIG', '198.51.100.9', 'client@test.local', 'actualCost', 'bids', 'signaturePayload', 'actorIp']) {
      expect(json).not.toContain(secret);
    }
    // Other project's client + sub cannot read.
    expect((await call(app, GET, makeReq('clientB', { params: { proposalId: created.body.id } }))).status).toBe(403);
    expect((await call(app, GET, makeReq('sub', { params: { proposalId: created.body.id } }))).status).toBe(403);
    const list = await call(app, LIST, makeReq('client'));
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain('SECRET-SIG');
  });

  test('sanitizeProposalForClient computes expired status fail-closed', () => {
    const past = new Date(Date.now() - 1000).toISOString();
    expect(sanitizeProposalForClient('p1', { status: 'pending', expiresAtIso: past }).status).toBe('expired');
    expect(sanitizeProposalForClient('p1', { status: 'pending' }).status).toBe('expired');
    expect(sanitizeProposalForClient('p1', { status: 'approved', expiresAtIso: past }).status).toBe('approved');
  });
});

describe('decision: grouped approve with item exceptions', () => {
  test('approves non-excepted only; reject exception unapproved; purchase not authorized; audit internal', async () => {
    const app = makeApp();
    const created = await createProposal(app, [
      { selectionId: 'sel1' }, { selectionId: 'sel2' }, { selectionId: 'sel3' },
    ]);
    const pid = created.body.id;
    const out = await call(app, DECIDE, makeReq('client', {
      params: { proposalId: pid },
      // Body identity spoof must be ignored.
      body: signedApprove({
        signerUid: 'u-gc', signerName: 'Forged', signerEmail: 'forged@test.local',
        exceptions: [{ selectionId: 'sel3', action: 'reject', comment: 'Wrong finish' }],
      }),
    }));
    expect(out.status).toBe(200);
    expect(out.body.status).toBe('approved_with_exceptions');
    expect(out.body.approvedSelectionIds.sort()).toEqual(['sel1', 'sel2']);
    expect(out.body.signerName).toBe('Name client');
    expect(JSON.stringify(out.body)).not.toContain('203.0.113.7');

    for (const id of ['sel1', 'sel2']) {
      expect(sel(id).clientApprovalStatus).toBe('Approved');
      expect(sel(id).status).toBe('approved');
      expect(sel(id).purchaseAuthorization).toBe('not_authorized');
      expect(sel(id).purchaseAuthorizedBy).toBeNull();
      expect(sel(id).approvedBy).toBe(UID.client);
      expect(sel(id).esignProposalId).toBe(pid);
      expect(sel(id).items[0].status).toBe('approved');
      expect(sel(id).changeOrderId).toBeNull();
      // approval history is internal, not on the client-readable doc
      expect(sel(id).approvalHistory).toBeUndefined();
      const internal = db.store.get(`projects/projA/selections/${id}/internal/data`);
      expect(internal.approvalHistory).toHaveLength(1);
      expect(internal.approvedByEmail).toBe('client@test.local');
      expect(internal.esign.signatureHash).toBeTruthy();
    }
    expect(sel('sel3').clientApprovalStatus).toBe('Checking w/ Builder');
    expect(sel('sel3').status).not.toBe('approved');
    expect(sel('sel3').esignProposalId).toBeUndefined();
    expect(sel('sel3').items[0].status).toBe('proposed');

    const audits = auditDocs(pid);
    expect(audits.map(([, v]) => v.action).sort()).toEqual(['approved', 'created']);
    const decisionAudit = audits.find(([, v]) => v.action === 'approved')![1];
    expect(decisionAudit.actorUid).toBe(UID.client);
    expect(decisionAudit.actorEmail).toBe('client@test.local');
    expect(decisionAudit.actorIp).toBe('203.0.113.7');
    expect(decisionAudit.actorUserAgent).toBe('TestBrowser/1.0');
    expect(decisionAudit.signaturePayload).toBe('Name client');
    expect(decisionAudit.consent).toBe(true);
    expect(decisionAudit.intentAcknowledged).toBe(true);
    expect(decisionAudit.snapshotHash).toBe(created.body.snapshotHash);
    // Decision hash binds snapshot + decision + exceptions + signer +
    // consent + signature hash.
    const expectedHash = sha256Hex(canonicalJson({
      snapshotHash: created.body.snapshotHash,
      decision: 'approve',
      exceptions: [{ selectionId: 'sel3', action: 'reject', comment: 'Wrong finish' }],
      comment: null,
      signerUid: UID.client,
      consentVersion: ESIGN_CONSENT_VERSION,
      consentTextHash: sha256Hex(ESIGN_CONSENT_TEXT),
      signatureHash: decisionAudit.signatureHash,
      decidedAtIso: decisionAudit.decidedAtIso,
    }));
    expect(decisionAudit.decisionHash).toBe(expectedHash);
    expect(out.body.decisionHash).toBe(expectedHash);
  });

  test('comment exception leaves that selection awaiting client', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }, { selectionId: 'sel2' }]);
    const out = await call(app, DECIDE, makeReq('client', {
      params: { proposalId: created.body.id },
      body: signedApprove({ exceptions: [{ selectionId: 'sel2', action: 'comment', comment: 'Show me a swatch' }] }),
    }));
    expect(out.status).toBe(200);
    expect(sel('sel1').clientApprovalStatus).toBe('Approved');
    expect(sel('sel2').clientApprovalStatus).toBe('Checking w/ Client');
    expect(sel('sel2').esignComment).toBe('Show me a swatch');
  });

  test('staff/designer/sub/other client cannot sign; only owning client', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }]);
    for (const who of ['gc', 'designer', 'pm', 'sub', 'clientB'] as Who[]) {
      const out = await call(app, DECIDE, makeReq(who, {
        params: { proposalId: created.body.id }, body: signedApprove(),
      }));
      expect([who, out.status]).toEqual([who, 403]);
    }
    expect(sel('sel1').clientApprovalStatus).toBe('Checking w/ Client');
  });

  test('idempotent replay: same key+payload no second write; diff payload / new key after decision 409', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }]);
    const pid = created.body.id;
    const first = await call(app, DECIDE, makeReq('client', { params: { proposalId: pid }, body: signedApprove() }));
    expect(first.status).toBe(200);
    const version = sel('sel1').approvalVersion;
    const replay = await call(app, DECIDE, makeReq('client', { params: { proposalId: pid }, body: signedApprove() }));
    expect(replay.status).toBe(200);
    expect(replay.body.replay).toBe(true);
    expect(sel('sel1').approvalVersion).toBe(version);
    expect(auditDocs(pid)).toHaveLength(2); // created + one decision
    const diff = await call(app, DECIDE, makeReq('client', {
      params: { proposalId: pid }, body: signedApprove({ comment: 'changed' }),
    }));
    expect(diff.status).toBe(409);
    expect(diff.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const newKey = await call(app, DECIDE, makeReq('client', {
      params: { proposalId: pid }, body: signedApprove({ idempotencyKey: 'dec-key-0002' }),
    }));
    expect(newKey.status).toBe(409);
    expect(newKey.body.code).toBe('PROPOSAL_NOT_PENDING');
  });
});

describe('decision: reject / comment never approve', () => {
  test('signed reject returns selections to builder, approves nothing', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }, { selectionId: 'sel2' }]);
    const out = await call(app, DECIDE, makeReq('client', {
      params: { proposalId: created.body.id },
      body: signedApprove({ decision: 'reject', comment: 'Too much' }),
    }));
    expect(out.status).toBe(200);
    expect(out.body.status).toBe('rejected');
    for (const id of ['sel1', 'sel2']) {
      expect(sel(id).clientApprovalStatus).toBe('Checking w/ Builder');
      expect(sel(id).status).not.toBe('approved');
      expect(sel(id).purchaseAuthorization).toBe('not_authorized');
      expect(sel(id).items[0].status).toBe('proposed');
    }
  });

  test('comment leaves proposal pending and selections untouched, then approve works', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }]);
    const pid = created.body.id;
    const commented = await call(app, DECIDE, makeReq('client', {
      params: { proposalId: pid },
      body: { decision: 'comment', comment: 'Can we see it in person?', idempotencyKey: 'comment-key-1' },
    }));
    expect(commented.status).toBe(200);
    expect(commented.body.status).toBe('pending');
    expect(commented.body.commentCount).toBe(1);
    expect(sel('sel1').clientApprovalStatus).toBe('Checking w/ Client');
    expect(sel('sel1').esignDecision).toBeUndefined();
    // comment replay is idempotent too
    const replay = await call(app, DECIDE, makeReq('client', {
      params: { proposalId: pid },
      body: { decision: 'comment', comment: 'Can we see it in person?', idempotencyKey: 'comment-key-1' },
    }));
    expect(replay.body.replay).toBe(true);
    expect(replay.body.commentCount).toBe(1);
    const approved = await call(app, DECIDE, makeReq('client', {
      params: { proposalId: pid }, body: signedApprove(),
    }));
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('approved');
    expect(auditDocs(pid).map(([, v]) => v.action).sort()).toEqual(['approved', 'commented', 'created']);
  });
});

describe('decision: consent / signature / expiry / staleness', () => {
  test('missing consent, intent, or consent version fails closed', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }]);
    const pid = created.body.id;
    for (const body of [
      signedApprove({ consent: false }),
      signedApprove({ intentAcknowledged: undefined }),
      signedApprove({ consentVersion: 'old-v0' }),
      signedApprove({ signature: undefined }),
    ]) {
      const out = await call(app, DECIDE, makeReq('client', { params: { proposalId: pid }, body }));
      expect(out.status).toBeGreaterThanOrEqual(400);
    }
    expect(sel('sel1').clientApprovalStatus).toBe('Checking w/ Client');
  });

  test('signature validation: typed + drawn type/size/magic', () => {
    expect(validateSignature({ type: 'typed', typedName: 'Steve G' }).type).toBe('typed');
    expect(() => validateSignature({ type: 'typed', typedName: 'x' })).toThrow();
    expect(() => validateSignature({ type: 'typed', typedName: 'a'.repeat(101) })).toThrow();
    expect(() => validateSignature({ type: 'drawn', dataUrl: 'data:image/jpeg;base64,AAAA' })).toThrow();
    const notPng = Buffer.alloc(200, 7).toString('base64');
    expect(() => validateSignature({ type: 'drawn', dataUrl: `data:image/png;base64,${notPng}` })).toThrow(/not a PNG/);
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(300, 1),
    ]);
    const ok = validateSignature({ type: 'drawn', dataUrl: `data:image/png;base64,${png.toString('base64')}` });
    expect(ok.signatureHash).toBe(sha256Hex(png));
    const huge = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(201 * 1024, 1),
    ]);
    expect(() => validateSignature({
      type: 'drawn', dataUrl: `data:image/png;base64,${huge.toString('base64')}`,
    })).toThrow(/200KB/);
  });

  test('drawn signature approve works end-to-end', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }]);
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(300, 2),
    ]);
    const out = await call(app, DECIDE, makeReq('client', {
      params: { proposalId: created.body.id },
      body: signedApprove({ signature: { type: 'drawn', dataUrl: `data:image/png;base64,${png.toString('base64')}` } }),
    }));
    expect(out.status).toBe(200);
    expect(JSON.stringify(out.body)).not.toContain('data:image');
  });

  test('expired proposal: decision 410, status+audit transition, no approval', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }]);
    const path = `projects/projA/selectionProposals/${created.body.id}`;
    db.store.set(path, { ...db.store.get(path), expiresAtIso: new Date(Date.now() - 1000).toISOString() });
    const out = await call(app, DECIDE, makeReq('client', {
      params: { proposalId: created.body.id }, body: signedApprove(),
    }));
    expect(out.status).toBe(410);
    expect(db.store.get(path).status).toBe('expired');
    expect(auditDocs(created.body.id).map(([, v]) => v.action).sort()).toEqual(['created', 'expired']);
    expect(sel('sel1').clientApprovalStatus).toBe('Checking w/ Client');
  });

  test('selection changed after creation → stale 409, nothing transitions', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }]);
    db.store.set('projects/projA/selections/sel1', {
      ...sel('sel1'),
      items: [{ id: 'i1', productName: 'Marble tile', status: 'proposed', totalCost: 3500 }],
    });
    const out = await call(app, DECIDE, makeReq('client', {
      params: { proposalId: created.body.id }, body: signedApprove(),
    }));
    expect(out.status).toBe(409);
    expect(out.body.code).toBe('PROPOSAL_STALE');
    expect(sel('sel1').clientApprovalStatus).toBe('Checking w/ Client');
  });

  test('revoke is a workflow action: pending → revoked, decision then 409, replay ok', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }]);
    const pid = created.body.id;
    expect((await call(app, REVOKE, makeReq('client', { params: { proposalId: pid }, body: {} }))).status).toBe(403);
    const revoked = await call(app, REVOKE, makeReq('designer', {
      params: { proposalId: pid }, body: { reason: 'Repricing' },
    }));
    expect(revoked.status).toBe(200);
    expect(revoked.body.status).toBe('revoked');
    const replay = await call(app, REVOKE, makeReq('designer', { params: { proposalId: pid }, body: {} }));
    expect(replay.body.replay).toBe(true);
    const decide = await call(app, DECIDE, makeReq('client', {
      params: { proposalId: pid }, body: signedApprove(),
    }));
    expect(decide.status).toBe(409);
    expect(auditDocs(pid).map(([, v]) => v.action).sort()).toEqual(['created', 'revoked']);
  });
});

describe('two-signer spouses (requiredSigners=2)', () => {
  test('first signature partial: nothing transitions; same uid cannot sign twice; spouse completes', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }, { selectionId: 'sel2' }], 'designer', { requiredSigners: 2 });
    expect(created.status).toBe(201);
    expect(created.body.requiredSigners).toBe(2);
    expect(created.body.signaturesReceived).toBe(0);
    const pid = created.body.id;

    const first = await call(app, DECIDE, makeReq('client', {
      params: { proposalId: pid },
      body: signedApprove({ exceptions: [{ selectionId: 'sel2', action: 'reject', comment: 'No' }] }),
    }));
    expect(first.status).toBe(200);
    expect(first.body.status).toBe('awaiting_second_signature');
    expect(first.body.awaitingSecondSignature).toBe(true);
    expect(first.body.signaturesReceived).toBe(1);
    expect(first.body.signatures).toEqual([{ signerName: 'Name client', signedAtIso: expect.any(String) }]);
    expect(JSON.stringify(first.body)).not.toContain(UID.client);
    // Nothing approved yet.
    expect(sel('sel1').clientApprovalStatus).toBe('Checking w/ Client');
    expect(sel('sel2').clientApprovalStatus).toBe('Checking w/ Client');
    expect(auditDocs(pid).map(([, v]) => v.action).sort()).toEqual(['created', 'signed_partial']);

    // Same signer again (new key) cannot supply both signatures.
    const again = await call(app, DECIDE, makeReq('client', {
      params: { proposalId: pid },
      body: signedApprove({ idempotencyKey: 'dec-key-again1', exceptions: [{ selectionId: 'sel2', action: 'reject', comment: 'No' }] }),
    }));
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('ALREADY_SIGNED_AWAITING_SECOND');

    // Spouse must approve the identical exceptions.
    const mismatch = await call(app, DECIDE, makeReq('spouse', {
      params: { proposalId: pid },
      body: signedApprove({ idempotencyKey: 'dec-key-spouse1', signature: { type: 'typed', typedName: 'Name spouse' } }),
    }));
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe('EXCEPTIONS_LOCKED_BY_FIRST_SIGNER');
    expect(sel('sel1').clientApprovalStatus).toBe('Checking w/ Client');

    const second = await call(app, DECIDE, makeReq('spouse', {
      params: { proposalId: pid },
      body: signedApprove({
        idempotencyKey: 'dec-key-spouse2',
        signature: { type: 'typed', typedName: 'Name spouse' },
        exceptions: [{ selectionId: 'sel2', action: 'reject', comment: 'No' }],
      }),
    }));
    expect(second.status).toBe(200);
    expect(second.body.status).toBe('approved_with_exceptions');
    expect(second.body.signaturesReceived).toBe(2);
    expect(sel('sel1').clientApprovalStatus).toBe('Approved');
    expect(sel('sel1').esignSignerNames).toEqual(['Name client', 'Name spouse']);
    expect(sel('sel1').purchaseAuthorization).toBe('not_authorized');
    expect(sel('sel2').clientApprovalStatus).toBe('Checking w/ Builder');
    const internal = db.store.get('projects/projA/selections/sel1/internal/data');
    expect(internal.esign.signatures.map((s: any) => s.signerUid)).toEqual([UID.client, UID.spouse]);
    expect(auditDocs(pid).map(([, v]) => v.action).sort()).toEqual(['approved', 'created', 'signed_partial']);
  });

  test('spouse reject after first signature rejects whole proposal; invalid requiredSigners 400', async () => {
    const app = makeApp();
    expect((await createProposal(app, [{ selectionId: 'sel1' }], 'designer', { requiredSigners: 3 })).status).toBe(400);
    const created = await createProposal(app, [{ selectionId: 'sel1' }], 'designer', { requiredSigners: 2 });
    const pid = created.body.id;
    await call(app, DECIDE, makeReq('client', { params: { proposalId: pid }, body: signedApprove() }));
    const rejected = await call(app, DECIDE, makeReq('spouse', {
      params: { proposalId: pid },
      body: signedApprove({ decision: 'reject', idempotencyKey: 'dec-key-spouse3', signature: { type: 'typed', typedName: 'Name spouse' } }),
    }));
    expect(rejected.status).toBe(200);
    expect(rejected.body.status).toBe('rejected');
    expect(sel('sel1').clientApprovalStatus).toBe('Checking w/ Builder');
    expect(sel('sel1').status).not.toBe('approved');
  });

  test('comment works while awaiting second signature and transitions nothing', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }], 'designer', { requiredSigners: 2 });
    const pid = created.body.id;
    await call(app, DECIDE, makeReq('client', { params: { proposalId: pid }, body: signedApprove() }));
    const commented = await call(app, DECIDE, makeReq('spouse', {
      params: { proposalId: pid },
      body: { decision: 'comment', comment: 'Checking the finish', idempotencyKey: 'comment-key-2' },
    }));
    expect(commented.status).toBe(200);
    expect(commented.body.status).toBe('awaiting_second_signature');
    expect(sel('sel1').clientApprovalStatus).toBe('Checking w/ Client');
  });
});

describe('reissue: designer edit while awaiting client', () => {
  test('supersedes with version+1, fresh snapshot, re-notifies both spouses, clears needsReNotify', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }], 'designer', { requiredSigners: 2 });
    const pid = created.body.id;
    // First spouse signs, then designer edits price + bumps version.
    await call(app, DECIDE, makeReq('client', { params: { proposalId: pid }, body: signedApprove() }));
    db.store.set('projects/projA/selections/sel1', {
      ...sel('sel1'), selectionVersion: 1, needsReNotify: true,
      items: [{ id: 'i1', productName: 'Marble tile', status: 'proposed', totalCost: 3200 }],
    });
    // Old proposal is now stale for the second signer.
    const stale = await call(app, DECIDE, makeReq('spouse', {
      params: { proposalId: pid },
      body: signedApprove({ idempotencyKey: 'dec-key-stale1', signature: { type: 'typed', typedName: 'Name spouse' } }),
    }));
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('PROPOSAL_STALE');

    // Client cannot reissue; designer can.
    expect((await call(app, REISSUE, makeReq('client', { params: { proposalId: pid }, body: {} }))).status).toBe(403);
    const reissued = await call(app, REISSUE, makeReq('designer', {
      params: { proposalId: pid }, body: { reason: 'Price updated' },
    }));
    expect(reissued.status).toBe(201);
    expect(reissued.body.version).toBe(2);
    expect(reissued.body.supersedesProposalId).toBe(pid);
    expect(reissued.body.requiredSigners).toBe(2);
    expect(reissued.body.signaturesReceived).toBe(0); // partial signature discarded
    expect(reissued.body.totalSelectedAmount).toBe(3200);
    expect(reissued.body.notifiedCount).toBe(2);
    const old = await call(app, GET, makeReq('client', { params: { proposalId: pid } }));
    expect(old.body.status).toBe('superseded');
    expect(old.body.supersededByProposalId).toBe(reissued.body.id);
    expect(sel('sel1').needsReNotify).toBe(false);
    expect(sel('sel1').lastProposalVersion).toBe(2);
    const notifs = [...db.store.entries()].filter(([k]) => k.startsWith('notifications/'));
    expect(notifs.map(([, v]) => v.userId).sort()).toEqual([UID.client, UID.spouse].sort());
    expect(notifs.every(([, v]) => v.kind === 'selection_proposal_reissued' && v.channels.sms === false)).toBe(true);
    expect(auditDocs(pid).map(([, v]) => v.action)).toContain('superseded');
    // Reissue replay returns the same new proposal, no duplicate notify.
    const replay = await call(app, REISSUE, makeReq('designer', { params: { proposalId: pid }, body: {} }));
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(reissued.body.id);
    expect(replay.body.replay).toBe(true);
    expect([...db.store.keys()].filter((k) => k.startsWith('notifications/'))).toHaveLength(2);
    // Both spouses sign the new version fresh.
    await call(app, DECIDE, makeReq('client', {
      params: { proposalId: reissued.body.id }, body: signedApprove({ idempotencyKey: 'dec-key-v2a' }),
    }));
    const done = await call(app, DECIDE, makeReq('spouse', {
      params: { proposalId: reissued.body.id },
      body: signedApprove({ idempotencyKey: 'dec-key-v2b', signature: { type: 'typed', typedName: 'Name spouse' } }),
    }));
    expect(done.body.status).toBe('approved');
    expect(sel('sel1').clientApprovalStatus).toBe('Approved');
  });

  test('approved proposal cannot be reissued; notify:false sends nothing', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }]);
    await call(app, DECIDE, makeReq('client', { params: { proposalId: created.body.id }, body: signedApprove() }));
    const out = await call(app, REISSUE, makeReq('designer', { params: { proposalId: created.body.id }, body: {} }));
    expect(out.status).toBe(409);
    expect(out.body.code).toBe('PROPOSAL_NOT_REISSUABLE');

    const second = await createProposal(app, [{ selectionId: 'sel2' }]);
    const reissued = await call(app, REISSUE, makeReq('designer', {
      params: { proposalId: second.body.id }, body: { notify: false },
    }));
    expect(reissued.status).toBe(201);
    expect(reissued.body.notifiedCount).toBe(0);
    expect([...db.store.keys()].filter((k) => k.startsWith('notifications/'))).toHaveLength(0);
  });
});

describe('wave19 Claude NO-GO fixes', () => {
  test('decided proposal past expiry still cannot be reissued', async () => {
    const app = makeApp();
    const created = await createProposal(app, [{ selectionId: 'sel1' }]);
    await call(app, DECIDE, makeReq('client', {
      params: { proposalId: created.body.id },
      body: signedApprove({ decision: 'reject', comment: 'No' }),
    }));
    const path = `projects/projA/selectionProposals/${created.body.id}`;
    db.store.set(path, { ...db.store.get(path), expiresAtIso: new Date(Date.now() - 1000).toISOString() });
    const out = await call(app, REISSUE, makeReq('designer', {
      params: { proposalId: created.body.id }, body: {},
    }));
    expect(out.status).toBe(409);
    expect(out.body.code).toBe('PROPOSAL_NOT_REISSUABLE');
    expect(db.store.get(path).status).toBe('rejected');
  });

  test('legacy pre-wave19 proposal hash (no requiredSigners/selectionVersion) still verifies', async () => {
    const app = makeApp();
    const canonicalItem = {
      selectionId: 'sel1', optionId: null, itemName: null, room: 'Kitchen',
      area: null, category: 'Tile', subcategory: null, vendor: null,
      manufacturer: null, sku: null, optionName: null, optionDescription: null,
      imageUrl: null, allowanceAmount: 5000, selectedAmount: 3000,
      overageAmount: 0,
      items: [{ id: 'i1', productName: 'Marble tile', status: 'proposed', totalCost: 3000 }],
      unitPrice: null, quantity: null, optionTotalCost: null,
    };
    const legacyHash = sha256Hex(canonicalJson({
      projectId: 'projA', title: 'Legacy packet',
      consentVersion: ESIGN_CONSENT_VERSION, items: [canonicalItem],
    }));
    db.store.set('projects/projA/selectionProposals/prop-legacy1', {
      projectId: 'projA', title: 'Legacy packet', status: 'pending',
      items: [{ ...canonicalItem, unitPrice: undefined }],
      itemCount: 1, totalAllowanceAmount: 5000, totalSelectedAmount: 3000,
      totalOverageAmount: 0, snapshotHash: legacyHash,
      consentVersion: ESIGN_CONSENT_VERSION,
      createdByUid: UID.designer, createdByName: 'Name designer',
      createdAtIso: new Date().toISOString(),
      expiresAtIso: new Date(Date.now() + 86400000).toISOString(),
      decision: null, decidedAtIso: null, signerName: null, decisionHash: null,
      exceptions: [], approvedSelectionIds: [], commentCount: 0,
      // deliberately NO requiredSigners / signatures / version fields
    });
    const out = await call(app, DECIDE, makeReq('client', {
      params: { proposalId: 'prop-legacy1' }, body: signedApprove(),
    }));
    expect(out.status).toBe(200);
    expect(out.body.status).toBe('approved');
    expect(sel('sel1').clientApprovalStatus).toBe('Approved');
  });
});
