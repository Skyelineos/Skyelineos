import { useEffect, useMemo, useState } from 'react';
import { Link } from 'wouter';
import {
  collection,
  collectionGroup,
  onSnapshot,
  query,
  where,
  type Query,
} from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { authFetch } from '@/lib/authFetch';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { EmptyState } from '@/components/common/EmptyState';
import {
  ACTION_KIND_LABEL,
  buildActionItems,
  fmtMoney,
  type ActionCenterInput,
  type ActionSeverity,
} from '@/lib/actionCenter';
import { ArrowRight, CheckCircle2, ListChecks } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import type { ActionItem } from '@/lib/actionCenter';

/**
 * Action Center — the dashboard's one ranked exception list.
 *
 * Every row is derived live from Firestore records (see
 * lib/actionCenter.ts for the rules and scoring). There is no dismiss
 * button on purpose: fixing the record is the dismiss. Pay the
 * invoice, award the bid, approve the CO — the next snapshot drops
 * the row.
 *
 * Sources:
 *   - bidRequests (collectionGroup, open) + bids (received)
 *   - selections (collectionGroup, Client-Reviewing or dated)
 *   - changeOrders (pending)
 *   - estimates (sent)            — financial, GC/admin only
 *   - ap_invoices                  — financial, GC/admin only.
 *     ap_invoices has no client read rule today (the AP page reads it
 *     through the API), so this tries a live listener first and falls
 *     back to GET /api/ap/invoices, refetched on window focus. When a
 *     read rule lands, the listener takes over with no code change.
 *
 * A source that errors is reported as "couldn't load" — never silently
 * treated as zero exceptions.
 */

const API_BASE =
  (import.meta as any).env?.VITE_API_BASE_URL || 'https://api-mtph34upva-uc.a.run.app';

type SourceState<T> =
  | { status: 'loading'; rows: T[] }
  | { status: 'ok'; rows: T[] }
  | { status: 'error'; rows: T[] };

const loading = <T,>(): SourceState<T> => ({ status: 'loading', rows: [] });

function useFirestoreRows<T extends Record<string, unknown>>(
  makeQuery: (() => Query) | null,
  mapRow: (id: string, data: Record<string, unknown>, path: string) => T,
  deps: unknown[],
): SourceState<T> {
  const [state, setState] = useState<SourceState<T>>(loading);
  useEffect(() => {
    if (!makeQuery) {
      setState({ status: 'ok', rows: [] });
      return;
    }
    setState(loading());
    let unsub: (() => void) | undefined;
    try {
      unsub = onSnapshot(
        makeQuery(),
        (snap) =>
          setState({
            status: 'ok',
            rows: snap.docs.map((d) =>
              mapRow(d.id, d.data() as Record<string, unknown>, d.ref.path),
            ),
          }),
        () => setState((prev) => ({ status: 'error', rows: prev.rows })),
      );
    } catch {
      setState({ status: 'error', rows: [] });
    }
    return () => unsub?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return state;
}

const projectIdFromPath = (path: string) => path.split('/')[1];

/** AP invoices: live listener, API fallback (see header note). */
function useApInvoices(enabled: boolean): SourceState<Record<string, unknown>> & { refresh: () => void } {
  const [state, setState] = useState<SourceState<Record<string, unknown>>>(loading);
  const refreshRef = useState(() => ({ current: () => {} }))[0];
  useEffect(() => {
    if (!enabled) {
      setState({ status: 'ok', rows: [] });
      return;
    }
    setState(loading());
    let cancelled = false;
    let fallback = false;

    const fetchViaApi = async () => {
      try {
        const res = await authFetch(`${API_BASE}/api/ap/invoices?limit=200`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!cancelled) {
          setState({
            status: 'ok',
            rows: Array.isArray(data?.invoices) ? data.invoices : [],
          });
        }
      } catch {
        if (!cancelled) setState((prev) => ({ status: 'error', rows: prev.rows }));
      }
    };
    const onFocus = () => {
      if (fallback) void fetchViaApi();
    };

    const unsub = onSnapshot(
      collection(db, 'ap_invoices'),
      (snap) => {
        if (!cancelled) {
          setState({
            status: 'ok',
            rows: snap.docs.map((d) => ({ id: d.id, ...(d.data() as object) })),
          });
        }
      },
      () => {
        // No client read rule yet — same API the AP page uses.
        fallback = true;
        void fetchViaApi();
      },
    );
    window.addEventListener('focus', onFocus);
    refreshRef.current = () => { if (fallback) void fetchViaApi(); };
    return () => {
      cancelled = true;
      unsub();
      window.removeEventListener('focus', onFocus);
    };
  }, [enabled]);
  return { ...state, refresh: () => refreshRef.current() };
}

const SEVERITY_TONE: Record<ActionSeverity, 'bad' | 'waiting' | 'neutral'> = {
  critical: 'bad',
  high: 'waiting',
  medium: 'neutral',
};


const todayLocal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function LogPaymentForm({ item, onDone, onCancel }: {
  item: ActionItem;
  onDone: (warning?: string) => void;
  onCancel: () => void;
}) {
  const [date, setDate] = useState(todayLocal());
  const [payer, setPayer] = useState<'skyeline' | 'homeowner' | 'other'>('skyeline');
  const [amount, setAmount] = useState(item.amount != null ? String(item.amount) : '');
  const [notes, setNotes] = useState('');
  const [ack, setAck] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const waiverMissing = item.lienWaiverReceived !== true;
  const inputCls = 'w-full rounded-md border border-brand-light-gray-blue bg-white px-2 py-1.5 font-sans text-sm text-brand-black';
  const save = async () => {
    const amt = Number(amount);
    if (!date) return setError('Pick the date it was paid.');
    if (!Number.isFinite(amt) || amt <= 0) return setError('Enter an amount greater than $0.');
    if (waiverMissing && !ack) return setError('Confirm the lien waiver is still missing — logging payment does not record one.');
    if (waiverMissing && !notes.trim()) return setError('Notes are required when the waiver is missing — say how you know it was paid.');
    setSaving(true); setError('');
    try {
      const res = await authFetch(`${API_BASE}/api/ap/invoices/${item.apInvoiceId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentLog: { date, payer, amount: amt, notes: notes.trim(), waiverMissingAcknowledged: ack } }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      onDone(data?.warning);
    } catch (e: any) {
      setError(e?.message || 'Could not log the payment.');
    } finally { setSaving(false); }
  };
  return (
    <div className="mb-3 ml-9 rounded-lg border border-brand-light-gray-blue bg-brand-beige/60 p-3" aria-label="Log payment">
      <p className="font-sans text-sm font-semibold text-brand-black">Log payment — {item.title.replace(/^Pay /, '').replace(/^Get lien waiver from /, '')}</p>
      <div className="mt-2 grid grid-cols-2 gap-2 md:grid-cols-4">
        <label className="font-sans text-xs text-brand-dark-gray-blue">Date paid
          <input type="date" className={inputCls} value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label className="font-sans text-xs text-brand-dark-gray-blue">Who paid?
          <select className={inputCls} value={payer} onChange={(e) => setPayer(e.target.value as any)}>
            <option value="skyeline">We paid (Skyeline)</option>
            <option value="homeowner">Homeowner paid</option>
            <option value="other">Someone else</option>
          </select>
        </label>
        <label className="font-sans text-xs text-brand-dark-gray-blue">Amount $
          <input type="number" min="0" step="0.01" className={inputCls} value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <label className="font-sans text-xs text-brand-dark-gray-blue">Notes{waiverMissing ? ' (required — waiver missing)' : ''}
          <input type="text" className={inputCls} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Check #, how you know…" />
        </label>
      </div>
      {payer !== 'skyeline' && (
        <p className="mt-2 font-sans text-xs text-brand-dark-gray-blue">Paid by {payer === 'homeowner' ? 'the homeowner' : 'someone else'}: logged on the invoice only — no Skyeline expense or draw billing is created, so they are not billed twice.</p>
      )}
      {waiverMissing && (
        <label className="mt-2 flex items-start gap-2 font-sans text-xs text-[#8C3226]">
          <input type="checkbox" className="mt-0.5" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          <span>Lien waiver is still missing. Logging this payment does <strong>not</strong> record a waiver — this row stays as a waiver chase until the signed waiver is on file.</span>
        </label>
      )}
      {error && <p className="mt-2 font-sans text-xs text-[#8C3226]" role="alert">{error}</p>}
      <div className="mt-3 flex gap-2">
        <button type="button" disabled={saving} onClick={save} className="rounded-md bg-brand-black px-3 py-1.5 font-sans text-sm font-semibold text-brand-gold disabled:opacity-50">
          {saving ? 'Saving…' : 'Save payment'}
        </button>
        <button type="button" disabled={saving} onClick={onCancel} className="rounded-md border border-brand-light-gray-blue px-3 py-1.5 font-sans text-sm text-brand-black">Cancel</button>
      </div>
    </div>
  );
}

export function ActionCenterCard({
  showFinancials,
}: {
  /** AP + estimates are GC/admin money data; PMs get the ops rows only. */
  showFinancials: boolean;
}) {
  const ap = useApInvoices(showFinancials);
  const { toast } = useToast();
  const [logOpenId, setLogOpenId] = useState<string | null>(null);
  const bidRequests = useFirestoreRows(
    () => query(collectionGroup(db, 'bidRequests'), where('status', '==', 'open')),
    (id, data, path) => ({ id, projectId: projectIdFromPath(path), ...data }),
    [],
  );
  const bids = useFirestoreRows(
    () => query(collection(db, 'bids'), where('status', '==', 'received')),
    (id, data) => ({ id, ...data }),
    [],
  );
  // Two selection lenses merged by id: decisions sitting with the
  // client, and anything carrying a decision due date.
  const selectionsReviewing = useFirestoreRows(
    () =>
      query(
        collectionGroup(db, 'selections'),
        where('lifecycle', '==', 'Client-Reviewing'),
      ),
    (id, data, path) => ({ id, projectId: projectIdFromPath(path), ...data }),
    [],
  );
  const selectionsDated = useFirestoreRows(
    () => query(collectionGroup(db, 'selections'), where('dueDate', '!=', null)),
    (id, data, path) => ({ id, projectId: projectIdFromPath(path), ...data }),
    [],
  );
  const changeOrders = useFirestoreRows(
    () => query(collection(db, 'changeOrders'), where('status', '==', 'pending')),
    (id, data) => ({ id, ...data }),
    [],
  );
  const estimates = useFirestoreRows(
    showFinancials
      ? () => query(collection(db, 'estimates'), where('status', '==', 'sent'))
      : null,
    (id, data) => ({ id, ...data }),
    [showFinancials],
  );

  const sources: Array<[string, SourceState<Record<string, unknown>>]> = [
    ['payables', ap],
    ['bid requests', bidRequests],
    ['bids', bids],
    ['selections', selectionsReviewing],
    ['selection dates', selectionsDated],
    ['change orders', changeOrders],
    ['estimates', estimates],
  ];
  const failedSources = sources
    .filter(([, s]) => s.status === 'error')
    .map(([name]) => name);
  const anyLoading = sources.some(([, s]) => s.status === 'loading');

  const { items, total } = useMemo(() => {
    const selectionById = new Map<string, Record<string, unknown>>();
    for (const row of [...selectionsReviewing.rows, ...selectionsDated.rows]) {
      selectionById.set(`${row.projectId}/${row.id}`, row);
    }
    const input = {
      apInvoices: ap.rows,
      bidRequests: bidRequests.rows,
      bids: bids.rows,
      selections: [...selectionById.values()],
      changeOrders: changeOrders.rows,
      estimates: estimates.rows,
    } as unknown as ActionCenterInput;
    return buildActionItems(input, new Date());
  }, [
    ap.rows,
    bidRequests.rows,
    bids.rows,
    selectionsReviewing.rows,
    selectionsDated.rows,
    changeOrders.rows,
    estimates.rows,
  ]);

  return (
    <Card className="rounded-xl bg-brand-cream border-brand-light-gray-blue">
      <CardHeader className="p-4 md:p-6 pb-2 md:pb-3">
        <CardTitle className="flex items-center gap-2 text-fluid-lg text-brand-black">
          <ListChecks className="h-5 w-5 flex-shrink-0 text-brand-gold-dark" />
          <span className="min-w-0">Action Center</span>
          {total > 0 && (
            <StatusBadge
              status={items.some((i) => i.severity === 'critical') ? 'critical' : 'pending'}
              label={`${total} open`}
            />
          )}
        </CardTitle>
        <CardDescription className="text-fluid-sm">
          Ranked by what it costs to wait. Fix the record and the row
          clears itself.
        </CardDescription>
      </CardHeader>
      <CardContent className="p-4 md:p-6 pt-0">
        {anyLoading && items.length === 0 ? (
          <div className="space-y-2" aria-label="Loading action items">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-12 animate-pulse rounded-lg bg-brand-beige" />
            ))}
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            size="compact"
            icon={<CheckCircle2 className="h-5 w-5" />}
            title="All clear"
            description={
              failedSources.length > 0
                ? `Nothing ranked right now — but ${failedSources.join(', ')} couldn't load, so this may be incomplete.`
                : 'No overdue payables, stalled bids, waiting selections, pending change orders, or unanswered estimates.'
            }
            className="border-0 bg-transparent"
          />
        ) : (
          <ol className="divide-y divide-brand-light-gray-blue">
            {items.map((item, idx) => (
              <li key={item.id}>
                <div className="flex items-start">
                <Link
                  href={item.href}
                  className="group flex flex-1 items-start gap-3 py-3 min-w-0 rounded-md px-1 -mx-1 hover:bg-brand-beige/70 transition-colors"
                >
                  <span className="mt-0.5 flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full bg-brand-black font-sans text-xs font-semibold text-brand-gold tabular-nums">
                    {idx + 1}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-sans text-sm font-semibold text-brand-black">
                        {item.title}
                      </span>
                      <StatusBadge
                        status={item.severity}
                        tone={SEVERITY_TONE[item.severity]}
                        label={ACTION_KIND_LABEL[item.kind]}
                      />
                    </span>
                    <span className="mt-0.5 block font-sans text-sm text-brand-dark-gray-blue">
                      {item.consequence}
                    </span>
                  </span>
                  {item.amount != null && (
                    <span className="flex-shrink-0 font-sans text-sm font-semibold text-brand-black tabular-nums">
                      {fmtMoney(item.amount)}
                    </span>
                  )}
                  <ArrowRight className="mt-1 h-4 w-4 flex-shrink-0 text-brand-gold-dark opacity-0 transition-opacity group-hover:opacity-100" />
                </Link>
                {showFinancials && item.apInvoiceId && (item.kind === 'ap_due' || item.kind === 'ap_waiver') && item.apPaymentStatus !== 'paid' && (
                  <button
                    type="button"
                    onClick={() => setLogOpenId(logOpenId === item.id ? null : item.id)}
                    className="mt-3 ml-2 flex-shrink-0 rounded-md border border-brand-gold-dark px-2.5 py-1 font-sans text-xs font-semibold text-brand-black hover:bg-brand-beige"
                  >
                    Log payment
                  </button>
                )}
                </div>
                {logOpenId === item.id && item.apInvoiceId && (
                  <LogPaymentForm
                    item={item}
                    onCancel={() => setLogOpenId(null)}
                    onDone={(warning) => {
                      setLogOpenId(null);
                      ap.refresh();
                      toast({
                        title: 'Payment logged',
                        description: warning || (item.lienWaiverReceived !== true
                          ? 'Recorded on the invoice. Lien waiver is still missing and stays flagged.'
                          : 'Recorded on the invoice.'),
                      });
                    }}
                  />
                )}
              </li>
            ))}
          </ol>
        )}
        {total > items.length && (
          <p className="pt-3 font-sans text-sm text-brand-dark-gray-blue">
            +{total - items.length} more below the top {items.length} — clear
            these and the next ones surface.
          </p>
        )}
        {failedSources.length > 0 && items.length > 0 && (
          <p className="pt-2 font-sans text-xs text-[#8C3226]">
            Couldn&apos;t load {failedSources.join(', ')} — this list may be
            incomplete.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
