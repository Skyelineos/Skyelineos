import { useCallback, useEffect, useState } from 'react';
import { authFetch } from '@/lib/authFetch';
import { useAuth } from '@/auth/AuthContext';
import { useToast } from '@/hooks/use-toast';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

// Internal Budget Baseline — staff-only placeholder numbers per trade
// (integer cents server-side; see functions/src/budget/tradeBudgetRoutes.ts
// and docs/internal-budget-baseline.md). These are NEVER billable and
// NEVER a client allowance — the banner below says so in the UI too.
// GC/admin edit; projectManager see-not-edit; designer/client/sub get
// nothing (the API 403s them and this panel renders null).

interface TradeBudgetSlot {
  id: string;
  trade: string;
  costCode: string | null;
  baselineCents: number;
  status: 'placeholder' | 'bidding' | 'awarded';
  awardedCents: number | null;
  awardedBidId: string | null;
  notes?: string;
  revision?: number;
}

interface BudgetLine {
  slotId: string;
  budgetCents: number;
  budgetSource: 'awarded' | 'baseline';
  committedCents: number;
  pendingCents: number;
  actualCents: number;
  paidCents: number;
  remainingCents: number;
  overBudget: boolean;
}

interface Totals {
  slotCount: number;
  awardedCount: number;
  totalBaselineCents: number;
  totalAwardedCents: number;
}

/** Integer cents → "$1,234.56" without float math. */
function fmtCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(cents));
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  const rest = String(abs % 100).padStart(2, '0');
  return `${sign}$${dollars}.${rest}`;
}

/** "1234.56" → 123456 integer cents, or null. No floats involved. */
function parseDollarsToCents(raw: string): number | null {
  const cleaned = raw.trim().replace(/[$,]/g, '');
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!match) return null;
  const dollars = parseInt(match[1], 10);
  const cents = parseInt((match[2] || '').padEnd(2, '0') || '0', 10);
  const total = dollars * 100 + cents;
  return Number.isSafeInteger(total) ? total : null;
}

function normalizeRole(raw: unknown): string {
  const r = String(raw || '').toLowerCase().replace(/_/g, '');
  if (r === 'projectmanager' || r === 'pm') return 'projectManager';
  return r;
}

export default function InternalBudgetBaselinePanel({ projectId }: { projectId: string }) {
  const { user } = useAuth();
  const { toast } = useToast();
  const role = normalizeRole(user?.role);
  const canEdit = role === 'admin' || role === 'gc';
  const canSee = canEdit || role === 'projectManager';

  const [slots, setSlots] = useState<TradeBudgetSlot[]>([]);
  const [lines, setLines] = useState<Record<string, BudgetLine>>({});
  const [totals, setTotals] = useState<Totals | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [newTrade, setNewTrade] = useState('');
  const [newCostCode, setNewCostCode] = useState('');
  const [newBaseline, setNewBaseline] = useState('');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBaseline, setEditBaseline] = useState('');
  const [editStatus, setEditStatus] = useState<'placeholder' | 'bidding' | 'awarded'>('placeholder');
  const [editAwarded, setEditAwarded] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await authFetch(`/api/projects/${projectId}/trade-budgets`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      setSlots(Array.isArray(data.slots) ? data.slots : []);
      setTotals(data.totals || null);
      // Committed vs actual vs remaining per line (POs tied to budget).
      // Best-effort: the baseline still renders if this fails.
      try {
        const cres = await authFetch(`/api/projects/${projectId}/budget-commitments`);
        const cdata = await cres.json().catch(() => ({}));
        if (cres.ok && Array.isArray(cdata.lines)) {
          setLines(Object.fromEntries(cdata.lines.map((l: BudgetLine) => [l.slotId, l])));
        }
      } catch { /* commitments are additive */ }
    } catch (e: any) {
      setError(e?.message || 'Failed to load internal budget baseline');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (canSee && projectId) void load();
  }, [canSee, projectId, load]);

  if (!canSee) return null;

  const addSlot = async () => {
    const baselineCents = parseDollarsToCents(newBaseline);
    if (!newTrade.trim()) {
      toast({ title: 'Trade is required', variant: 'destructive' });
      return;
    }
    if (baselineCents === null) {
      toast({ title: 'Enter a baseline like 125000 or 125000.50', variant: 'destructive' });
      return;
    }
    setSaving(true);
    try {
      const res = await authFetch(`/api/projects/${projectId}/trade-budgets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trade: newTrade.trim(),
          costCode: newCostCode.trim() || null,
          baselineCents,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      setNewTrade('');
      setNewCostCode('');
      setNewBaseline('');
      await load();
    } catch (e: any) {
      toast({ title: e?.message || 'Failed to add slot', variant: 'destructive' });
    } finally {
      setSaving(false);
    }
  };

  const startEdit = (slot: TradeBudgetSlot) => {
    setEditingId(slot.id);
    setEditBaseline((slot.baselineCents / 100).toFixed(2));
    setEditStatus(slot.status);
    setEditAwarded(slot.awardedCents != null ? (slot.awardedCents / 100).toFixed(2) : '');
  };

  const saveEdit = async (slot: TradeBudgetSlot) => {
    const body: Record<string, unknown> = {};
    if (slot.status !== 'awarded') {
      const baselineCents = parseDollarsToCents(editBaseline);
      if (baselineCents === null) {
        toast({ title: 'Enter a baseline like 125000 or 125000.50', variant: 'destructive' });
        return;
      }
      body.baselineCents = baselineCents;
      body.status = editStatus;
      if (editStatus === 'awarded') {
        const awardedCents = parseDollarsToCents(editAwarded);
        if (awardedCents === null) {
          toast({ title: 'Enter the awarded amount to award this slot', variant: 'destructive' });
          return;
        }
        body.awardedCents = awardedCents;
      }
    }
    setSaving(true);
    try {
      const res = await authFetch(`/api/projects/${projectId}/trade-budgets/${slot.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      setEditingId(null);
      await load();
    } catch (e: any) {
      toast({ title: e?.message || 'Failed to save slot', variant: 'destructive' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Internal Budget Baseline</CardTitle>
        <p className="text-sm text-muted-foreground">
          Staff-only placeholder numbers that hold each trade&apos;s slot until bids
          arrive. Never billable, never shown to the client as an allowance.
          {!canEdit && ' You can view this baseline; only GC/admin can edit it.'}
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? (
          <p className="text-sm text-muted-foreground">Loading baseline…</p>
        ) : error ? (
          <p className="text-sm text-red-600">{error}</p>
        ) : (
          <>
            {totals && (
              <div className="flex flex-wrap gap-4 text-sm">
                <span>Baseline total: <strong>{fmtCents(totals.totalBaselineCents)}</strong></span>
                <span>Awarded: <strong>{fmtCents(totals.totalAwardedCents)}</strong>
                  {' '}({totals.awardedCount} of {totals.slotCount} trades)</span>
              </div>
            )}

            {slots.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No trade slots yet.{canEdit ? ' Add the first placeholder below.' : ''}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b text-left text-muted-foreground">
                      <th className="py-2 pr-4">Trade</th>
                      <th className="py-2 pr-4">Cost code</th>
                      <th className="py-2 pr-4">Baseline</th>
                      <th className="py-2 pr-4">Status</th>
                      <th className="py-2 pr-4">Awarded</th>
                      <th className="py-2 pr-4">Committed (POs)</th>
                      <th className="py-2 pr-4">Actual (invoiced)</th>
                      <th className="py-2 pr-4">Remaining</th>
                      {canEdit && <th className="py-2" />}
                    </tr>
                  </thead>
                  <tbody>
                    {slots.map((slot) => (
                      <tr key={slot.id} className="border-b">
                        <td className="py-2 pr-4">{slot.trade}</td>
                        <td className="py-2 pr-4">{slot.costCode || '—'}</td>
                        <td className="py-2 pr-4">
                          {editingId === slot.id && slot.status !== 'awarded' ? (
                            <Input
                              value={editBaseline}
                              onChange={(e) => setEditBaseline(e.target.value)}
                              inputMode="decimal"
                              className="w-32"
                              aria-label="Baseline dollars"
                            />
                          ) : (
                            fmtCents(slot.baselineCents)
                          )}
                        </td>
                        <td className="py-2 pr-4">
                          {editingId === slot.id && slot.status !== 'awarded' ? (
                            <select
                              value={editStatus}
                              onChange={(e) => setEditStatus(e.target.value as typeof editStatus)}
                              className="rounded-md border px-2 py-1"
                              aria-label="Status"
                            >
                              <option value="placeholder">Placeholder</option>
                              <option value="bidding">Bidding</option>
                              <option value="awarded">Awarded</option>
                            </select>
                          ) : (
                            <Badge variant={slot.status === 'awarded' ? 'default' : 'secondary'}>
                              {slot.status}
                            </Badge>
                          )}
                          {editingId === slot.id && editStatus === 'awarded' && slot.status !== 'awarded' && (
                            <Input
                              value={editAwarded}
                              onChange={(e) => setEditAwarded(e.target.value)}
                              inputMode="decimal"
                              placeholder="Awarded $"
                              className="mt-1 w-32"
                              aria-label="Awarded dollars"
                            />
                          )}
                        </td>
                        <td className="py-2 pr-4">
                          {slot.awardedCents != null ? fmtCents(slot.awardedCents) : '—'}
                        </td>
                        <td className="py-2 pr-4">
                          {lines[slot.id] ? (
                            <>
                              {fmtCents(lines[slot.id].committedCents + lines[slot.id].pendingCents)}
                              {lines[slot.id].pendingCents > 0 && (
                                <span className="block text-xs text-muted-foreground">
                                  incl. {fmtCents(lines[slot.id].pendingCents)} sent, unsigned
                                </span>
                              )}
                            </>
                          ) : '—'}
                        </td>
                        <td className="py-2 pr-4">
                          {lines[slot.id] ? (
                            <>
                              {fmtCents(lines[slot.id].actualCents)}
                              <span className="block text-xs text-muted-foreground">
                                {fmtCents(lines[slot.id].paidCents)} paid
                              </span>
                            </>
                          ) : '—'}
                        </td>
                        <td className="py-2 pr-4">
                          {lines[slot.id] ? (
                            <span className={lines[slot.id].overBudget ? 'font-semibold text-red-600' : ''}>
                              {fmtCents(lines[slot.id].remainingCents)}
                              {lines[slot.id].overBudget && (
                                <Badge variant="destructive" className="ml-2">Over budget</Badge>
                              )}
                            </span>
                          ) : '—'}
                        </td>
                        {canEdit && (
                          <td className="py-2">
                            {slot.status === 'awarded' ? (
                              <span className="text-xs text-muted-foreground">Locked (awarded)</span>
                            ) : editingId === slot.id ? (
                              <span className="flex gap-2">
                                <Button size="sm" disabled={saving} onClick={() => void saveEdit(slot)}>
                                  Save
                                </Button>
                                <Button size="sm" variant="outline" disabled={saving}
                                  onClick={() => setEditingId(null)}>
                                  Cancel
                                </Button>
                              </span>
                            ) : (
                              <Button size="sm" variant="outline" onClick={() => startEdit(slot)}>
                                Edit
                              </Button>
                            )}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {canEdit && (
              <div className="flex flex-wrap items-end gap-3 border-t pt-4">
                <div>
                  <Label htmlFor="tb-trade">Trade</Label>
                  <Input id="tb-trade" value={newTrade} onChange={(e) => setNewTrade(e.target.value)}
                    placeholder="Framing" className="w-48" />
                </div>
                <div>
                  <Label htmlFor="tb-cost-code">Cost code (optional)</Label>
                  <Input id="tb-cost-code" value={newCostCode}
                    onChange={(e) => setNewCostCode(e.target.value)} placeholder="06-100" className="w-32" />
                </div>
                <div>
                  <Label htmlFor="tb-baseline">Baseline $</Label>
                  <Input id="tb-baseline" value={newBaseline}
                    onChange={(e) => setNewBaseline(e.target.value)}
                    inputMode="decimal" placeholder="125000" className="w-36" />
                </div>
                <Button disabled={saving} onClick={() => void addSlot()}>Add slot</Button>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
