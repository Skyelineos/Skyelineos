import { useQuery } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { formatCurrency } from '@/lib/utils';

/** Shape of GET /api/financial/cashflow-forecast (cashflowForecast.ts). */
export interface CashflowWeek {
  week: number;
  startDate: string;
  endDate: string;
  inflowCents: number | null;
  outflowCents: number | null;
  netCents: number | null;
  cumulativeCents: number | null;
  inflowCount: number;
  outflowCount: number;
  pendingReviewOutflowCents: number | null;
  overdueInflowCents: number | null;
  overdueOutflowCents: number | null;
  unknownInflowCount: number;
  unknownOutflowCount: number;
}

export interface CashflowForecast {
  asOf: string;
  weeks: CashflowWeek[];
  openingBalanceCents: number | null;
  totals: {
    inflowCents: number | null;
    outflowCents: number | null;
    netCents: number | null;
    pendingReviewOutflowCents: number | null;
    inflowCount: number;
    outflowCount: number;
  };
  beyondHorizon: { inflowCents: number | null; outflowCents: number | null; inflowCount: number; outflowCount: number; unknownCount: number };
  unscheduled: { inflowCents: number; outflowCents: number; inflowCount: number; outflowCount: number };
  unknownUndatedCount: number;
  notYetBilledCount: number;
  excludedRecords: number;
}

const isMoneyOrNull = (v: unknown) =>
  v === null || (typeof v === 'number' && Number.isFinite(v));

/** Anything that isn't exactly the forecast shape is unknown, not $0. */
export function isCashflowForecast(data: unknown): data is CashflowForecast {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const d = data as Record<string, any>;
  return typeof d.asOf === 'string'
    && Array.isArray(d.weeks)
    && d.weeks.every((w: any) => w && typeof w.week === 'number'
      && isMoneyOrNull(w.inflowCents) && isMoneyOrNull(w.outflowCents)
      && isMoneyOrNull(w.netCents) && isMoneyOrNull(w.cumulativeCents))
    && !!d.totals && isMoneyOrNull(d.totals.netCents)
    && !!d.unscheduled && typeof d.unscheduled.inflowCents === 'number';
}

const money = (cents: number | null) =>
  cents === null ? 'Unknown' : formatCurrency(cents / 100);

/**
 * 12-week cashflow forecast: client money due in vs AP due out, from
 * records already in SkyelineOS. No bank balance is assumed, so there
 * is no cumulative column — unknowns read "Unknown", never $0. The
 * endpoint is finance-gated (admin/gc); a 403 lands as the unknown card.
 */
export default function CashflowForecastCard() {
  const { data, isLoading, isError } = useQuery<unknown>({
    queryKey: ['/api/financial/cashflow-forecast'],
  });
  if (isLoading) {
    return <Card><CardContent className="p-6"><Skeleton className="h-8 w-40" /></CardContent></Card>;
  }
  if (isError || !isCashflowForecast(data)) {
    return (
      <Card className="bg-gray-50">
        <CardContent className="p-6 text-gray-700">
          The 12-week cashflow forecast is unknown right now — it failed to load.
          Nothing is shown as $0 in its place.
        </CardContent>
      </Card>
    );
  }
  const t = data.totals;
  return (
    <Card className="bg-gray-50">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium">
          12-week cashflow forecast (from {data.asOf})
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground border-b">
                <th className="py-2 pr-3 font-medium">Week</th>
                <th className="py-2 pr-3 font-medium text-right">Money in due</th>
                <th className="py-2 pr-3 font-medium text-right">Money out due</th>
                <th className="py-2 font-medium text-right">Net</th>
              </tr>
            </thead>
            <tbody>
              {data.weeks.map((w) => (
                <tr key={w.week} className="border-b last:border-0">
                  <td className="py-2 pr-3">
                    {w.startDate} – {w.endDate}
                    {w.week === 1 && (w.overdueInflowCents || w.overdueOutflowCents) ? (
                      <span className="block text-xs text-muted-foreground">
                        includes overdue: {money(w.overdueInflowCents)} in,{' '}
                        {money(w.overdueOutflowCents)} out
                      </span>
                    ) : null}
                    {w.pendingReviewOutflowCents ? (
                      <span className="block text-xs text-muted-foreground">
                        {money(w.pendingReviewOutflowCents)} of money out is still in review
                      </span>
                    ) : null}
                  </td>
                  <td className="py-2 pr-3 text-right tabular-nums">{money(w.inflowCents)}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{money(w.outflowCents)}</td>
                  <td className="py-2 text-right tabular-nums font-medium">{money(w.netCents)}</td>
                </tr>
              ))}
              <tr className="font-medium">
                <td className="py-2 pr-3">12 weeks</td>
                <td className="py-2 pr-3 text-right tabular-nums">{money(t.inflowCents)}</td>
                <td className="py-2 pr-3 text-right tabular-nums">{money(t.outflowCents)}</td>
                <td className="py-2 text-right tabular-nums">{money(t.netCents)}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p className="text-xs text-muted-foreground mt-3">
          Money in = client invoices and submitted draws still owed, by due date.
          Money out = sub/vendor bills still owed, by due date. No bank balance is
          assumed, so this is scheduled cash only, not a bank forecast.
          {(data.unscheduled.inflowCount > 0 || data.unscheduled.outflowCount > 0) &&
            ` ${money(data.unscheduled.inflowCents)} in and ${money(data.unscheduled.outflowCents)} out have no due date and are not in any week.`}
          {(data.beyondHorizon.inflowCount > 0 || data.beyondHorizon.outflowCount > 0) &&
            ` ${money(data.beyondHorizon.inflowCents)} in and ${money(data.beyondHorizon.outflowCents)} out fall after week 12.`}
          {data.unknownUndatedCount > 0 &&
            ` ${data.unknownUndatedCount} record(s) have an unknown amount and no due date.`}
          {data.notYetBilledCount > 0 &&
            ` ${data.notYetBilledCount} draft/open item(s) are not billed yet and are not forecast.`}
        </p>
      </CardContent>
    </Card>
  );
}
