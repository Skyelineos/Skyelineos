// ClientBidConfirm — the client's side of the simple award flow (Dec 2026).
//
// Lists the awarded bids the GC has made visible to this client, one per
// trade, with a single Confirm button each. That is the whole tab.
//
// Query shape: projectId + visibleToClient == true, sorted client-side.
// The visibleToClient filter is load-bearing two ways: Firestore rules only
// let the owning client READ bids flagged visibleToClient, and the query
// must carry the same filter or the whole read is denied. The composite
// index (projectId, visibleToClient) is declared in firestore.indexes.json.
//
// Confirm writes ONLY clientConfirmedAt / clientConfirmedBy — the rules
// clause on bids/{bidId} allows the client to touch exactly those two
// fields on a visible bid, nothing else.

import { useEffect, useMemo, useState } from 'react';
import {
  collection,
  query,
  where,
  onSnapshot,
  doc,
  updateDoc,
  serverTimestamp,
} from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Check, Award } from 'lucide-react';
import type { PortalBid } from '@/components/bidding/types';

function tsMillis(ts: any): number {
  try {
    if (ts?.toMillis) return ts.toMillis();
    if (ts?.toDate) return ts.toDate().getTime();
    if (ts) return new Date(ts).getTime();
  } catch {
    // fall through
  }
  return 0;
}

function fmtDate(ts: any): string {
  const ms = tsMillis(ts);
  if (!ms) return '';
  return new Date(ms).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function ClientBidConfirm({ projectId }: { projectId: string }) {
  const { user } = useAuth();
  const { toast } = useToast();
  const [bids, setBids] = useState<PortalBid[]>([]);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  useEffect(() => {
    if (!projectId) return;
    const q = query(
      collection(db, 'bids'),
      where('projectId', '==', projectId),
      where('visibleToClient', '==', true),
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        const all = snap.docs.map(
          (d) => ({ id: d.id, ...(d.data() as any) }) as PortalBid,
        );
        // Awarded only — the GC's pick per trade is what the client confirms.
        // Sort client-side so the query needs no orderBy index.
        setBids(
          all
            .filter((b) => b.status === 'awarded')
            .sort((a, b) => tsMillis(b.submittedAt) - tsMillis(a.submittedAt)),
        );
      },
      (err) => {
        console.error('[ClientBidConfirm] bids subscription failed', err);
      },
    );
    return unsub;
  }, [projectId]);

  const byTrade = useMemo(() => {
    const m = new Map<string, PortalBid[]>();
    for (const b of bids) {
      const trade = (b.trade || 'Other').trim() || 'Other';
      const list = m.get(trade) || [];
      list.push(b);
      m.set(trade, list);
    }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [bids]);

  const handleConfirm = async (bid: PortalBid) => {
    setConfirmingId(bid.id);
    try {
      await updateDoc(doc(db, 'bids', bid.id), {
        clientConfirmedAt: serverTimestamp(),
        clientConfirmedBy: user?.name || user?.email || 'Client',
      });
      toast({ title: 'Confirmed — thank you' });
    } catch (e: any) {
      toast({
        title: 'Could not confirm',
        description: e.message,
        variant: 'destructive',
      });
    } finally {
      setConfirmingId(null);
    }
  };

  return (
    <div className="p-4 sm:p-6 space-y-4 max-w-3xl">
      <div>
        <h1 className="text-xl font-bold text-gray-900">Bids</h1>
        <p className="text-sm text-gray-500 mt-1">
          The bids your builder has awarded for your home. Please confirm
          each one so work can move forward.
        </p>
      </div>

      {byTrade.length === 0 && (
        <Card>
          <CardContent className="pt-6">
            <p className="text-sm text-gray-600">
              No awarded bids to review yet. Your builder will share them here
              as each trade is awarded.
            </p>
          </CardContent>
        </Card>
      )}

      {byTrade.map(([trade, list]) => (
        <Card key={trade}>
          <CardHeader>
            <CardTitle className="text-base">{trade}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {list.map((bid) => (
              <div
                key={bid.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-200 p-3"
              >
                <div>
                  <p className="font-medium text-gray-900">
                    {bid.subName}
                    {bid.subCompany ? ` · ${bid.subCompany}` : ''}
                  </p>
                  <p className="text-sm text-gray-500">
                    Awarded {fmtDate(bid.awardedAt)}
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  <span className="text-lg font-semibold text-gray-900">
                    ${(bid.totalAmount || 0).toLocaleString()}
                  </span>
                  {bid.clientConfirmedAt ? (
                    <Badge className="bg-emerald-600 hover:bg-emerald-600">
                      <Check className="h-3 w-3 mr-1" />
                      Confirmed {fmtDate(bid.clientConfirmedAt)}
                    </Badge>
                  ) : (
                    <Button
                      size="sm"
                      disabled={confirmingId === bid.id}
                      onClick={() => handleConfirm(bid)}
                    >
                      <Award className="h-4 w-4 mr-1" />
                      Confirm
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
