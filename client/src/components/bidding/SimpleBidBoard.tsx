// SimpleBidBoard — the one-screen bid board Tyler asked for (Dec 2026).
//
// Bids grouped by trade, side by side with amounts and status, one Award
// button per trade. That is the whole board.
//
// This REPLACES the day-to-day use of the classic Bid Packages tab
// (BidSetGatePanel → BidCoveragePanel → PortalBidsPanel → SsotCurationPanel
// → AddendaManager) for the common job: look at the bids, pick one per
// trade, award it. The classic view is untouched and one click away in
// ProjectBids ("Classic" toggle) for bid packages, coverage, and addenda.
//
// Sources: unlike PortalBidsPanel (which filters submittedViaPortal == true
// only), this board shows every bid that came through any app intake path —
// portal, simple-form, emailed (GmailBidImporter writes bids with
// submissionMethod 'email'), and manual — with a small source badge. The
// query itself keeps PortalBidsPanel's exact shape (projectId +
// submittedViaPortal == true + submittedAt desc) because every intake path
// sets submittedViaPortal: true and the composite index already exists; the
// submissionMethod badge is the discriminator, not a query filter.
//
// Award reuses the existing AwardBidModal + POST /api/bids/award verbatim:
// the D-016 compliance gate, the PM approval queue, the estimate
// reconciliation, budget sync, and PO generation all stay server-side.
// After an award lands, the board flags the bid visibleToClient: true so
// the client can see and confirm it in the client portal (ClientBidConfirm).
// Un-award is a GC/admin-only server call (POST /api/bids/unaward) that
// reverses the award; it does NOT rewrite estimate lines or delete a
// generated PO — Tyler checks the estimate line after an un-award.

import { useEffect, useMemo, useState } from 'react';
import {
  collection,
  query,
  where,
  orderBy,
  onSnapshot,
  doc,
  updateDoc,
  serverTimestamp,
} from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { useAuth } from '@/hooks/use-auth';
import { useRoleAccess } from '@/hooks/useRoleAccess';
import { useToast } from '@/hooks/use-toast';
import { apiRequest } from '@/lib/queryClient';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { AwardBidModal } from './AwardBidModal';
import type { PortalBid, BidRequest } from './types';
import {
  Award,
  Undo2,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  Trophy,
  Mail,
  Globe,
  Pencil,
} from 'lucide-react';

const SOURCE_LABEL: Record<string, string> = {
  portal: 'Portal',
  simple: 'Simple form',
  email: 'Email',
  manual: 'Manual',
};

const SOURCE_ICON: Record<string, typeof Globe> = {
  portal: Globe,
  simple: Pencil,
  email: Mail,
  manual: Pencil,
};

function fmtDate(ts: any): string {
  try {
    const d = ts?.toDate ? ts.toDate() : ts ? new Date(ts) : null;
    if (!d || Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  } catch {
    return '';
  }
}

function fmtMoney(n: number): string {
  return `$${(n || 0).toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;
}

export function SimpleBidBoard({
  projectId,
  projectName,
}: {
  projectId: string;
  projectName?: string;
}) {
  const { user } = useAuth();
  const { hasRole } = useRoleAccess();
  const { toast } = useToast();

  const [bids, setBids] = useState<PortalBid[]>([]);
  const [requests, setRequests] = useState<BidRequest[]>([]);
  const [awardingBid, setAwardingBid] = useState<PortalBid | null>(null);
  const [pendingVisibleBidId, setPendingVisibleBidId] = useState<string | null>(
    null,
  );
  const [unawardingId, setUnawardingId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [expandedBidId, setExpandedBidId] = useState<string | null>(null);
  const [collapsedTrades, setCollapsedTrades] = useState<Record<string, boolean>>(
    {},
  );

  const canAward = hasRole(['admin', 'gc', 'projectManager']);
  const canManage = hasRole(['admin', 'gc']);

  // Same query shape as PortalBidsPanel (projectId + submittedViaPortal +
  // submittedAt desc) so no new composite index is needed — the index for
  // it already exists in firestore.indexes.json. Every intake path sets
  // submittedViaPortal: true (portal form, SimpleBidForm, GmailBidImporter,
  // RecordManualBidModal); the submissionMethod badge is what tells them
  // apart. Legacy bids without the flag are invisible here, same as the
  // classic board.
  useEffect(() => {
    const q = query(
      collection(db, 'bids'),
      where('projectId', '==', projectId),
      where('submittedViaPortal', '==', true),
      orderBy('submittedAt', 'desc'),
    );
    const unsub = onSnapshot(q, (snap) => {
      setBids(
        snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }) as PortalBid),
      );
    });
    return unsub;
  }, [projectId]);

  useEffect(() => {
    const q = query(
      collection(db, 'projects', projectId, 'bidRequests'),
      orderBy('createdAt', 'desc'),
    );
    const unsub = onSnapshot(q, (snap) => {
      setRequests(
        snap.docs.map(
          (d) => ({ id: d.id, ...(d.data() as any) }) as BidRequest,
        ),
      );
    });
    return unsub;
  }, [projectId]);

  // After the award modal closes, wait until the bid snapshot shows
  // 'awarded', then flag it visible to the client. The flag lingers
  // harmlessly if the modal was closed without awarding — it only acts
  // when the bid actually becomes awarded.
  useEffect(() => {
    if (!pendingVisibleBidId) return;
    const bid = bids.find((b) => b.id === pendingVisibleBidId);
    if (!bid) {
      setPendingVisibleBidId(null);
      return;
    }
    if (bid.status !== 'awarded') return;
    if (!bid.visibleToClient) {
      updateDoc(doc(db, 'bids', bid.id), { visibleToClient: true }).catch(
        (e) =>
          console.warn('[SimpleBidBoard] visibleToClient update failed', e),
      );
    }
    setPendingVisibleBidId(null);
  }, [bids, pendingVisibleBidId]);

  const groups = useMemo(() => {
    const m = new Map<string, PortalBid[]>();
    for (const b of bids) {
      const trade = (b.trade || 'Other').trim() || 'Other';
      const list = m.get(trade) || [];
      list.push(b);
      m.set(trade, list);
    }
    const out = [...m.entries()].map(([trade, list]) => ({
      trade,
      bids: [...list].sort(
        (a, b) => (a.totalAmount || 0) - (b.totalAmount || 0),
      ),
      awarded: list.find((b) => b.status === 'awarded') || null,
    }));
    out.sort((a, b) => a.trade.localeCompare(b.trade));
    return out;
  }, [bids]);

  const awardedCount = bids.filter((b) => b.status === 'awarded').length;
  const tradesWithNoBids = requests.filter(
    (r) =>
      r.status === 'open' &&
      !bids.some((b) => (b.trade || '').toLowerCase() === r.trade.toLowerCase()),
  );

  const handleUnaward = async (bid: PortalBid) => {
    if (
      !window.confirm(
        `Un-award ${bid.subName || 'this bid'} (${fmtMoney(
          bid.totalAmount,
        )}) for ${bid.trade}? The bid goes back to received. The estimate line and any generated PO are NOT changed — check the estimate after.`,
      )
    ) {
      return;
    }
    setUnawardingId(bid.id);
    try {
      const resp = await apiRequest('/api/bids/unaward', {
        method: 'POST',
        body: JSON.stringify({
          bidId: bid.id,
          projectId,
          bidRequestId: bid.bidRequestId || '',
        }),
      });
      if (resp && (resp as any).ok) {
        toast({
          title: 'Bid un-awarded',
          description: `${bid.trade} is open again. Check the estimate line — it was not changed.`,
        });
      } else {
        throw new Error((resp as any)?.error || 'Un-award failed');
      }
    } catch (e: any) {
      toast({
        title: 'Un-award failed',
        description: e.message,
        variant: 'destructive',
      });
    } finally {
      setUnawardingId(null);
    }
  };

  const handleMarkConfirmed = async (bid: PortalBid) => {
    setConfirmingId(bid.id);
    try {
      await updateDoc(doc(db, 'bids', bid.id), {
        clientConfirmedAt: serverTimestamp(),
        clientConfirmedBy: user?.name || user?.email || 'GC',
      });
      toast({ title: 'Client confirmation recorded' });
    } catch (e: any) {
      toast({
        title: 'Could not record confirmation',
        description: e.message,
        variant: 'destructive',
      });
    } finally {
      setConfirmingId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-sm text-gray-600">
        <span>
          {groups.length} trade{groups.length === 1 ? '' : 's'} · {bids.length}{' '}
          bid{bids.length === 1 ? '' : 's'} · {awardedCount} awarded
        </span>
      </div>

      {bids.length === 0 && (
        <Card>
          <CardContent className="pt-6">
            <p className="text-sm text-gray-600">
              No bids yet for {projectName || 'this project'}. Share a bid link
              with your subs, or forward a bid email to the estimate builder —
              emailed bids land here too.
            </p>
          </CardContent>
        </Card>
      )}

      {tradesWithNoBids.length > 0 && (
        <Card>
          <CardContent className="pt-6">
            <p className="text-sm text-gray-600">
              Waiting on bids for:{' '}
              {tradesWithNoBids.map((r) => r.trade).join(', ')}.
            </p>
          </CardContent>
        </Card>
      )}

      {groups.map((group) => {
        const lowest = group.bids[0];
        const collapsed = !!collapsedTrades[group.trade];
        return (
          <Card key={group.trade}>
            <CardHeader
              className="cursor-pointer"
              onClick={() =>
                setCollapsedTrades((prev) => ({
                  ...prev,
                  [group.trade]: !prev[group.trade],
                }))
              }
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {collapsed ? (
                    <ChevronRight className="h-4 w-4 text-gray-400" />
                  ) : (
                    <ChevronDown className="h-4 w-4 text-gray-400" />
                  )}
                  <CardTitle className="text-base">{group.trade}</CardTitle>
                  <Badge variant="secondary">
                    {group.bids.length} bid{group.bids.length === 1 ? '' : 's'}
                  </Badge>
                  {group.awarded && (
                    <Badge className="bg-[#C9A96E] text-white hover:bg-[#C9A96E]">
                      Awarded — {fmtMoney(group.awarded.totalAmount)}
                    </Badge>
                  )}
                </div>
                {!group.awarded && lowest && (
                  <span className="text-sm text-gray-500">
                    Lowest {fmtMoney(lowest.totalAmount)}
                  </span>
                )}
              </div>
            </CardHeader>
            {!collapsed && (
              <CardContent className="space-y-3">
                {group.bids.map((bid) => {
                  const isLowest = bid.id === lowest?.id && !group.awarded;
                  const SourceIcon =
                    SOURCE_ICON[bid.submissionMethod || 'portal'] || Globe;
                  const expanded = expandedBidId === bid.id;
                  return (
                    <div
                      key={bid.id}
                      className={`rounded-lg border p-3 ${
                        bid.status === 'awarded'
                          ? 'border-[#C9A96E] bg-amber-50/40'
                          : 'border-gray-200'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <button
                            type="button"
                            className="text-left min-w-0"
                            onClick={() =>
                              setExpandedBidId(expanded ? null : bid.id)
                            }
                          >
                            <span className="font-medium text-gray-900">
                              {bid.subName}
                              {bid.subCompany ? ` · ${bid.subCompany}` : ''}
                            </span>
                            <span className="text-sm text-gray-500">
                              {' '}
                              — {fmtDate(bid.submittedAt)}
                            </span>
                          </button>
                          {isLowest && (
                            <Badge
                              variant="outline"
                              className="text-emerald-700 border-emerald-300"
                            >
                              <Trophy className="h-3 w-3 mr-1" />
                              Lowest
                            </Badge>
                          )}
                          <Badge variant="outline">
                            <SourceIcon className="h-3 w-3 mr-1" />
                            {SOURCE_LABEL[bid.submissionMethod || 'portal'] ||
                              'Portal'}
                          </Badge>
                          <Badge
                            variant={
                              bid.status === 'awarded'
                                ? 'default'
                                : bid.status === 'received'
                                  ? 'secondary'
                                  : 'outline'
                            }
                          >
                            {bid.status === 'awarded'
                              ? 'Awarded'
                              : bid.status === 'received'
                                ? 'Received'
                                : bid.status}
                          </Badge>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-lg font-semibold text-gray-900">
                            {fmtMoney(bid.totalAmount)}
                          </span>
                          {bid.status === 'received' && canAward && (
                            <Button
                              size="sm"
                              onClick={() => setAwardingBid(bid)}
                            >
                              <Award className="h-4 w-4 mr-1" />
                              Award
                            </Button>
                          )}
                          {bid.status === 'awarded' && canManage && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={unawardingId === bid.id}
                              onClick={() => handleUnaward(bid)}
                            >
                              <Undo2 className="h-4 w-4 mr-1" />
                              Un-award
                            </Button>
                          )}
                        </div>
                      </div>

                      {bid.status === 'awarded' && (
                        <div className="mt-2 text-sm">
                          {bid.clientConfirmedAt ? (
                            <span className="text-emerald-700">
                              <Check className="h-4 w-4 inline mr-1" />
                              Client confirmed
                              {bid.clientConfirmedBy
                                ? ` by ${bid.clientConfirmedBy}`
                                : ''}{' '}
                              {fmtDate(bid.clientConfirmedAt)}
                            </span>
                          ) : (
                            <span className="text-amber-700">
                              Awaiting client confirmation — the client sees
                              this in their portal.
                              {canManage && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="ml-2"
                                  disabled={confirmingId === bid.id}
                                  onClick={() => handleMarkConfirmed(bid)}
                                >
                                  Mark client-confirmed
                                </Button>
                              )}
                            </span>
                          )}
                        </div>
                      )}

                      {expanded && (
                        <div className="mt-3 space-y-1 text-sm text-gray-600 border-t pt-2">
                          {bid.notes && <p>{bid.notes}</p>}
                          {bid.subEmail && <p>{bid.subEmail}</p>}
                          {bid.attachments?.length ? (
                            <p>
                              <FileText className="h-4 w-4 inline mr-1" />
                              {bid.attachments.map((a) => (
                                <a
                                  key={a.url}
                                  href={a.url}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-blue-600 underline mr-3"
                                >
                                  {a.name}
                                </a>
                              ))}
                            </p>
                          ) : null}
                          {bid.quoteFile && !bid.attachments?.length ? (
                            <p>
                              <FileText className="h-4 w-4 inline mr-1" />
                              <a
                                href={(bid as any).quoteFile.url}
                                target="_blank"
                                rel="noreferrer"
                                className="text-blue-600 underline"
                              >
                                {(bid as any).quoteFile.name}
                              </a>
                            </p>
                          ) : null}
                        </div>
                      )}
                    </div>
                  );
                })}
              </CardContent>
            )}
          </Card>
        );
      })}

      {awardingBid && (
        <AwardBidModal
          open={!!awardingBid}
          bid={awardingBid}
          onClose={() => {
            // Record which bid the modal was on; the effect above flags it
            // visibleToClient once the award snapshot lands.
            setPendingVisibleBidId(awardingBid.id);
            setAwardingBid(null);
          }}
        />
      )}
    </div>
  );
}
