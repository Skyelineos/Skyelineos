/**
 * Night Dec 23-24, 2026 — Builder 2 safety leftover: GET /api/tasks and
 * GET /api/tasks/all-active were the last global staff lists returning
 * the whole tasks collection to admin/gc with NO org filter, while
 * /api/projects, /api/documents, /api/search and /api/dashboard all run
 * orgFilterRowsForReq (dual-read: legacy/skyeline rows for the legacy
 * org, only own-org rows for any other org). A Builder 2 task stamped
 * with another orgId would leak to a Skyeline GC (and vice versa).
 *
 * index.ts cannot be imported in a unit test (boots the whole app), so
 * this pins the wiring by source inspection — the house pattern from
 * p0Routes.test.ts — and runs the real filterDocsForOrg semantics the
 * route helper composes (orgFilterRowsForReq -> filterDocsForOrg).
 */
import { describe, test, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { filterDocsForOrg } from '../lib/tenantAuth';

const INDEX_SRC = readFileSync(resolve(__dirname, '../index.ts'), 'utf8');

function routeBlock(signature: string): string {
  const start = INDEX_SRC.indexOf(signature);
  if (start < 0) throw new Error(`route not found in index.ts: ${signature}`);
  const rest = INDEX_SRC.slice(start + signature.length);
  const end = rest.search(/\napp\.(get|post|put|patch|delete|use)\(/);
  return signature + (end < 0 ? rest : rest.slice(0, end));
}

describe('global task lists are org-filtered (Builder 2 isolation)', () => {
  test.each([
    "app.get('/api/tasks', requireStaff,",
    "app.get('/api/tasks/all-active', requireStaff,",
  ])('%s runs orgFilterRowsForReq before responding', (sig) => {
    const block = routeBlock(sig);
    expect(block).toContain('orgFilterRowsForReq(req, rawTasks)');
    // The unfiltered rows must never be sent directly.
    expect(block).not.toContain('res.json(rawTasks)');
  });

  test('mixed-org tasks: each org sees only its own plus (legacy org) unstamped', () => {
    const rows = [
      { id: 't-sky', orgId: 'skyeline' },
      { id: 't-builder2', orgId: 'builder2' },
      { id: 't-legacy' },
    ];
    expect(filterDocsForOrg(rows, 'skyeline').map((r) => r.id))
      .toEqual(['t-sky', 't-legacy']);
    expect(filterDocsForOrg(rows, 'builder2').map((r) => r.id))
      .toEqual(['t-builder2']);
    // No memberships yet (today's prod): legacy + unstamped only,
    // another org's stamped task still never leaks.
    expect(filterDocsForOrg(rows, null).map((r) => r.id))
      .toEqual(['t-sky', 't-legacy']);
  });
});
