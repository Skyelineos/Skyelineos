/**
 * @jest-environment node
 *
 * Wave27 buildable-gaps guards: fake/dead surfaces retired or made real.
 * 1. transformDbProject: no fabricated 0% progress / $0 budget/spent.
 * 2. queryClient: no mock-data fallback on API failure.
 * 3. Designer AI actions: authenticated fetch (route requires a role).
 * 4. AuthContext: dead session routes retired, not fake-success stubs.
 */
import { describe, test, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { transformDbProject } from '../lib/projectUtils';

const root = path.join(__dirname, '..', '..', '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

describe('wave27 gaps', () => {
  test('transform: unknown progress/budget/spent stay null, recorded values pass', () => {
    const unknown = transformDbProject({ id: 'p1', name: 'A', clientName: 'C' } as any);
    expect(unknown.progress).toBeNull();
    expect(unknown.budget).toBeNull();
    expect(unknown.spent).toBeNull();

    // Creation writes estimatedBudget: targetBudget || 0 — 0 means not set.
    const zeroBudget = transformDbProject(
      { id: 'p2', name: 'B', clientName: 'C', estimatedBudget: 0, actualCost: 0 } as any,
    );
    expect(zeroBudget.budget).toBeNull();
    expect(zeroBudget.spent).toBe(0); // recorded zero spent is real

    const known = transformDbProject(
      { id: 'p3', name: 'D', clientName: 'C', estimatedBudget: 500000, actualCost: 12500, progress: 0 } as any,
    );
    expect(known.budget).toBe(500000);
    expect(known.spent).toBe(12500);
    expect(known.progress).toBe(0); // stored measured 0 stays 0

    const bogus = transformDbProject(
      { id: 'p4', name: 'E', clientName: 'C', estimatedBudget: -5, actualCost: -1, progress: 140 } as any,
    );
    expect(bogus.budget).toBeNull();
    expect(bogus.spent).toBeNull();
    expect(bogus.progress).toBeNull();
  });

  test('no fabricated-progress placeholder remains; PM rows carry unknown money', () => {
    const utils = read('client/src/lib/projectUtils.ts');
    expect(utils).not.toContain('function calculateProjectProgress');
    const hook = read('client/src/hooks/useOptimizedProjects.ts');
    expect(hook).not.toContain('estimatedBudget: 0, actualCost: 0');
    expect(hook).toContain('estimatedBudget: null, actualCost: null');
    const projects = read('client/src/pages/Projects.tsx');
    expect(projects).toContain('Budget not set');
    expect(projects).toContain('Spent unknown');
    expect(projects).not.toContain('project.budget.toLocaleString()}\n                      </div>');
  });

  test('queryClient never falls back to mock data', () => {
    const qc = read('client/src/lib/queryClient.ts');
    expect(qc).not.toContain('getMockData');
    expect(qc).not.toContain('Modern Lakehouse');
    expect(qc).not.toContain('isLocalDevelopment');
    expect(qc).not.toContain('replit.dev');
  });

  test('designer AI actions send Authorization via authFetch', () => {
    const ai = read('client/src/lib/designer/aiActions.ts');
    expect(ai).toContain("import { authFetch } from '@/lib/authFetch'");
    expect(ai).toContain('await authFetch(`/api/designer/ai/${action}`');
    expect(ai).not.toContain('await fetch(`/api/designer/ai/');
    // Server route really exists and requires a role — bare fetch 401'd.
    const route = read('functions/src/designer/aiActionsRoute.ts');
    expect(route).toContain("app.post('/api/designer/ai/:action', requireRole('admin','gc','designer')");
  });

  test('AuthContext dead session routes retired', () => {
    const auth = read('client/src/auth/AuthContext.tsx');
    expect(auth).not.toContain("fetch('/api/auth/logout-all'");
    expect(auth).not.toContain("fetch('/api/auth/sessions'");
    expect(auth).not.toContain('revokedTokens: 0, revokedSessions: 0');
    expect(auth).not.toContain('interface UserSession');
    // No server route ever existed for them.
    const idx = read('functions/src/index.ts');
    expect(idx).not.toContain('/api/auth/logout-all');
    expect(idx).not.toContain('/api/auth/sessions');
  });
});
