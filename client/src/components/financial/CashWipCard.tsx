import { useQuery } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { formatCurrency } from '@/lib/utils';

/** Shape of GET /api/financial/cash-wip (functions/src/financial/cashWip.ts). */
export interface CashWipRow {
  projectId: string;
  projectName: string | null;
  projectStatus: string | null;
  contractTotal: number | null;
  billed: number | null;
  collected: number | null;
  balanceDue: number | null;
  unbilledContract: number | null;
  percentBilled: number | null;
  apUnpaid: number | null;
  apUnpaidCount: number;
  apOverdueCount: number;
  overdueCount: number;
  invoiceCount: number;
  legacyDrawCount: number;
  drawInvoiceConflicts: number;
  excludedRecords: number;
}

export interface CashWipSummary {
  asOf: string;
  projects: CashWipRow[];
  totals: {
    contractTotal: number | null;
    projectsMissingContract: number;
    billed: number | null;
    collected: number | null;
    balanceDue: number | null;
    projectsMissingBilling: number;
    apUnpaid: number | null;
    projectsMissingAp: number;
    apUnpaidCount: number;
    apOverdueCount: number;
    overdueCount: number;
    projectCount: number;
  };
  unassignedAp: {
    apUnpaid: number | null;
    apUnpaidCount: number;
    apOverdueCount: number;
    ambiguousCount: number;
  };
  excludedRecords: number;
}

const isMoneyOrNull = (v: unknown) =>
  v === null || (typeof v === 'number' && Number.isFinite(v));
const isCount = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;

function isRow(r: unknown): r is CashWipRow {
  if (!r || typeof r !== 'object') return false;
  const d = r as Record<string, unknown>;
  return typeof d.projectId === 'string'
    && isMoneyOrNull(d.contractTotal)
    && isMoneyOrNull(d.billed)
    && isMoneyOrNull(d.collected)
    && isMoneyOrNull(d.balanceDue)
    && isMoneyOrNull(d.apUnpaid)
    && isCount(d.apUnpaidCount)
    && isCount(d.overdueCount);
}

/** Anything that isn't exactly the cash/WIP shape is unknown, not $0. */
export function isCashWipSummary(data: unknown): data is CashWipSummary {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const d = data as Record<string, unknown>;
  const t = d.totals as Record<string, unknown> | undefined;
  const u = d.unassignedAp as Record<string, unknown> | undefined;
  return typeof d.asOf === 'string'
    && Array.isArray(d.projects) && d.projects.every(isRow)
    && !!t && isMoneyOrNull(t.contractTotal) && isMoneyOrNull(t.billed)
    && isMoneyOrNull(t.collected) && isMoneyOrNull(t.balanceDue)
    && isMoneyOrNull(t.apUnpaid) && isCount(t.projectsMissingAp) && isCount(t.overdueCount)
    && !!u && isMoneyOrNull(u.apUnpaid) && isCount(u.apUnpaidCount) && isCount(u.ambiguousCount)
    && isCount(d.excludedRecords);
}

const money = (v: number | null) => (v === null ? 'Unknown' : formatCurrency(v));

/**
 * Cross-job cash/WIP: per-project contract, billed (client invoices +
 * legacy draws), collected, balance due, AP unpaid, overdue counts.
 * Sums of records already in SkyelineOS only — no bank balance, no
 * forecast. Unknowns read "Unknown", never $0. The endpoint is
 * finance-gated (admin/gc); a 403 lands here as the unknown card.
 */
export default function CashWipCard() {
  const { data, isLoading, isError } = useQuery<unknown>({
    queryKey: ['/api/financial/cash-wip'],
  });

  if (isLoading) {
    return (
      <Card><CardContent className="p-6"><Skeleton className="h-8 w-40" /></CardContent></Card>
    );
  }
  if (isError || !isCashWipSummary(data)) {
    return (
      <Card className="bg-gray-50">
        <CardContent className="p-6 text-gray-700">
          Cash / WIP by job is unknown right now — it failed to load. Nothing is shown as $0 in its place.
        </CardContent>
      </Card>
    );
  }

  const t = data.totals;
  return (
    <Card className="bg-gray-50">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium">
          Cash / WIP by job (as of {data.asOf})
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground border-b">
                <th className="py-2 pr-3 font-medium">Job</th>
                <th className="py-2 pr-3 font-medium text-right">Contract</th>
                <th className="py-2 pr-3 font-medium text-right">Billed</th>
                <th className="py-2 pr-3 font-medium text-right">Collected</th>
                <th className="py-2 pr-3 font-medium text-right">Balance due</th>
                <th className="py-2 pr-3 font-medium text-right">AP unpaid</th>
                <th className="py-2 font-medium text-right">Overdue</th>
              </tr>
            </thead>
            <tbody>
              {data.projects.map((r) => (
                <tr key={r.projectId} className="border-b last:border-0">
                  <td className="py-2 pr-3">
                    {r.projectName ?? 'Unnamed project'}
                    {r.percentBilled !== null && (
                      <span className="block text-xs text-muted-foreground">
                        {r.percentBilled}% billed
                      </span>
                    )}
                  </td>
                  <td className="py-2 pr-3 text-right tabular-nums">{money(r.contractTotal)}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{money(r.billed)}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{money(r.collected)}</td>
                  <td className="py-2 pr-3 text-right tabular-nums font-medium">{money(r.balanceDue)}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">
                    {money(r.apUnpaid)}
                    {r.apUnpaidCount > 0 && (
                      <span className="block text-xs text-muted-foreground">
                        {r.apUnpaidCount} invoice(s)
                        {r.apOverdueCount > 0 ? `, ${r.apOverdueCount} overdue` : ''}
                      </span>
                    )}
                  </td>
                  <td className="py-2 text-right tabular-nums">
                    {r.overdueCount > 0 ? (
                      <span className="font-medium text-red-700">{r.overdueCount}</span>
                    ) : (
                      '0'
                    )}
                  </td>
                </tr>
              ))}
              <tr className="font-medium">
                <td className="py-2 pr-3">All jobs (known records)</td>
                <td className="py-2 pr-3 text-right tabular-nums">{money(t.contractTotal)}</td>
                <td className="py-2 pr-3 text-right tabular-nums">{money(t.billed)}</td>
                <td className="py-2 pr-3 text-right tabular-nums">{money(t.collected)}</td>
                <td className="py-2 pr-3 text-right tabular-nums">{money(t.balanceDue)}</td>
                <td className="py-2 pr-3 text-right tabular-nums">{money(t.apUnpaid)}</td>
                <td className="py-2 text-right tabular-nums">{t.overdueCount}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p className="text-xs text-muted-foreground mt-3">
          Billed = client invoices plus submitted/paid draws that have no client
          invoice yet. AP is matched to a job by its exact job name and includes
          invoices still in review. Totals cover only jobs with complete records.
          {t.projectsMissingContract > 0 &&
            ` ${t.projectsMissingContract} job(s) have no contract amount recorded (Unknown, excluded from the contract total).`}
          {t.projectsMissingBilling > 0 &&
            ` ${t.projectsMissingBilling} job(s) have no complete billing records yet.`}
          {data.unassignedAp.apUnpaidCount > 0 &&
            ` ${data.unassignedAp.apUnpaidCount} AP invoice(s) totaling ${money(data.unassignedAp.apUnpaid)} match no job name and are not in the AP total.`}
          {data.excludedRecords > 0 &&
            ` ${data.excludedRecords} record(s) with missing amounts were excluded, not counted as $0.`}
        </p>
      </CardContent>
    </Card>
  );
}
