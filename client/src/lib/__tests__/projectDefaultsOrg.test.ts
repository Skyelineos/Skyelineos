/**
 * Builder2 projectDefaults isolation: the default-template lookups
 * (schedule / job tasks / estimate / selections) must only pick the
 * active org's own isDefault template (unstamped = legacy only), never
 * another org's default that happens to sort first. The seeded estimate
 * is org-stamped for a non-legacy org and unstamped in legacy mode.
 */
import { jest, describe, test, expect, beforeEach } from '@jest/globals';

const mockGetDocs = jest.fn<any>();
const mockGetDoc = jest.fn<any>();
const mockAddDoc = jest.fn<any>();
const mockBatchSet = jest.fn<any>();
const mockApplyJobTemplate = jest.fn<any>();
const mockLoadTemplate = jest.fn<any>();
const mockSaveSchedule = jest.fn<any>();
let mockActiveOrg: string | null = null;
// collection name (+ category) -> docs returned by getDocs
let mockCollections: Record<string, Array<{ id: string; data: Record<string, any> }>> = {};

jest.mock('firebase/firestore', () => ({
  addDoc: (...a: any[]) => mockAddDoc(...a),
  collection: (_db: any, ...path: string[]) => ({ path }),
  doc: (...a: any[]) => ({ ref: a }),
  getDoc: (...a: any[]) => mockGetDoc(...a),
  getDocs: (...a: any[]) => mockGetDocs(...a),
  limit: (n: number) => ({ limit: n }),
  query: (col: any, ...rest: any[]) => ({ col, rest }),
  serverTimestamp: () => 'ts',
  setDoc: jest.fn<any>(),
  where: (field: string, op: string, value: any) => ({ field, op, value }),
  writeBatch: () => ({ set: mockBatchSet, commit: jest.fn<any>().mockResolvedValue(undefined) }),
}));
jest.mock('@/lib/firebase', () => ({ db: {} }));
jest.mock('@/lib/applyJobTemplate', () => ({
  applyJobTemplate: (...a: any[]) => mockApplyJobTemplate(...a),
}));
jest.mock('@/data/skyelineStarterTemplates', () => ({ STARTER_SCHEDULE_TEMPLATES: [] }));
jest.mock('@/data/selectionsTemplate', () => ({ SELECTIONS_TEMPLATE: [] }));
jest.mock('@/types/selections', () => ({ ROOMS_BY_FLOOR: { 'Main Floor': [] } }));
jest.mock('@/lib/schedule/wbsToClientSchedule', () => ({ wbsToClientSchedule: () => null }));
jest.mock('@/lib/schedule/publishSchedule', () => ({ publishScheduleToClient: jest.fn<any>() }));
jest.mock('@/modules/gantt/useSchedulePersistence', () => ({
  loadTemplate: (...a: any[]) => mockLoadTemplate(...a),
  saveSchedule: (...a: any[]) => mockSaveSchedule(...a),
}));
jest.mock('../orgHeader', () => ({ orgHeaderValue: () => mockActiveOrg }));

import { seedProjectDefaults } from '../projectDefaults';

const snapOf = (docs: Array<{ id: string; data: Record<string, any> }>) => ({
  empty: docs.length === 0,
  docs: docs.map((d) => ({ id: d.id, data: () => d.data })),
});

const row = { floor: 'Main Floor', room: 'Kitchen', category: 'Cabinets', area: 'Island', phase: 'Design' };

function seedCollections(legacyFirst: boolean) {
  const legacy = (id: string, extra: Record<string, any> = {}) => ({ id, data: { isDefault: true, ...extra } });
  const orgB = (id: string, extra: Record<string, any> = {}) => ({ id, data: { isDefault: true, orgId: 'orgB', ...extra } });
  const pair = (l: any, b: any) => (legacyFirst ? [l, b] : [b, l]);
  mockCollections = {
    scheduleTemplates: pair(legacy('sched-legacy'), orgB('sched-orgB')),
    'templates:job': pair(legacy('job-legacy'), orgB('job-orgB')),
    'templates:estimate': pair(
      legacy('est-legacy', { name: 'Legacy Est', lineItems: [{ name: 'legacy' }] }),
      orgB('est-orgB', { name: 'OrgB Est', lineItems: [{ name: 'orgB' }] }),
    ),
    'templates:selections': pair(
      legacy('sel-legacy', { items: [{ ...row, room: 'LegacyRoom' }] }),
      orgB('sel-orgB', { items: [{ ...row, room: 'OrgBRoom' }] }),
    ),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockActiveOrg = null;
  mockCollections = {};
  mockAddDoc.mockResolvedValue({ id: 'new-est' });
  mockApplyJobTemplate.mockResolvedValue(undefined);
  mockLoadTemplate.mockResolvedValue({ tasks: [{ id: 't1' }], links: [] });
  mockSaveSchedule.mockResolvedValue(undefined);
  mockGetDoc.mockImplementation(async (ref: any) => {
    const path = ref.ref.slice(1).join('/');
    if (path.startsWith('settings/')) {
      return { exists: () => true, data: () => ({ seedSelections: true }) };
    }
    if (path.startsWith('schedules/')) return { exists: () => false, data: () => undefined };
    return { exists: () => true, data: () => ({}) };
  });
  mockGetDocs.mockImplementation(async (q: any) => {
    const name = q.col.path.join('/');
    const cat = q.rest.find((c: any) => c.field === 'category')?.value;
    const key = cat ? `${name}:${cat}` : name;
    return snapOf(mockCollections[key] || []);
  });
});

const run = () => seedProjectDefaults({
  projectId: 'proj1', projectName: 'Proj', startDate: '2027-01-04',
});

describe('projectDefaults default-template org isolation', () => {
  test('Builder 2 seeds from its own defaults, not the legacy defaults listed first', async () => {
    mockActiveOrg = 'orgB';
    seedCollections(true);
    await run();
    expect(mockLoadTemplate).toHaveBeenCalledWith('sched-orgB');
    expect(mockApplyJobTemplate).toHaveBeenCalledWith('job-orgB', 'proj1', '2027-01-04');
    expect(mockAddDoc).toHaveBeenCalledTimes(1);
    expect(mockAddDoc.mock.calls[0][1]).toMatchObject({
      orgId: 'orgB', seededFromTemplateId: 'est-orgB', title: 'OrgB Est',
    });
    expect(mockBatchSet).toHaveBeenCalledTimes(1);
    expect(mockBatchSet.mock.calls[0][1]).toMatchObject({ room: 'OrgBRoom' });
  });

  test('legacy seeds from the unstamped defaults, not a stamped other-org default listed first', async () => {
    mockActiveOrg = null;
    seedCollections(false);
    await run();
    expect(mockLoadTemplate).toHaveBeenCalledWith('sched-legacy');
    expect(mockApplyJobTemplate).toHaveBeenCalledWith('job-legacy', 'proj1', '2027-01-04');
    expect(mockAddDoc).toHaveBeenCalledTimes(1);
    expect(mockAddDoc.mock.calls[0][1]).toMatchObject({ seededFromTemplateId: 'est-legacy' });
    expect(mockAddDoc.mock.calls[0][1]).not.toHaveProperty('orgId');
    expect(mockBatchSet.mock.calls[0][1]).toMatchObject({ room: 'LegacyRoom' });
  });

  test('Builder 2 with only legacy defaults seeds nothing from them', async () => {
    mockActiveOrg = 'orgB';
    seedCollections(true);
    for (const k of Object.keys(mockCollections)) {
      mockCollections[k] = mockCollections[k].filter((d) => !d.data.orgId);
    }
    await run();
    expect(mockLoadTemplate).not.toHaveBeenCalled();
    expect(mockSaveSchedule).not.toHaveBeenCalled();
    expect(mockApplyJobTemplate).not.toHaveBeenCalled();
    expect(mockAddDoc).not.toHaveBeenCalled();
    expect(mockBatchSet).not.toHaveBeenCalled();
  });
});
