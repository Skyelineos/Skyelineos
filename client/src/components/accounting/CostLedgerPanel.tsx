// Cost Ledger panel — one register over AP invoices + project expenses +
// client invoices, per job. Read-only lens over existing records; the
// aggregation (incl. AP-paid/expense dedupe, pending-review candidates,
// unknown amounts) lives server-side in functions/src/financial/
// costLedger.ts. Finance-gated API (admin/gc); a 403 renders as such,
// never as zeros.

import { useEffect, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { BookOpenCheck } from 'lucide-react';
import { apiRequest } from '@/lib/queryClient';

interface ProjectLedger {
  projectId: string | null;
  projectName: string;
  ap: {
    billedCents: number; paidCents: number; balanceCents: number;
    pendingReviewCents: number; pendingReviewCount: number;
    unknownAmountCount: number; unknownPaidCount: number; overpaidCents: number;
  };
  expenses: { totalCents: number; duplicateExcludedCount: number; unknownAmountCount: number };
  clientInvoices: { billedCents: number; paidCents: number; balanceCents: number; overdueBalanceCents: number; unknownAmountCount: number; unknownPaidCount: number; overpaidCents: number };
  cost: { incurredCents: number; paidOutCents: number; owedToSubsCents: number };
  receivable: { billedCents: number; collectedCents: number; outstandingCents: number; overdueCents: number };
  hasUnknownAmounts: boolean;
  entryCount: number;
}

interface LedgerResponse {
  projects: ProjectLedger[];
  unassigned: ProjectLedger;
  totals: ProjectLedger;
}

const fmt = (cents: number) =>
  (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

export function CostLedgerPanel() {
  const [data, setData] = useState<LedgerResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await apiRequest('/api/financial/cost-ledger?includeEntries=0');
        const json = typeof res?.json === 'function' ? await res.json() : res;
        if (!alive) return;
        if (!json?.totals) throw new Error(json?.error || 'Cost ledger unavailable');
        setData(json);
      } catch (err: any) {
        if (alive) setError(err?.message || 'Failed to load cost ledger');
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, []);

  const rows: ProjectLedger[] = data
    ? [
        ...data.projects.filter((p) => p.entryCount > 0),
        ...(data.unassigned.entryCount > 0 ? [data.unassigned] : []),
      ]
    : [];
  const pending = data?.totals.ap;
  const unknownCount = data
    ? data.totals.ap.unknownAmountCount +
      data.totals.ap.unknownPaidCount +
      data.totals.expenses.unknownAmountCount +
      data.totals.clientInvoices.unknownAmountCount +
      data.totals.clientInvoices.unknownPaidCount
    : 0;

  return (
    <Card className="rounded-xl">
      <CardHeader className="p-4 md:p-6">
        <CardTitle className="flex items-center gap-2 text-fluid-lg">
          <BookOpenCheck className="h-5 w-5 flex-shrink-0" />
          <span className="min-w-0 text-wrap">Cost Ledger</span>
        </CardTitle>
        <CardDescription className="text-fluid-sm">
          One register per job: sub bills (AP), captured expenses, and client
          invoices. Paid AP bills and their auto-created expenses count once.
          Recorded records only — not profit.
        </CardDescription>
      </CardHeader>
      <CardContent className="p-4 md:p-6 pt-0">
        {loading && <p className="text-sm text-muted-foreground">Loading ledger…</p>}
        {!loading && error && (
          <p className="text-sm text-destructive">Cost ledger unavailable: {error}</p>
        )}
        {!loading && !error && data && rows.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No AP invoices, expenses, or client invoices recorded yet.
          </p>
        )}
        {!loading && !error && data && rows.length > 0 && (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">Job</th>
                    <th className="py-2 pr-3 font-medium text-right">Billed to client</th>
                    <th className="py-2 pr-3 font-medium text-right">Collected</th>
                    <th className="py-2 pr-3 font-medium text-right">Client owes</th>
                    <th className="py-2 pr-3 font-medium text-right">Cost incurred</th>
                    <th className="py-2 pr-3 font-medium text-right">Paid out</th>
                    <th className="py-2 font-medium text-right">Owed to subs</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((p) => (
                    <tr key={p.projectId ?? 'unassigned'} className="border-b last:border-0">
                      <td className="py-2 pr-3">
                        <span className="font-medium">{p.projectName}</span>
                        {p.receivable.overdueCents > 0 && (
                          <Badge variant="destructive" className="ml-2 text-xs">
                            {fmt(p.receivable.overdueCents)} overdue
                          </Badge>
                        )}
                        {p.hasUnknownAmounts && (
                          <Badge variant="outline" className="ml-2 text-xs">
                            amounts unknown
                          </Badge>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-right">{fmt(p.receivable.billedCents)}</td>
                      <td className="py-2 pr-3 text-right">{fmt(p.receivable.collectedCents)}</td>
                      <td className="py-2 pr-3 text-right">{fmt(p.receivable.outstandingCents)}</td>
                      <td className="py-2 pr-3 text-right">{fmt(p.cost.incurredCents)}</td>
                      <td className="py-2 pr-3 text-right">{fmt(p.cost.paidOutCents)}</td>
                      <td className="py-2 text-right">{fmt(p.cost.owedToSubsCents)}</td>
                    </tr>
                  ))}
                  <tr className="font-semibold">
                    <td className="py-2 pr-3">All jobs</td>
                    <td className="py-2 pr-3 text-right">{fmt(data.totals.receivable.billedCents)}</td>
                    <td className="py-2 pr-3 text-right">{fmt(data.totals.receivable.collectedCents)}</td>
                    <td className="py-2 pr-3 text-right">{fmt(data.totals.receivable.outstandingCents)}</td>
                    <td className="py-2 pr-3 text-right">{fmt(data.totals.cost.incurredCents)}</td>
                    <td className="py-2 pr-3 text-right">{fmt(data.totals.cost.paidOutCents)}</td>
                    <td className="py-2 text-right">{fmt(data.totals.cost.owedToSubsCents)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            {(pending && pending.pendingReviewCount > 0) || unknownCount > 0 ||
            data.totals.ap.overpaidCents > 0 || data.totals.clientInvoices.overpaidCents > 0 ? (
              <p className="mt-3 text-xs text-muted-foreground">
                {pending && pending.pendingReviewCount > 0 && (
                  <>
                    {pending.pendingReviewCount} AP invoice
                    {pending.pendingReviewCount === 1 ? '' : 's'} pending review (
                    {fmt(pending.pendingReviewCents)}) not counted above until approved.{' '}
                  </>
                )}
                {data.totals.ap.overpaidCents > 0 && (
                  <>Subs overpaid by {fmt(data.totals.ap.overpaidCents)} (not netted against amounts owed).{' '}</>
                )}
                {data.totals.clientInvoices.overpaidCents > 0 && (
                  <>Clients overpaid by {fmt(data.totals.clientInvoices.overpaidCents)}.{' '}</>
                )}
                {unknownCount > 0 && (
                  <>
                    {unknownCount} record{unknownCount === 1 ? '' : 's'} with unknown
                    amounts excluded from totals — unknown is not $0.
                  </>
                )}
              </p>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
