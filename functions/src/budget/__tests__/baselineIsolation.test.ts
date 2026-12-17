/**
 * Internal Budget Baseline isolation smoke tests (Dec 16 ship, tested
 * Dec 17, 2026). Route/role/cents behavior is pinned in
 * tradeBudgetRoutes.test.ts; this file pins the "never billable /
 * never client-visible" half:
 *  1. The draw builder never reads tradeBudgets and a baseline slot's
 *     cents never appear as a draw contract amount.
 *  2. The PM project DTO allowlist carries no baseline/budget fields,
 *     even if such fields somehow land on the project doc.
 *  3. Money/client code paths (draws, AP invoices, financial summary,
 *     project/selection DTOs, client portal) contain no reference to
 *     the baseline collection/fields at all.
 *  4. Firestore rules keep tradeBudgets staff-read / no-direct-write.
 */
import { describe, test, expect } from '@jest/globals';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, relative, join } from 'node:path';
import { buildTradeLineItems } from '../../expenses/drawRoutes';
import { pmProjectSummary, PM_PROJECT_READ_FIELDS } from '../../projects/projectDto';

const REPO = resolve(__dirname, '../../../..');
const read = (rel: string) => readFileSync(resolve(REPO, rel), 'utf8');

describe('draw builder never bills the baseline', () => {
  test('contract amount comes from budgetItems only; tradeBudgets never read', async () => {
    const readPaths: string[] = [];
    const docsByPath: Record<string, any[]> = {
      'projects/proj-1/budgetItems': [
        { id: 'Framing', data: () => ({ trade: 'Framing', budgetedCost: 50000 }) },
      ],
      'projects/proj-1/drawPeriods': [],
      // If the builder ever read this, the $999,999.99 slot would show up.
      'projects/proj-1/tradeBudgets': [
        { id: 's1', data: () => ({ trade: 'Framing', baselineCents: 99999999, billable: false }) },
      ],
    };
    const collectionRef = (path: string): any => ({
      doc: (id: string) => ({
        collection: (name: string) => collectionRef(`${path}/${id}/${name}`),
      }),
      where: () => collectionRef(path),
      get: async () => {
        readPaths.push(path);
        return { docs: docsByPath[path] || [] };
      },
    });
    const db: any = { collection: (name: string) => collectionRef(name) };
    const expenseDocs: any[] = [
      { exists: true, data: () => ({ tradeCategory: 'Framing', amount: 10000, status: 'approved' }) },
      { exists: true, data: () => ({ tradeCategory: 'Framing', amount: 7777, status: 'void' }) },
    ];

    const items = await buildTradeLineItems(db, 'proj-1', 'period-1', expenseDocs);
    expect(items).toEqual([
      {
        trade: 'Framing',
        contractAmount: 50000, // budgetItems, NOT 99999999 baseline cents
        previouslyDrawn: 0,
        thisDrawAmount: 10000, // void expense excluded
        percentComplete: 20,
        balance: 40000,
      },
    ]);
    expect(readPaths).not.toContain('projects/proj-1/tradeBudgets');
    expect(JSON.stringify(items)).not.toContain('99999999');
    expect(JSON.stringify(items)).not.toContain('baseline');
  });
});

describe('client/PM DTOs carry no baseline', () => {
  test('PM summary strips baseline + budget fields from a polluted project doc', () => {
    const summary = pmProjectSummary({
      id: 'proj-1',
      name: 'Marsden Residence',
      baselineCents: 251557021,
      tradeBudgets: [{ trade: 'Framing', baselineCents: 100 }],
      internalBudgetBaseline: 2515570.21,
      budget: { Framing: 50000 },
      estimatedBudget: 2515570.21,
      allowances: [{ amount: 1000 }],
    });
    expect(summary).toEqual({ id: 'proj-1', name: 'Marsden Residence' });
    for (const field of PM_PROJECT_READ_FIELDS) {
      expect(field.toLowerCase()).not.toContain('baseline');
      expect(field.toLowerCase()).not.toContain('budget');
    }
  });
});

describe('money/client paths never reference the baseline', () => {
  const moneyPaths = [
    'functions/src/expenses/drawRoutes.ts',
    'functions/src/expenses/expenseRoutes.ts',
    'functions/src/ap/apRoutes.ts',
    'functions/src/financial/enhancedSummary.ts',
    'functions/src/projects/projectDto.ts',
    'functions/src/projects/selectionDto.ts',
    'client/src/components/client-portal/ClientFinancials.tsx',
  ];
  test.each(moneyPaths)('%s has no tradeBudgets/baselineCents reference', (rel) => {
    const src = read(rel);
    expect(src).not.toContain('tradeBudgets');
    expect(src).not.toContain('trade-budgets');
    expect(src).not.toContain('baselineCents');
  });

  test('only the baseline route + staff panel + PO commitment touch trade-budgets', () => {
    // Walk both source trees: any new reference to the baseline
    // collection/endpoint outside the allowlist fails this test, so a
    // future draw/invoice/client feature cannot quietly start reading it.
    // PO-commitment readers (Dec 17, 2026) are allowlisted deliberately:
    // budget/poBudget.ts reads slots ONLY for the staff-only
    // committed/actual/remaining view + over-budget issue block, and
    // bids/generatePoRoute.ts stamps the slot/check on the PO at
    // award. Neither bills the baseline (draw/AP paths above still
    // have zero references) and neither is client-reachable — role
    // gates pinned in poBudget.test.ts.
    const allowed = new Set([
      'functions/src/budget/tradeBudgetRoutes.ts',
      'functions/src/budget/poBudget.ts',
      'functions/src/bids/generatePoRoute.ts',
      'functions/src/budget/__tests__/tradeBudgetRoutes.test.ts',
      'functions/src/budget/__tests__/baselineIsolation.test.ts',
      'functions/src/budget/__tests__/poBudget.test.ts',
      'client/src/components/budget/InternalBudgetBaselinePanel.tsx',
    ]);
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) { walk(full); continue; }
        if (!/\.(ts|tsx)$/.test(entry)) continue;
        const rel = relative(REPO, full);
        if (allowed.has(rel)) continue;
        const src = readFileSync(full, 'utf8');
        if (src.includes('tradeBudgets') || src.includes('trade-budgets')) {
          offenders.push(rel);
        }
      }
    };
    walk(resolve(REPO, 'functions/src'));
    walk(resolve(REPO, 'client/src'));
    expect(offenders).toEqual([]);
    // The staff panel is the one client caller; it must stay staff-gated
    // by the API (roles pinned in tradeBudgetRoutes.test.ts).
    const panel = read('client/src/components/budget/InternalBudgetBaselinePanel.tsx');
    expect(panel).toContain('/trade-budgets');
    expect(panel.toLowerCase()).toContain('internal');
  });
});

describe('firestore rules: baseline is staff-read, never direct-write', () => {
  test('tradeBudgets rule block', () => {
    const rules = read('firestore.rules');
    const start = rules.indexOf('match /projects/{projectId}/tradeBudgets/{slotId}');
    expect(start).toBeGreaterThan(-1);
    // Block ends at its closing brace on its own line (the match line
    // itself contains {projectId}/{slotId} braces).
    const block = rules.slice(start, rules.indexOf('\n    }', start) + 6);
    expect(block).toContain('allow read: if isProjectScopedStaff(projectId);');
    expect(block).toContain('allow create, update, delete: if false;');
    // No client/designer/sub read arm in the block.
    expect(block).not.toContain('isClient');
    expect(block).not.toContain('isAssignedDesigner');
  });
});
