import { useQuery } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { formatCurrency } from '@/lib/utils';

/** Shape of GET /api/financial/enhanced-summary (functions/src/financial/enhancedSummary.ts). */
export interface EnhancedSummary {
  totalContractValue: number | null;
  projectsMissingContract: number;
  totalCosts: number | null;
  hasCostData: boolean;
  contractValueMinusRecordedCosts: number | null;
  activeProjects: number;
  completedProjects: number;
}

const isMoneyOrNull = (v: unknown) =>
  v === null || (typeof v === 'number' && Number.isFinite(v));
const isCount = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Anything that isn't exactly the summary shape (500 body, mock [], …) is unknown. */
export function isEnhancedSummary(data: unknown): data is EnhancedSummary {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const d = data as Record<string, unknown>;
  return isMoneyOrNull(d.totalContractValue)
    && isCount(d.projectsMissingContract)
    && isMoneyOrNull(d.totalCosts)
    && typeof d.hasCostData === 'boolean'
    && isMoneyOrNull(d.contractValueMinusRecordedCosts)
    && isCount(d.activeProjects)
    && isCount(d.completedProjects);
}

/**
 * Financial overview from /api/financial/enhanced-summary only.
 * Every number is a sum of records already in SkyelineOS. There is no
 * trend, forecast, or bank balance here — unknowns read "Unknown".
 * A failed load (500 etc.) throws in the default fetcher → isError →
 * the unknown card; a malformed body fails isEnhancedSummary the same way.
 */
export default function EnhancedFinancialDashboard() {
  const { data, isLoading, isError } = useQuery<unknown>({
    queryKey: ['/api/financial/enhanced-summary'],
  });

  if (isLoading) {
    return (
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {[...Array(3)].map((_, i) => (
          <Card key={i}><CardContent className="p-6"><Skeleton className="h-8 w-24" /></CardContent></Card>
        ))}
      </div>
    );
  }
  if (isError || !isEnhancedSummary(data)) {
    return (
      <Card className="bg-gray-50">
        <CardContent className="p-6 text-gray-700">
          Financial summary is unknown right now — it failed to load. Nothing is shown as $0 in its place.
        </CardContent>
      </Card>
    );
  }

  const money = (v: number | null) => (v === null ? 'Unknown' : formatCurrency(v));

  const cards = [
    {
      label: 'Recorded contract value',
      value: money(data.totalContractValue),
      note: data.projectsMissingContract > 0
        ? `${data.projectsMissingContract} project(s) have no contract amount recorded and are excluded`
        : 'Sum of contract amounts recorded on projects',
    },
    {
      label: 'Recorded costs (expenses + committed POs)',
      value: data.hasCostData ? money(data.totalCosts) : 'Unknown',
      note: data.hasCostData
        ? 'Expenses entered in the app plus committed PO value, all projects'
        : 'No expense or committed PO records yet',
    },
    {
      label: 'Contract value minus recorded costs',
      value: money(data.contractValueMinusRecordedCosts),
      note: data.projectsMissingContract > 0
        ? `Unknown — ${data.projectsMissingContract} project(s) have no contract amount, so contract value and costs would cover different projects`
        : data.hasCostData
          ? 'Not profit — costs are only what has been entered so far'
          : 'Unknown — no recorded costs yet',
    },
    {
      label: 'Active projects',
      value: String(data.activeProjects),
      note: 'Projects marked active or in progress',
    },
    {
      label: 'Completed projects',
      value: String(data.completedProjects),
      note: 'Projects marked completed',
    },
    {
      label: 'Cash position',
      value: 'See Cash Position tab',
      note: 'Recorded collections vs payments — no bank account is connected',
    },
  ];

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
      {cards.map((c) => (
        <Card key={c.label} className="bg-gray-50">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium">{c.label}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{c.value}</div>
            <p className="text-xs text-muted-foreground mt-1">{c.note}</p>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
