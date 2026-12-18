// Client invoice builder — pick eligible sub invoices (waiver + PO verified),
// set contract fee, submit to encapsulate. Backend: invoiceBuilderRoutes.
import { useCallback, useEffect, useState } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { useToast } from '@/hooks/use-toast';
import { apiRequest } from '@/lib/queryClient';
import { Receipt, Send, AlertTriangle, CheckCircle2 } from 'lucide-react';

const fmt = (c: number | null | undefined) =>
  c === null || c === undefined ? '—' : '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2 });

const REASON: Record<string, string> = {
  not_approved: 'not approved', lien_waiver_missing: 'no lien waiver',
  po_not_matched: 'no PO matched', po_not_found: 'PO missing',
  po_not_issued: 'PO not issued', po_void: 'PO void',
  po_amount_unknown: 'PO amount unknown', over_po_amount: 'over PO amount',
  already_billed: 'already billed', amount_unknown: 'amount unknown',
  wrong_project: 'other job', not_found: 'missing',
};

export default function InvoiceBuilderPanel({ projectId }: { projectId: string }) {
  const { toast } = useToast();
  const [data, setData] = useState<any>(null);
  const [fee, setFee] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await apiRequest('GET', `/api/projects/${projectId}/invoice-build`);
      const j = await r.json();
      setData(j);
      if (j.build?.totals?.feePct !== null && j.build?.totals?.feePct !== undefined) {
        setFee(String(j.build.totals.feePct));
      }
    } catch { /* panel is additive; draw panel still works */ }
  }, [projectId]);
  useEffect(() => { load(); }, [load]);

  if (!data?.build) return null;
  const { build, items = [] } = data;
  const selected = items.filter((i: any) => i.selected).map((i: any) => i.id);

  const select = async (ids: string[], feePct?: number) => {
    setBusy(true);
    try {
      const r = await apiRequest('POST', `/api/projects/${projectId}/invoice-build/select`,
        { apInvoiceIds: ids, ...(feePct !== undefined ? { feePct } : {}) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({})))?.error || 'Update failed');
      await load();
    } catch (e: any) { toast({ title: e.message, variant: 'destructive' }); }
    setBusy(false);
  };

  const submit = async () => {
    setBusy(true);
    try {
      const r = await apiRequest('POST', `/api/projects/${projectId}/invoice-build/submit`,
        fee === '' ? {} : { feePct: Number(fee) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Submit failed');
      toast({ title: `Invoice submitted — ${fmt(j.totals?.totalCents)} encapsulated` });
      await load();
    } catch (e: any) { toast({ title: e.message, variant: 'destructive' }); }
    setBusy(false);
  };

  return (
    <Card className="mb-4">
      <CardContent className="p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold flex items-center gap-2">
            <Receipt className="w-4 h-4" /> Client invoice builder
            <Badge variant="outline">Draw #{build.drawNumber} · {build.status}</Badge>
          </h3>
          <span className="text-sm text-gray-500">Client sees this build as it grows</span>
        </div>

        <div className="mt-3 space-y-2">
          {items.length === 0 && <p className="text-sm text-gray-500">No sub invoices on this job yet. Subs submit in the portal with PO + signed lien waiver.</p>}
          {items.map((i: any) => (
            <label key={i.id} className="flex flex-wrap items-center gap-2 text-sm border rounded-lg px-3 py-2 min-h-[44px]">
              <input type="checkbox" className="w-5 h-5" disabled={!i.eligible || busy || build.status !== 'open'}
                checked={i.selected}
                onChange={(e) => select(e.target.checked ? [...selected, i.id] : selected.filter((x: string) => x !== i.id))} />
              <span className="font-medium">{i.line?.vendor}</span>
              <span className="text-gray-500">{i.line?.trade} {i.line?.invoiceNumber && `#${i.line.invoiceNumber}`}</span>
              <span className="ml-auto font-semibold">{fmt(i.line?.amountCents)}</span>
              {i.eligible
                ? <span className="text-green-700 flex items-center gap-1"><CheckCircle2 className="w-3.5 h-3.5" /> waiver + PO verified</span>
                : <span className="text-amber-700 flex items-center gap-1"><AlertTriangle className="w-3.5 h-3.5" /> {i.reasons.map((r: string) => REASON[r] || r).join(', ')}</span>}
            </label>
          ))}
        </div>

        <div className="mt-3 flex flex-wrap items-end gap-3 text-sm">
          <div>Subtotal<br /><strong>{fmt(build.totals.subtotalCents)}</strong></div>
          <label>Contract fee %<br />
            <Input className="w-24" inputMode="decimal" value={fee} placeholder="e.g. 10"
              onChange={(e) => setFee(e.target.value)}
              onBlur={() => fee !== '' && select(selected, Number(fee))} />
          </label>
          <div>Fee<br /><strong>{fmt(build.totals.feeCents)}</strong></div>
          <div>Admin<br /><strong>{fmt(build.totals.adminCents)}</strong></div>
          <div>Total to client<br /><strong className="text-base">{fmt(build.totals.totalCents)}</strong></div>
          <Button className="ml-auto min-h-[44px]" disabled={busy || selected.length === 0 || build.status !== 'open'} onClick={submit}>
            <Send className="w-4 h-4 mr-1.5" /> Submit invoice
          </Button>
        </div>
        {build.totals.totalCents === null && selected.length > 0 && (
          <p className="text-xs text-amber-700 mt-2">Set the contract fee % (0 if none) — it is not on the project, so nothing is guessed.</p>
        )}
      </CardContent>
    </Card>
  );
}
