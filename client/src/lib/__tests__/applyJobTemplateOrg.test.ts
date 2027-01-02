/**
 * Builder2 applyJobTemplate isolation: tasks seeded from a job template
 * carry the active org's orgId; legacy mode writes no orgId at all
 * (unstamped = legacy, dual-read). Covers both callers (projectDefaults
 * seedTasks and NewProjectForm's hand-picked template).
 */
import { jest, describe, test, expect, beforeEach } from '@jest/globals';

const mockGetDocs = jest.fn<any>();
const mockBatchSet = jest.fn<any>();
const mockCommit = jest.fn<any>();
let mockActiveOrg: string | null = null;

jest.mock('firebase/firestore', () => ({
  collection: (_db: any, ...path: string[]) => ({ path }),
  doc: (...a: any[]) => ({ ref: a }),
  getDocs: (...a: any[]) => mockGetDocs(...a),
  orderBy: (field: string, dir: string) => ({ field, dir }),
  query: (col: any, ...rest: any[]) => ({ col, rest }),
  serverTimestamp: () => 'ts',
  writeBatch: () => ({ set: mockBatchSet, commit: mockCommit }),
}));
jest.mock('@/lib/firebase', () => ({ db: {} }));
jest.mock('../orgHeader', () => ({ orgHeaderValue: () => mockActiveOrg }));

import { applyJobTemplate } from '../applyJobTemplate';

const templateTasks = [
  { id: 'a', data: { name: 'Permit', daysOffset: 0, order: 1 } },
  { id: 'b', data: { name: 'Frame', daysOffset: 7, order: 2, assigneeRole: 'client' } },
];

beforeEach(() => {
  jest.clearAllMocks();
  mockActiveOrg = null;
  mockCommit.mockResolvedValue(undefined);
  mockGetDocs.mockResolvedValue({
    docs: templateTasks.map((t) => ({ id: t.id, data: () => t.data })),
  });
});

describe('applyJobTemplate org stamp', () => {
  test('Builder 2 seeded tasks carry its orgId', async () => {
    mockActiveOrg = 'orgB';
    const { taskCount } = await applyJobTemplate('tmpl1', 'proj1', '2027-01-04');
    expect(taskCount).toBe(2);
    expect(mockBatchSet).toHaveBeenCalledTimes(2);
    for (const call of mockBatchSet.mock.calls) {
      expect(call[1]).toMatchObject({ projectId: 'proj1', orgId: 'orgB' });
    }
    expect(mockCommit).toHaveBeenCalledTimes(1);
  });

  test('legacy mode writes no orgId', async () => {
    mockActiveOrg = null;
    await applyJobTemplate('tmpl1', 'proj1', '2027-01-04');
    expect(mockBatchSet).toHaveBeenCalledTimes(2);
    for (const call of mockBatchSet.mock.calls) {
      expect(call[1]).not.toHaveProperty('orgId');
    }
  });

  test('empty template writes nothing', async () => {
    mockActiveOrg = 'orgB';
    mockGetDocs.mockResolvedValue({ docs: [] });
    const { taskCount } = await applyJobTemplate('tmpl1', 'proj1', '2027-01-04');
    expect(taskCount).toBe(0);
    expect(mockBatchSet).not.toHaveBeenCalled();
    expect(mockCommit).not.toHaveBeenCalled();
  });
});
