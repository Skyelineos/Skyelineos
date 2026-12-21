import { describe, test, expect, jest } from '@jest/globals';

const fired: any[] = [];
jest.mock('../notifications/fireTrigger', () => ({
  fireTriggerForMany: jest.fn(async (input: any, recipients: string[]) => {
    fired.push({ input, recipients });
  }),
}));
jest.mock('../notifications/audienceResolvers', () => ({
  resolveAudience: jest.fn(async () => ['client1']),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { registerFireTriggerRoute, sanitizeTriggerPayload } =
  require('../notifications/fireTriggerRoute');

function harness(opts: {
  project?: any;
  users?: Record<string, any>;
  memberships?: any[];
} = {}) {
  const project = opts.project ?? {
    assignedUserIds: ['pm1', 'des1'], assignedDesignerId: 'des1',
    clientId: 'c1', orgId: 'orgA',
  };
  const users: Record<string, any> = opts.users ?? {
    sub1: { role: 'sub' }, gc1: { role: 'gc' }, client1: { role: 'client', linkedContactId: 'c1' },
    des1: { role: 'designer' }, pm1: { role: 'projectManager' },
  };
  const memberships = opts.memberships ?? [{ orgId: 'orgA', userId: 'gc1', role: 'gc', status: 'active' }];
  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => ({
        get: async () => name === 'projects'
          ? { exists: !!project, data: () => project }
          : name === 'users'
            ? { exists: !!users[id], data: () => users[id] }
            : name === 'organizations'
              ? { exists: true, data: () => ({ status: 'active' }) }
              : { exists: false, data: () => undefined },
      }),
      where: (_f: string, _op: string, uid: string) => ({
        get: async () => ({
          docs: memberships.filter((m) => m.userId === uid)
            .map((m) => ({ id: `${m.orgId}_${m.userId}`, data: () => m })),
        }),
      }),
    }),
    getAll: async (...refs: any[]) => Promise.all(refs.map((r) => r.get())),
  };
  // getAll refs need ids: wrap doc() above loses id for users; patch:
  const origCollection = db.collection;
  db.collection = (name: string) => {
    const c = origCollection(name);
    const origDoc = c.doc;
    c.doc = (id: string) => ({ id, ...origDoc(id) });
    return c;
  };
  const handlers: Record<string, any> = {};
  registerFireTriggerRoute({ post: (p: string, h: any) => { handlers[p] = h; } } as any, db);
  const call = async (req: any) => {
    const res: any = { statusCode: 200, body: null };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: any) => { res.body = b; return res; };
    await handlers['/api/notifications/fire']({ headers: {}, ...req }, res);
    return res;
  };
  return { call };
}

const gc = { user: { uid: 'gc1' }, userProfile: { role: 'gc', name: 'GC' } };

describe('wave23 fireTrigger role gating', () => {
  test('client/sub/pending cannot fire staff kinds; deactivated denied', async () => {
    fired.length = 0;
    const { call } = harness();
    for (const [uid, role] of [['client1', 'client'], ['sub1', 'sub'], ['x', 'pending_gc'], ['x', 'deactivated']]) {
      const res = await call({
        user: { uid }, userProfile: { role },
        body: { kind: 'bid_invitation', projectId: 'p1', overrides: { targetUserIds: ['sub1'] } },
      });
      expect(res.statusCode).toBe(403);
    }
    expect(fired.length).toBe(0);
  });

  test('GC fires bid_invitation to active sub; payload sanitized', async () => {
    fired.length = 0;
    const { call } = harness();
    const res = await call({
      ...gc,
      body: {
        kind: 'bid_invitation', projectId: 'p1',
        payload: { trade: 'Framing', link: 'https://evil.example/x', forceSms: true, fromUserName: 'Spoof' },
        overrides: { targetUserIds: ['sub1'], channels: ['sms'] },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(fired[0].recipients).toEqual(['sub1']);
    expect(fired[0].input.variables).toEqual({ trade: 'Framing' });
    expect(fired[0].input.fromUserName).toBe('GC');
  });

  test('target validation: wrong role, missing user, template_applied other', async () => {
    const { call } = harness();
    expect((await call({ ...gc, body: { kind: 'bid_invitation', projectId: 'p1', overrides: { targetUserIds: ['client1'] } } })).statusCode).toBe(403);
    expect((await call({ ...gc, body: { kind: 'bid_invitation', projectId: 'p1', overrides: { targetUserIds: ['ghost'] } } })).statusCode).toBe(400);
    expect((await call({ ...gc, body: { kind: 'template_applied', projectId: 'p1', overrides: { targetUserIds: ['sub1'] } } })).statusCode).toBe(403);
    expect((await call({ ...gc, body: { kind: 'template_applied', projectId: 'p1', overrides: { targetUserIds: ['gc1'] } } })).statusCode).toBe(200);
  });

  test('project access: unassigned PM/designer denied, assigned designer ok, client decided own only', async () => {
    const { call } = harness();
    const pm = { user: { uid: 'pmOther' }, userProfile: { role: 'projectManager' } };
    expect((await call({ ...pm, body: { kind: 'schedule_published', projectId: 'p1' } })).statusCode).toBe(403);
    const des = { user: { uid: 'des1' }, userProfile: { role: 'designer' } };
    expect((await call({ ...des, body: { kind: 'design_review_requested', projectId: 'p1' } })).statusCode).toBe(200);
    const client = { user: { uid: 'client1' }, userProfile: { role: 'client' } };
    expect((await call({ ...client, body: { kind: 'design_client_decided', projectId: 'p1' } })).statusCode).toBe(200);
    const other = harness({ project: { assignedUserIds: [], clientId: 'someoneElse', orgId: 'orgA' } });
    expect((await other.call({ ...client, body: { kind: 'design_client_decided', projectId: 'p1' } })).statusCode).toBe(403);
  });

  test('org gate: member of other org denied, X-Org mismatch denied, legacy ok', async () => {
    const memberB = harness({
      memberships: [{ orgId: 'orgB', userId: 'gc1', role: 'gc', status: 'active' }],
    });
    expect((await memberB.call({ ...gc, body: { kind: 'schedule_published', projectId: 'p1' } })).statusCode).toBe(403);
    const { call } = harness();
    expect((await call({
      ...gc, headers: { 'x-org-id': 'orgB' },
      body: { kind: 'schedule_published', projectId: 'p1' },
    })).statusCode).toBe(403);
    expect((await call({ ...gc, body: { kind: 'schedule_published', projectId: 'p1' } })).statusCode).toBe(200);
    // Builder2: legacy GC with NO memberships is denied a stamped
    // other-org project (was allowed under the old fire gate).
    const legacy = harness({ memberships: [] });
    expect((await legacy.call({ ...gc, body: { kind: 'schedule_published', projectId: 'p1' } })).statusCode).toBe(403);
  });

  test('unknown kind 400, project-audience kind without projectId 400', async () => {
    const { call } = harness();
    expect((await call({ ...gc, body: { kind: 'nope', projectId: 'p1' } })).statusCode).toBe(400);
    expect((await call({ ...gc, body: { kind: 'schedule_published' } })).statusCode).toBe(400);
  });

  test('sanitizeTriggerPayload scalars/link only', () => {
    expect(sanitizeTriggerPayload({
      a: 'x'.repeat(900), n: 3, b: true, obj: {}, link: '/projects/p1',
      bad: '//evil.example', channels: ['sms'],
    })).toEqual({ a: 'x'.repeat(500), n: 3, b: true, link: '/projects/p1' });
    expect(sanitizeTriggerPayload({ link: '//evil.example' })).toEqual({});
    expect(sanitizeTriggerPayload(null)).toEqual({});
  });
});
