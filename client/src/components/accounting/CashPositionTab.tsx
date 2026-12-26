import { useQuery } from '@tanstack/react-query';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { computeCashPosition } from './cashPosition';
import { formatCurrency } from '@/lib/utils';

// formatCurrency puts the sign before the $ (-$1,234.50, not $-1,234.50).
const money = (v: number | null) => (v === null ? 'Unknown' : formatCurrency(v));

/**
 * Cash position from records already in SkyelineOS only: client payments
 * received, sub-invoice payments made, open sub invoices, committed POs.
 * No bank account is connected, so this is NOT a bank balance and makes
 * no forecast. Missing data reads "Unknown", never $0.
 */
export function CashPositionTab() {
  const payments = useQuery<any>({ queryKey: ['/api/client-payments'] });
  const invoices = useQuery<any>({ queryKey: ['/api/invoices'] });
  const pos = useQuery<any>({ queryKey: ['/api/purchase-orders'] });
  const projects = useQuery<any>({ queryKey: ['/api/projects'] });

  if (payments.isLoading || invoices.isLoading || pos.isLoading) {
    return <p className="text-sm text-gray-600">Loading recorded cash position…</p>;
  }
  if (payments.isError || invoices.isError || pos.isError) {
    return (
      <Card className="bg-gray-50">
        <CardContent className="p-6">
          <p className="text-gray-700">
            Cash position is unknown right now — one of the record lists failed to load.
            Nothing is shown as $0 in its place.
          </p>
        </CardContent>
      </Card>
    );
  }

  const clientPayments = Array.isArray(payments.data) ? payments.data : [];
  const invoiceList = Array.isArray(invoices.data) ? invoices.data : [];
  const poList = Array.isArray(pos.data) ? pos.data : [];
  const projectList = Array.isArray(projects.data) ? projects.data : [];
  const cp = computeCashPosition(clientPayments, invoiceList, poList);

  const cards = [
    { label: 'Collected from clients (recorded)', value: cp.collectedFromClients, note: `${cp.collectedCount} client payment record(s)` },
    { label: 'Paid to subs (recorded)', value: cp.paidToSubs, note: `${cp.paidInvoiceCount} invoice(s) with payments` },
    { label: 'Net recorded (collected − paid)', value: cp.netRecorded, note: 'Only when both sides have records' },
    { label: 'Open sub invoices still owed', value: cp.outstandingInvoices, note: `${cp.outstandingCount} open invoice(s)` },
    { label: 'Committed purchase orders', value: cp.committedPos, note: `${cp.committedPoCount} committed PO(s), full PO value` },
  ];

  const byProject = projectList.map((project: any) => {
    const pid = String(project.id);
    const sub = computeCashPosition(
      clientPayments.filter((p: any) => String(p.projectId) === pid),
      invoiceList.filter((i: any) => String(i.projectId) === pid),
      poList.filter((p: any) => String(p.projectId) === pid),
    );
    return { project, sub };
  }).filter(({ sub }) =>
    sub.collectedCount + sub.paidInvoiceCount + sub.outstandingCount + sub.committedPoCount > 0);

  return (
    <div className="space-y-6">
      <Card className="bg-yellow-50 border-yellow-200">
        <CardContent className="p-4 text-sm text-gray-700">
          This is cash <strong>recorded in SkyelineOS</strong>, not a bank balance — no bank
          account is connected, and nothing here is a forecast. If a payment was never
          entered in the app, it is not in these numbers.
          {cp.excludedRecords > 0 && (
            <> {cp.excludedRecords} record(s) had a missing or non-numeric amount and were excluded.</>
          )}
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {cards.map((c) => (
          <Card key={c.label} className="bg-gray-50">
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium">{c.label}</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">{money(c.value)}</div>
              <p className="text-xs text-muted-foreground mt-1">{c.note}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      <Card className="bg-gray-50">
        <CardHeader>
          <CardTitle>By project</CardTitle>
          <CardDescription>Only projects with recorded money records are listed.</CardDescription>
        </CardHeader>
        <CardContent>
          {byProject.length === 0 ? (
            <p className="text-sm text-gray-600">
              No project has recorded client payments, sub-invoice payments, open invoices,
              or committed POs yet — per-project cash position is unknown, not zero.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-gray-500">
                    <th className="py-2 pr-4">Project</th>
                    <th className="py-2 pr-4">Collected</th>
                    <th className="py-2 pr-4">Paid to subs</th>
                    <th className="py-2 pr-4">Net recorded</th>
                    <th className="py-2">Open invoices</th>
                  </tr>
                </thead>
                <tbody>
                  {byProject.map(({ project, sub }) => (
                    <tr key={project.id} className="border-t">
                      <td className="py-2 pr-4 font-medium">{project.name || 'Unnamed project'}</td>
                      <td className="py-2 pr-4">{money(sub.collectedFromClients)}</td>
                      <td className="py-2 pr-4">{money(sub.paidToSubs)}</td>
                      <td className="py-2 pr-4">{money(sub.netRecorded)}</td>
                      <td className="py-2">{money(sub.outstandingInvoices)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
