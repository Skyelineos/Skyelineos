/**
 * Night Dec 30-31, 2026 — Builder 2 safety leftover: the AI Inbox
 * extraction budget was a single shared singleton
 * (ai_inbox_config/global, $10/day). One org's reprocess spend could
 * exhaust the cap for every other org, and spend was recorded against
 * the legacy doc no matter whose item ran. The mailboxes config in the
 * same collection was already org-scoped (reviewRoutes configRef);
 * the budget now follows the same rule via aiInboxBudgetScope, copying
 * aiBrain's scopeForOrg: legacy (no org / 'skyeline') keeps 'global',
 * any other org gets ai_inbox_config/<orgId>.
 */
import { describe, test, expect, jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

jest.mock('firebase-admin/firestore', () => ({
  FieldValue: {
    serverTimestamp: () => 'SERVER_TS',
    increment: (n: number) => ({ __increment: n }),
    delete: () => 'DELETE',
  },
}));

jest.mock('firebase-admin', () => ({
  firestore: {
    FieldValue: {
      serverTimestamp: () => 'SERVER_TS',
      increment: (n: number) => ({ __increment: n }),
      delete: () => 'DELETE',
    },
  },
}));

jest.mock('@anthropic-ai/sdk', () => jest.fn());

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { aiInboxBudgetScope, aiInboxConfigRef } = require('../aiInbox/extract');

function fakeDb(): { db: any; docIds: string[] } {
  const docIds: string[] = [];
  const db = {
    collection: (name: string) => ({
      doc: (id: string) => {
        docIds.push(`${name}/${id}`);
        return { id };
      },
    }),
  };
  return { db, docIds };
}

describe('AI Inbox extraction budget is org-scoped (Builder 2 isolation)', () => {
  test('legacy scope: no org, null, empty, and skyeline all stay on global', () => {
    expect(aiInboxBudgetScope(undefined)).toBeNull();
    expect(aiInboxBudgetScope(null)).toBeNull();
    expect(aiInboxBudgetScope('')).toBeNull();
    expect(aiInboxBudgetScope('skyeline')).toBeNull();
    const { db, docIds } = fakeDb();
    aiInboxConfigRef(db, aiInboxBudgetScope(null));
    aiInboxConfigRef(db, aiInboxBudgetScope('skyeline'));
    expect(docIds).toEqual(['ai_inbox_config/global', 'ai_inbox_config/global']);
  });

  test('another org gets its own budget doc, never the shared global', () => {
    expect(aiInboxBudgetScope('builder2')).toBe('builder2');
    const { db, docIds } = fakeDb();
    aiInboxConfigRef(db, aiInboxBudgetScope('builder2'));
    expect(docIds).toEqual(['ai_inbox_config/builder2']);
  });

  test('extract checks and records spend against the item org scope', () => {
    const extract = readFileSync(resolve(__dirname, '../aiInbox/extract.ts'), 'utf8');
    expect(extract).toContain('const budgetScope = aiInboxBudgetScope(opts.orgId);');
    expect(extract).toContain('await checkBudget(db, budgetScope);');
    expect(extract).toContain('await recordSpend(db, costUsd, budgetScope);');
    // No unscoped budget read/write remains.
    expect(extract).not.toContain('aiInboxConfigRef(db).');
    expect(extract).not.toContain('aiInboxConfigRef(db)');
  });
});
