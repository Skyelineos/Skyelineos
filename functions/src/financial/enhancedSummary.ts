// Honest financial summary math for GET /api/financial/enhanced-summary.
// Every number is a sum of records already in Firestore. Unknowns are
// null, never zero, and no figure mixes scopes: contract value covers
// only projects with a recorded contract amount, while recorded costs
// cover every project — so the difference between them is null unless
// EVERY project has a contract amount (Claude NO-GO, Dec 16, 2026: the
// old `grossProfit` subtracted all-project costs from contracted-only
// contract value and could be labeled "Gross Profit" in the UI).

/**
 * PO statuses that count as committed value. MUST stay identical to
 * COMMITTED_PO_STATUSES in client/src/components/accounting/cashPosition.ts
 * (separate client/functions builds can't share the constant; tests on
 * both sides pin the set).
 */
export const COMMITTED_PO_STATUSES = new Set([
  'approved', 'issued', 'signed', 'active', 'received', 'paid',
]);

export interface EnhancedSummary {
  totalContractValue: number | null;
  projectsMissingContract: number;
  totalCosts: number | null;
  hasCostData: boolean;
  // Contract value minus recorded costs — NOT profit (costs are only
  // what has been entered). Null unless both sides are known AND cover
  // the same projects (no project missing a contract amount).
  contractValueMinusRecordedCosts: number | null;
  activeProjects: number;
  completedProjects: number;
}

const finite = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

export function computeEnhancedSummary(
  projects: any[],
  expenses: any[],
  purchaseOrders: any[],
): EnhancedSummary {
  // Contract value = only a recorded contract amount. Budget/estimate
  // figures are NOT contract value and are never substituted in;
  // projects without one are counted and excluded. A contractAmount
  // that is present but not a finite number (e.g. an imported string)
  // is corrupt data, not an absence — it does not fall through to the
  // legacy contractValue field.
  let totalContractValue = 0;
  let projectsWithContract = 0;
  for (const proj of projects || []) {
    const present = proj?.contractAmount !== undefined && proj?.contractAmount !== null;
    const v = present ? finite(proj.contractAmount) : finite(proj?.contractValue);
    if (v !== null) { totalContractValue += v; projectsWithContract++; }
  }
  const projectsMissingContract = (projects || []).length - projectsWithContract;

  // Recorded costs = expenses entered + committed PO value. Only usable
  // (finite-amount) records count as cost data: a lone draft PO or a
  // non-numeric expense is not evidence that costs are $0.
  let totalCosts = 0;
  let usableCostRecords = 0;
  for (const exp of expenses || []) {
    const v = finite(exp?.amount);
    if (v !== null) { totalCosts += v; usableCostRecords++; }
  }
  for (const po of purchaseOrders || []) {
    if (!COMMITTED_PO_STATUSES.has(String(po?.status || '').toLowerCase())) continue;
    const v = finite(po?.totalAmount) ?? finite(po?.amount);
    if (v !== null) { totalCosts += v; usableCostRecords++; }
  }
  const hasCostData = usableCostRecords > 0;

  return {
    totalContractValue: projectsWithContract > 0 ? totalContractValue : null,
    projectsMissingContract,
    totalCosts: hasCostData ? totalCosts : null,
    hasCostData,
    contractValueMinusRecordedCosts:
      projectsWithContract > 0 && projectsMissingContract === 0 && hasCostData
        ? totalContractValue - totalCosts
        : null,
    activeProjects: (projects || []).filter(
      (proj: any) => proj?.status === 'active' || proj?.status === 'in_progress',
    ).length,
    completedProjects: (projects || []).filter(
      (proj: any) => proj?.status === 'completed',
    ).length,
  };
}
