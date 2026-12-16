import { useQuery } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';

/**
 * Financial overview from /api/financial/enhanced-summary only.
 * Every number is a sum of records already in SkyelineOS. There is no
 * trend, forecast, or bank balance here — unknowns read "Unknown".
 */
export default function EnhancedFinancialDashboard() {
  const { data, isLoading, isError } = useQuery<any>({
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
  if (isError || !data || typeof data !== 'object' || Object.keys(data).length === 0) {
    return (
      <Card className="bg-gray-50">
        <CardContent className="p-6 text-gray-700">
          Financial summary is unknown right now — it failed to load. Nothing is shown as $0 in its place.
        </CardContent>
      </Card>
    );
  }

  const money = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v)
      ? `$${v.toLocaleString(undefined, { maximumFractionDigits: 2 })}`
      : 'Unknown';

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
        ? 'Expenses entered in the app plus approved/issued PO value'
        : 'No expense or PO records yet',
    },
    {
      label: 'Contract value minus recorded costs',
      value: money(data.grossProfit),
      note: 'Not profit — costs are only what has been entered so far',
    },
    {
      label: 'Active projects',
      value: typeof data.activeProjects === 'number' ? String(data.activeProjects) : 'Unknown',
      note: 'Projects marked active or in progress',
    },
    {
      label: 'Completed projects',
      value: typeof data.completedProjects === 'number' ? String(data.completedProjects) : 'Unknown',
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
