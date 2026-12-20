import { describe, test, expect, jest } from '@jest/globals';

jest.mock('firebase-admin/firestore', () => ({
  FieldValue: {
    serverTimestamp: () => 'SERVER_TS',
    delete: () => 'DELETE',
  },
}));

jest.mock('firebase-admin', () => ({
  firestore: {
    FieldValue: {
      serverTimestamp: () => 'SERVER_TS',
      delete: () => 'DELETE',
    },
  },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { registerTaskSignoffRoute } = require('../tasks/signoffRoute');

function harness(task: any, project: any = { assignedUserIds: ['pm1'], orgId: 'orgA' }, memberships: any[] = []) {
  const writes: any[] = [];
  const taskRef: any = {
    id: 't1',
    collection: () => ({ doc: () => ({ id: 'ev1' }) }),
  };
  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => (name === 'tasks' ? taskRef
        : name === 'organizations' ? { id, get: async () => ({ exists: true, data: () => ({ status: 'active' }) }) }
        : { id: id || 'n1', get: async () => ({ exists: true, data: () => project }) }),
      where: (_f: string, _op: string, uid: string) => ({
        get: async () => ({ docs: memberships.filter((m) => m.userId === uid)
          .map((m) => ({ id: `${m.orgId}_${m.userId}`, data: () => m })) }),
      }),
    }),
    batch: () => ({ set: (_r: any, d: any) => writes.push({ kind: 'notify', data: d }), commit: async () => {} }),
    getAll: async (...refs: any[]) => refs.map((r) => ({ exists: true, id: r.id, data: () => ({ role: 'gc' }) })),
    runTransaction: async (fn: any) => fn({
      get: async (ref: any) => ref === taskRef
        ? { exists: !!task, data: () => task }
        : { exists: !!project, data: () => project },
      update: (ref: any, data: any) => writes.push({ kind: 'update', data }),
      set: (ref: any, data: any) => writes.push({ kind: 'event', data }),
    }),
  };
  const handlers: Record<string, any> = {};
  registerTaskSignoffRoute({ post: (p: string, h: any) => { handlers[p] = h; } } as any, db);
  let handler: any = handlers['/api/tasks/:taskId/signoff'];
  const call = async (req: any) => {
    const res: any = { statusCode: 200, body: null };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: any) => { res.body = b; return res; };
    await (req.__submit ? handlers['/api/tasks/:taskId/submit-signoff'] : handler)({ params: { taskId: 't1' }, headers: {}, ...req }, res);
    return res;
  };
  return { call, writes };
}

const awaiting = {
  status: 'awaiting_signoff', projectId: 'p1', orgId: 'orgA',
  assignedSubId: 'sub1', submittedForSignoffBy: 'sub1', title: 'Framing',
};

describe('wave22 task signoff', () => {
  test('approve clears rejection+submission snapshot, audit carries context', async () => {
    const { call, writes } = harness({ ...awaiting, rejectedByName: 'Old' });
    const res = await call({ body: { action: 'approve' }, user: { uid: 'gc1' }, userProfile: { role: 'gc', name: 'GC' } });
    expect(res.statusCode).toBe(200);
    const upd = writes.find((w) => w.kind === 'update').data;
    expect(upd.status).toBe('done');
    expect(upd.rejectedByName).toBe('DELETE');
    expect(upd.submittedForSignoffBy).toBe('DELETE');
    const ev = writes.find((w) => w.kind === 'event').data;
    expect(ev).toMatchObject({ action: 'approve', byRole: 'gc', projectId: 'p1', orgId: 'orgA', submittedForSignoffBy: 'sub1' });
  });

  test('reject requires note, clears stale approval snapshot', async () => {
    const { call, writes } = harness({ ...awaiting, signedOffBy: 'x' });
    const bad = await call({ body: { action: 'reject', note: ' ' }, user: { uid: 'gc1' }, userProfile: { role: 'gc' } });
    expect(bad.statusCode).toBe(400);
    const res = await call({ body: { action: 'reject', note: 'Fix trim' }, user: { uid: 'gc1' }, userProfile: { role: 'gc' } });
    expect(res.statusCode).toBe(200);
    const upd = writes.find((w) => w.kind === 'update').data;
    expect(upd.status).toBe('in_progress');
    expect(upd.signedOffBy).toBe('DELETE');
    expect(upd.rejectionNote).toBe('Fix trim');
  });

  test('sub submit endpoint: own task, idempotent, wrong sub 404', async () => {
    const a = harness({ ...awaiting, status: 'in_progress', submittedForSignoffBy: null });
    const ok = await a.call({ __submit: true, user: { uid: 'sub1' }, userProfile: { role: 'sub', name: 'Sam' } });
    expect(ok.statusCode).toBe(200);
    expect(a.writes.some((w) => w.kind === 'event' && w.data.action === 'submit')).toBe(true);
    const wrong = harness({ ...awaiting, status: 'in_progress' });
    expect((await wrong.call({ __submit: true, user: { uid: 'other' }, userProfile: { role: 'sub' } })).statusCode).toBe(404);
    const again = harness({ ...awaiting });
    const idem = await again.call({ __submit: true, user: { uid: 'sub1' }, userProfile: { role: 'sub' } });
    expect(idem.body.alreadySubmitted).toBe(true);
  });

  test('sub cannot sign off; unassigned PM cannot; wrong state 409', async () => {
    const a = harness({ ...awaiting });
    expect((await a.call({ body: { action: 'approve' }, user: { uid: 'sub1' }, userProfile: { role: 'sub' } })).statusCode).toBe(403);
    const b = harness({ ...awaiting }, { assignedUserIds: ['other'] });
    expect((await b.call({ body: { action: 'approve' }, user: { uid: 'pm1' }, userProfile: { role: 'projectManager' } })).statusCode).toBe(404);
    const self = harness({ ...awaiting });
    expect((await self.call({ body: { action: 'approve' }, user: { uid: 'sub1' }, userProfile: { role: 'gc' } })).statusCode).toBe(403);
    const c = harness({ ...awaiting, status: 'in_progress' });
    expect((await c.call({ body: { action: 'approve' }, user: { uid: 'gc1' }, userProfile: { role: 'gc' } })).statusCode).toBe(409);
  });
});

describe('wave23 signoff org enforcement', () => {
  test('task/project org mismatch blocks approve and submit (409)', async () => {
    const a = harness({ ...awaiting, orgId: 'orgB' });
    expect((await a.call({ body: { action: 'approve' }, user: { uid: 'gc1' }, userProfile: { role: 'gc' } })).statusCode).toBe(409);
    const b = harness({ ...awaiting, orgId: 'orgB', status: 'in_progress' });
    expect((await b.call({ __submit: true, user: { uid: 'sub1' }, userProfile: { role: 'sub' } })).statusCode).toBe(409);
  });

  test('caller with only other-org membership denied; own-org member ok; legacy ok', async () => {
    const other = harness({ ...awaiting }, { assignedUserIds: ['pm1'], orgId: 'orgA' },
      [{ orgId: 'orgB', userId: 'gc1', role: 'gc', status: 'active' }]);
    expect((await other.call({ body: { action: 'approve' }, user: { uid: 'gc1' }, userProfile: { role: 'gc' } })).statusCode).toBe(403);
    const own = harness({ ...awaiting }, { assignedUserIds: ['pm1'], orgId: 'orgA' },
      [{ orgId: 'orgA', userId: 'gc1', role: 'gc', status: 'active' }]);
    expect((await own.call({ body: { action: 'approve' }, user: { uid: 'gc1' }, userProfile: { role: 'gc' } })).statusCode).toBe(200);
  });

  test('X-Org-Id mismatch denied', async () => {
    const a = harness({ ...awaiting });
    expect((await a.call({
      headers: { 'x-org-id': 'orgB' },
      body: { action: 'approve' }, user: { uid: 'gc1' }, userProfile: { role: 'gc' },
    })).statusCode).toBe(403);
  });

  test('submit stamps project org onto legacy task', async () => {
    const a = harness({ ...awaiting, orgId: undefined, status: 'in_progress', submittedForSignoffBy: null });
    const res = await a.call({ __submit: true, user: { uid: 'sub1' }, userProfile: { role: 'sub' } });
    expect(res.statusCode).toBe(200);
    expect(a.writes.find((w) => w.kind === 'update').data.orgId).toBe('orgA');
    expect(a.writes.find((w) => w.kind === 'event').data.orgId).toBe('orgA');
  });
});
