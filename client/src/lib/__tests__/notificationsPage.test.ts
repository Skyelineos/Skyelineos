/**
 * @jest-environment node
 */
import { describe, test, expect } from '@jest/globals';
import {
  filterNotifications,
  notificationTimeMs,
  safeNotificationLink,
} from '../notificationsPage';

describe('safeNotificationLink', () => {
  test('accepts same-app paths', () => {
    expect(safeNotificationLink('/')).toBe('/');
    expect(safeNotificationLink('/projects/abc/overview')).toBe('/projects/abc/overview');
    expect(safeNotificationLink('/bills')).toBe('/bills');
  });

  test('rejects external, protocol-relative, and script links', () => {
    for (const bad of [
      'https://evil.example/phish',
      '//evil.example/phish',
      'javascript:alert(1)',
      '/\\evil.example',
      '/%2fevil.example',
      '/projects/%5c..',
      '',
      null,
      undefined,
      42,
    ]) {
      expect(safeNotificationLink(bad)).toBeNull();
    }
  });
});

describe('filterNotifications', () => {
  const rows = [
    { id: '1', projectId: 'p1' },
    { id: '2', projectId: 'p2' },
    { id: '3' },
  ];
  test('no project filter returns all own rows', () => {
    expect(filterNotifications(rows, null)).toHaveLength(3);
    expect(filterNotifications(rows, '')).toHaveLength(3);
  });
  test('project filter keeps only that project', () => {
    expect(filterNotifications(rows, 'p1').map((r) => r.id)).toEqual(['1']);
  });
});

describe('notificationTimeMs', () => {
  test('handles Timestamp-like, ISO, and missing values', () => {
    expect(notificationTimeMs({ id: '1', createdAt: { toMillis: () => 123 } })).toBe(123);
    expect(notificationTimeMs({ id: '1', createdAt: '2026-12-20T00:00:00Z' })).toBe(
      Date.parse('2026-12-20T00:00:00Z'),
    );
    expect(notificationTimeMs({ id: '1' })).toBe(0);
    expect(notificationTimeMs({ id: '1', createdAt: 'junk' })).toBe(0);
  });
});
