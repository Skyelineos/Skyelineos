/**
 * Night Dec 24-25, 2026 — Builder 2 safety leftover: the AI Inbox
 * extraction prompt was fed EVERY org's projects. loadProjectIndex()
 * loaded the whole projects collection (name, clientName, address)
 * with no org filter, and /api/ai-inbox/:id/reprocess — although the
 * item itself is org-gated — ran extractInboxItem with that global
 * index. Another org's project names/clients/addresses entered the
 * prompt, and extraction could match (and store) a projectId from a
 * different org. Now the index is dual-read org-filtered via the same
 * filterDocsForOrg helper as the global staff lists (PR #198):
 * legacy mode keeps unstamped + skyeline rows; any other org sees
 * only its own.
 */
import { describe, test, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadProjectIndex } from '../aiInbox/projectMatcher';

const DOCS = [
  { id: 'p-sky', data: () => ({ name: 'Sky Job', clientName: 'Sky Client', orgId: 'skyeline' }) },
  { id: 'p-builder2', data: () => ({ name: 'B2 Job', clientName: 'B2 Client', orgId: 'builder2' }) },
  { id: 'p-legacy', data: () => ({ name: 'Legacy Job', clientName: 'Legacy Client' }) },
];

function fakeDb(): any {
  return {
    collection: () => ({
      limit: () => ({ get: async () => ({ docs: DOCS }) }),
    }),
  };
}

describe('AI Inbox project index is org-filtered (Builder 2 isolation)', () => {
  test('legacy mode (no org): skyeline + unstamped only, never another org', async () => {
    const ids = (await loadProjectIndex(fakeDb(), null)).map((p) => p.id);
    expect(ids).toEqual(['p-sky', 'p-legacy']);
  });

  test('builder2 org: only its own projects enter the prompt', async () => {
    const ids = (await loadProjectIndex(fakeDb(), 'builder2')).map((p) => p.id);
    expect(ids).toEqual(['p-builder2']);
  });

  test('reprocess passes the item/caller org through extract to the index', () => {
    const routes = readFileSync(resolve(__dirname, '../aiInbox/reviewRoutes.ts'), 'utf8');
    const extract = readFileSync(resolve(__dirname, '../aiInbox/extract.ts'), 'utf8');
    expect(routes).toContain('orgId: itemOrgId');
    expect(extract).toContain('loadProjectIndex(db, opts.orgId ?? null)');
  });
});
