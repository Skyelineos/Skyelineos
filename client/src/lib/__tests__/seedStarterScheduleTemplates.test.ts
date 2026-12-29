/**
 * Builder2 onboarding seeder isolation: seeding starter schedule
 * templates must only match/refresh the active org's own templates
 * (unstamped = legacy only) and must stamp a non-legacy org's new
 * copies, never overwrite the legacy org's starter in place.
 */
import { jest, describe, test, expect, beforeEach } from '@jest/globals';

const mockGetDocs = jest.fn<any>();
const mockAddDoc = jest.fn<any>();
const mockUpdateDoc = jest.fn<any>();
let mockActiveOrg: string | null = null;

jest.mock('firebase/firestore', () => ({
  addDoc: (...a: any[]) => mockAddDoc(...a),
  collection: (_db: any, name: string) => ({ name }),
  doc: (_db: any, name: string, id: string) => ({ name, id }),
  getDocs: (...a: any[]) => mockGetDocs(...a),
  query: (col: any, ...rest: any[]) => ({ col, rest }),
  serverTimestamp: () => 'ts',
  updateDoc: (...a: any[]) => mockUpdateDoc(...a),
  where: (field: string, op: string, value: any) => ({ field, op, value }),
}));
jest.mock('@/lib/firebase', () => ({ db: {} }));
jest.mock('@/data/skyelineStarterTemplates', () => ({
  STARTER_SCHEDULE_TEMPLATES: [
    { key: 'house_build', name: 'House Build', description: 'd', tasks: [], links: [] },
  ],
}));
jest.mock('@/data/scheduleTemplatesByType', () => ({ TYPE_SCHEDULE_TEMPLATES: [] }));
jest.mock('../orgHeader', () => ({ orgHeaderValue: () => mockActiveOrg }));

import { seedStarterScheduleTemplates } from '../seedStarterScheduleTemplates';

const snapOf = (docs: Array<{ id: string; data: Record<string, any> }>) => ({
  empty: docs.length === 0,
  docs: docs.map((d) => ({ id: d.id, data: () => d.data })),
});

beforeEach(() => {
  mockGetDocs.mockReset();
  mockAddDoc.mockReset().mockResolvedValue({ id: 'new' });
  mockUpdateDoc.mockReset().mockResolvedValue(undefined);
  mockActiveOrg = null;
});

describe('seedStarterScheduleTemplates org isolation', () => {
  test('Builder 2 seed does not refresh the legacy unstamped starter; creates own stamped copy', async () => {
    mockActiveOrg = 'orgB';
    // byKey matches the legacy starter; byName matches it too.
    mockGetDocs.mockResolvedValue(
      snapOf([{ id: 'legacy1', data: { starterKey: 'house_build', isStarter: true } }]),
    );
    const r = await seedStarterScheduleTemplates('b@x.com');
    expect(mockUpdateDoc).not.toHaveBeenCalled();
    expect(mockAddDoc).toHaveBeenCalledTimes(1);
    expect(mockAddDoc.mock.calls[0][1]).toMatchObject({ orgId: 'orgB', starterKey: 'house_build' });
    expect(r).toMatchObject({ created: 1, refreshed: 0 });
    // Lookup queries themselves are org-filtered for Builder 2.
    for (const call of mockGetDocs.mock.calls) {
      expect(call[0].rest).toContainEqual({ field: 'orgId', op: '==', value: 'orgB' });
    }
  });

  test('legacy seed still refreshes the unstamped starter in place, creates nothing', async () => {
    mockActiveOrg = null;
    mockGetDocs.mockResolvedValue(
      snapOf([{ id: 'legacy1', data: { starterKey: 'house_build', isStarter: true } }]),
    );
    const r = await seedStarterScheduleTemplates('t@x.com');
    expect(mockAddDoc).not.toHaveBeenCalled();
    expect(mockUpdateDoc).toHaveBeenCalledTimes(1);
    expect(mockUpdateDoc.mock.calls[0][0]).toMatchObject({ id: 'legacy1' });
    expect(r).toMatchObject({ created: 0, refreshed: 1 });
  });

  test('Builder 2 seed refreshes its own stamped starter, not the legacy one listed first', async () => {
    mockActiveOrg = 'orgB';
    mockGetDocs.mockResolvedValue(
      snapOf([
        { id: 'legacy1', data: { starterKey: 'house_build', isStarter: true } },
        { id: 'orgB1', data: { starterKey: 'house_build', isStarter: true, orgId: 'orgB' } },
      ]),
    );
    const r = await seedStarterScheduleTemplates('b@x.com');
    expect(mockAddDoc).not.toHaveBeenCalled();
    expect(mockUpdateDoc).toHaveBeenCalledTimes(1);
    expect(mockUpdateDoc.mock.calls[0][0]).toMatchObject({ id: 'orgB1' });
    expect(r).toMatchObject({ created: 0, refreshed: 1 });
  });

  test('legacy create stays unstamped (dual-read shape)', async () => {
    mockActiveOrg = 'skyeline';
    mockGetDocs.mockResolvedValue(snapOf([]));
    const r = await seedStarterScheduleTemplates('t@x.com');
    expect(mockAddDoc).toHaveBeenCalledTimes(1);
    expect(mockAddDoc.mock.calls[0][1]).not.toHaveProperty('orgId');
    expect(r).toMatchObject({ created: 1 });
  });
});
