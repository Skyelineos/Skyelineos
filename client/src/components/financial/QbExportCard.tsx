import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/authFetch';

/**
 * One-way QuickBooks export: preview what would export, then download
 * a CSV/IIF file. Exported records are stamped server-side so the
 * next export only carries new rows (unless re-export is chosen).
 */
export function QbExportCard() {
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { data: preview, refetch } = useQuery<any>({
    queryKey: ['/api/financial/qb-export/preview'],
  });

  const download = async (format: 'csv' | 'iif') => {
    setBusy(true);
    setStatus(null);
    try {
      const res = await authFetch('/api/financial/qb-export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setStatus(body?.error || `Export failed (${res.status}). Nothing was stamped.`);
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `skyelineos-quickbooks.${format}`;
      a.click();
      URL.revokeObjectURL(url);
      setStatus(
        `Exported ${res.headers.get('X-Qb-Export-Rows') ?? '?'} row(s). `
        + 'They are stamped, so the next export carries only new records.',
      );
      refetch();
    } catch {
      setStatus('Export failed — check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const counts = preview?.totalsByType;
  return (
    <Card className="bg-gray-50">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium">QuickBooks export (one-way file)</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-gray-700">
          {counts
            ? `${preview.rowCount} new row(s) ready: ${counts.bill.count} bill(s), `
              + `${counts.bill_payment.count} bill payment(s), ${counts.expense.count} expense(s), `
              + `${counts.invoice.count} client invoice(s), `
              + `${counts.receive_payment.count} payment(s) received. `
              + `${preview.excludedCount} record(s) held back (already exported, in review, or missing amount/date).`
            : 'Export preview is unknown right now — it failed to load.'}
        </p>
        <div className="flex gap-2">
          <Button size="sm" disabled={busy} onClick={() => download('csv')}>
            Download CSV
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => download('iif')}>
            Download IIF (QuickBooks Desktop)
          </Button>
        </div>
        {status && <p className="text-xs text-muted-foreground">{status}</p>}
      </CardContent>
    </Card>
  );
}
