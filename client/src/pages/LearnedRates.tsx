import React, { useEffect, useMemo, useState } from 'react';
import { filterRowsForActiveOrg } from '@/lib/settingsDoc';
import { AppLayout } from '@/components/layout/AppLayout';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Card, CardContent } from '@/components/ui/card';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { auth, db } from '@/lib/firebase';
import { useToast } from '@/hooks/use-toast';
import {
  approveRecord,
  assignCostCode,
  decomposeBids,
  rejectRecord,
  summarizeApprovedRates,
  type BidLike,
  type CostCodeLike,
  type LearnedRateRecord,
  type LearnedRateStatus,
} from '@/lib/learnedRates/learnedRates';

/**
 * Learned Rates — price book from real bids, human-approved only.
 *
 * Staff-only (admin/gc): route RoleGuard in App.tsx + firestore.rules
 * `learnedRates` isGCOnly() (PM/client/sub/designer cannot read or write).
 *
 * Flow: "Scan awarded + manual bids" decomposes those bids into PENDING
 * candidate records (deterministic ids, existing records are skipped, so a
 * re-scan never overwrites a human decision). A person then approves or
 * rejects each candidate. Approved records form the reference price book
 * shown at the bottom. Nothing here writes a price into an estimate —
 * automation proposes, a human disposes.
 */

const money = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });

type Filter = LearnedRateStatus | 'all';

export default function LearnedRates() {
  const { toast } = useToast();
  const [records, setRecords] = useState<LearnedRateRecord[]>([]);
  const [codes, setCodes] = useState<CostCodeLike[]>([]);
  const [codesLoaded, setCodesLoaded] = useState(false);
  const [filter, setFilter] = useState<Filter>('pending');
  const [search, setSearch] = useState('');
  const [scanning, setScanning] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(
    () =>
      onSnapshot(
        collection(db, 'learnedRates'),
        (snap) =>
          setRecords(filterRowsForActiveOrg(snap.docs.map((d) => ({ ...(d.data() as LearnedRateRecord), id: d.id })))),
        (e) => console.error('[LearnedRates] rates listener failed', e)
      ),
    []
  );
  useEffect(
    () =>
      onSnapshot(
        collection(db, 'costCodes'),
        (snap) => {
          setCodes(
            filterRowsForActiveOrg(snap.docs.map((d) => d.data() as CostCodeLike))
              .filter((c) => typeof c.code === 'string' && c.code && c.active !== false)
              .sort((a, b) => a.code.localeCompare(b.code))
          );
          setCodesLoaded(true);
        },
        (e) => console.error('[LearnedRates] cost codes listener failed', e)
      ),
    []
  );

  const counts = useMemo(
    () => ({
      pending: records.filter((r) => r.status === 'pending').length,
      approved: records.filter((r) => r.status === 'approved').length,
      rejected: records.filter((r) => r.status === 'rejected').length,
      all: records.length,
    }),
    [records]
  );

  const visible = useMemo(() => {
    const s = search.toLowerCase();
    return records
      .filter((r) => filter === 'all' || r.status === filter)
      .filter(
        (r) =>
          !s ||
          `${r.costCode || ''} ${r.costCodeItem || ''} ${r.description} ${r.vendorName || ''} ${r.trade || ''} ${r.projectName || ''}`
            .toLowerCase()
            .includes(s)
      )
      .sort(
        (a, b) =>
          (a.costCode || 'zz').localeCompare(b.costCode || 'zz') ||
          a.description.localeCompare(b.description)
      );
  }, [records, filter, search]);

  const references = useMemo(() => summarizeApprovedRates(records), [records]);

  const scan = async () => {
    const scannerUid = auth.currentUser?.uid;
    if (!scannerUid) {
      toast({ title: 'Sign in required', variant: 'destructive' });
      return;
    }
    setScanning(true);
    try {
      // Awarded bids + GC-recorded manual bids are the only sources.
      const [awardedSnap, manualSnap] = await Promise.all([
        getDocs(query(collection(db, 'bids'), where('status', '==', 'awarded'))),
        getDocs(query(collection(db, 'bids'), where('submissionMethod', '==', 'manual'))),
      ]);
      const bidsById = new Map<string, BidLike>();
      for (const d of [...awardedSnap.docs, ...manualSnap.docs]) {
        bidsById.set(d.id, { ...(d.data() as BidLike), id: d.id });
      }
      const summary = decomposeBids(Array.from(bidsById.values()), codes);

      // Create-only: skip any id that already exists so approved/rejected
      // decisions survive every re-scan untouched.
      const existing = await Promise.all(
        summary.records.map((r) => getDoc(doc(db, 'learnedRates', r.id)))
      );
      const fresh = summary.records.filter((_, i) => !existing[i].exists());
      // Firestore batches cap at 500 writes.
      for (let i = 0; i < fresh.length; i += 450) {
        const batch = writeBatch(db);
        for (const r of fresh.slice(i, i + 450)) {
          batch.set(doc(db, 'learnedRates', r.id), {
            ...r,
            createdBy: scannerUid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        await batch.commit();
      }
      toast({
        title: `Scan done: ${fresh.length} new pending rate${fresh.length === 1 ? '' : 's'}`,
        description:
          `${summary.bidsLearnable} awarded/manual bids checked, ` +
          `${summary.records.length - fresh.length} already on file, ` +
          `${fresh.filter((r) => r.needsMapping).length} need a cost code assigned. ` +
          'Nothing is approved until you approve it.',
      });
    } catch (e) {
      console.error('[LearnedRates] scan failed', e);
      toast({ title: 'Scan failed', description: String(e), variant: 'destructive' });
    } finally {
      setScanning(false);
    }
  };

  const decide = async (
    r: LearnedRateRecord,
    next: () => LearnedRateRecord
  ) => {
    setBusyId(r.id);
    try {
      const updated = next();
      await updateDoc(doc(db, 'learnedRates', r.id), {
        status: updated.status,
        costCode: updated.costCode,
        costCodeItem: updated.costCodeItem,
        matchMethod: updated.matchMethod,
        matchScore: updated.matchScore,
        needsMapping: updated.needsMapping,
        approvedBy: updated.approvedBy,
        approvedAt: updated.approvedAt,
        rejectedBy: updated.rejectedBy,
        rejectedAt: updated.rejectedAt,
        rejectionReason: updated.rejectionReason,
        updatedAt: serverTimestamp(),
      });
    } catch (e) {
      toast({
        title: 'Could not save',
        description: e instanceof Error ? e.message : String(e),
        variant: 'destructive',
      });
    } finally {
      setBusyId(null);
    }
  };

  const uid = () => auth.currentUser?.uid || '';
  const now = () => new Date().toISOString();

  return (
    <AppLayout>
      <div className="p-4 max-w-6xl mx-auto">
        <div className="flex flex-wrap items-center gap-2 mb-2">
          <h1 className="text-xl font-bold flex-1">Learned Rates</h1>
          <Button onClick={scan} disabled={scanning || !codesLoaded}>
            {scanning ? 'Scanning…' : 'Scan awarded + manual bids'}
          </Button>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          Real prices from bids you awarded or recorded by hand, broken down by
          cost code. Every rate starts as <strong>pending</strong> — it only
          joins the price book when you approve it. Nothing here prices an
          estimate automatically.
        </p>

        <div className="flex flex-wrap items-center gap-2 mb-4">
          {(['pending', 'approved', 'rejected', 'all'] as Filter[]).map((f) => (
            <Button
              key={f}
              size="sm"
              variant={filter === f ? 'default' : 'outline'}
              onClick={() => setFilter(f)}
            >
              {f[0].toUpperCase() + f.slice(1)} ({counts[f]})
            </Button>
          ))}
          <Input
            className="w-56 ml-auto"
            placeholder="Search code, vendor, trade…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        {visible.length === 0 && (
          <Card>
            <CardContent className="py-8 text-center text-sm text-muted-foreground">
              {records.length === 0
                ? 'No rates yet. Run a scan to pull candidates from awarded and manual bids.'
                : 'Nothing matches this filter.'}
            </CardContent>
          </Card>
        )}

        <div className="space-y-2">
          {visible.map((r) => (
            <Card key={r.id}>
              <CardContent className="py-3">
                <div className="flex flex-wrap items-start gap-3">
                  <div className="flex-1 min-w-[220px]">
                    <div className="font-medium">
                      {r.costCode ? `${r.costCode} · ${r.costCodeItem || ''}` : 'No cost code yet'}
                      {r.needsMapping && (
                        <Badge variant="destructive" className="ml-2">needs mapping</Badge>
                      )}
                      {r.matchMethod === 'keyword' && r.status === 'pending' && (
                        <Badge variant="outline" className="ml-2">
                          guessed match {Math.round(r.matchScore * 100)}% — check it
                        </Badge>
                      )}
                    </div>
                    <div className="text-sm">{r.description}</div>
                    <div className="text-xs text-muted-foreground">
                      {r.vendorName || 'Unknown vendor'}
                      {r.trade ? ` · ${r.trade}` : ''}
                      {r.projectName ? ` · ${r.projectName}` : ''} · source:{' '}
                      {r.sourceMethod} bid
                      {r.status === 'approved' && r.approvedAt
                        ? ` · approved ${r.approvedAt.slice(0, 10)}`
                        : ''}
                      {r.status === 'rejected' && r.rejectionReason
                        ? ` · rejected: ${r.rejectionReason}`
                        : ''}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="font-semibold">
                      {money(r.unitRate)} <span className="text-xs font-normal">/ {r.unit}</span>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {r.qty.toLocaleString()} {r.unit} · {money(r.lineTotal)} total
                    </div>
                  </div>
                </div>

                {r.status === 'pending' && (
                  <div className="flex flex-wrap items-center gap-2 mt-3">
                    <select
                      className="border rounded-md h-9 px-2 text-sm bg-background max-w-[320px]"
                      value={r.costCode || ''}
                      disabled={busyId === r.id}
                      onChange={(e) => {
                        const code = codes.find((c) => c.code === e.target.value);
                        if (code) void decide(r, () => assignCostCode(r, code));
                      }}
                      aria-label="Assign cost code"
                    >
                      <option value="">Assign cost code…</option>
                      {codes.map((c) => (
                        <option key={c.code} value={c.code}>
                          {c.code} · {c.item}
                        </option>
                      ))}
                    </select>
                    <Button
                      size="sm"
                      disabled={busyId === r.id || !r.costCode}
                      onClick={() => void decide(r, () => approveRecord(r, uid(), now()))}
                    >
                      Approve
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busyId === r.id}
                      onClick={() => void decide(r, () => rejectRecord(r, uid(), now()))}
                    >
                      Reject
                    </Button>
                    {!r.costCode && (
                      <span className="text-xs text-muted-foreground">
                        Pick a cost code first, then approve.
                      </span>
                    )}
                  </div>
                )}
              </CardContent>
            </Card>
          ))}
        </div>

        {references.length > 0 && (
          <div className="mt-8">
            <h2 className="text-lg font-semibold mb-1">Price book (approved only)</h2>
            <p className="text-sm text-muted-foreground mb-3">
              Reference ranges from rates you approved. A range with a count —
              not an automatic price.
            </p>
            <Card>
              <CardContent className="py-3 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-muted-foreground">
                      <th className="py-1 pr-3">Cost code</th>
                      <th className="py-1 pr-3">Unit</th>
                      <th className="py-1 pr-3">Rates</th>
                      <th className="py-1 pr-3">Low</th>
                      <th className="py-1 pr-3">Median</th>
                      <th className="py-1">High</th>
                    </tr>
                  </thead>
                  <tbody>
                    {references.map((ref) => (
                      <tr key={`${ref.costCode}|${ref.unit}`} className="border-t">
                        <td className="py-1 pr-3">
                          {ref.costCode} · {ref.costCodeItem || ''}
                        </td>
                        <td className="py-1 pr-3">{ref.unit}</td>
                        <td className="py-1 pr-3">{ref.count}</td>
                        <td className="py-1 pr-3">{money(ref.min)}</td>
                        <td className="py-1 pr-3 font-medium">{money(ref.median)}</td>
                        <td className="py-1">{money(ref.max)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </CardContent>
            </Card>
          </div>
        )}
      </div>
    </AppLayout>
  );
}
