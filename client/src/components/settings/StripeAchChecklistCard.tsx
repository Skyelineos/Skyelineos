// Stripe ACH go-live checklist — STAFF ONLY (admin/gc).
//
// Data: GET /api/stripe/ach/checklist (requireFinance server-side; PM,
// client, sub, designer get 403). This card also self-hides for non-finance
// roles so Settings (which PMs can open) never even probes the endpoint —
// but the server check is the real gate, this is just honest UI.
//
// The checklist reports names/status/mode only. There is deliberately NO
// key input here: secret keys go into Google Secret Manager by Tyler
// following docs/STRIPE_ACH_GO_LIVE.md, never into the app, chat, or repo.
// ACH stays disabled by default until every server item passes AND Tyler
// flips STRIPE_ACH_ENABLED last.

import { useCallback, useEffect, useState } from 'react';
import { authFetch } from '@/lib/authFetch';
import { useRoleAccess } from '@/hooks/useRoleAccess';
import {
  Card, CardContent, CardDescription, CardHeader, CardTitle,
} from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  AlertTriangle, CheckCircle2, CircleHelp, Landmark, RefreshCw, XCircle,
} from 'lucide-react';

export interface StripeChecklistItem {
  id: string;
  label: string;
  ok: boolean | null;
  detail: string;
}

export interface StripeChecklist {
  enabled: boolean;
  mode: 'test' | 'live' | null;
  missing: string[];
  problems: string[];
  items: StripeChecklistItem[];
}

/**
 * Defensive normalize of the checklist payload. Anything malformed reads as
 * "not enabled, no items" — the card must never claim ACH is on (or an item
 * passed) from a shape it does not fully recognize.
 */
export function normalizeStripeChecklist(data: any): StripeChecklist {
  const items: StripeChecklistItem[] = Array.isArray(data?.items)
    ? data.items
        .filter((i: any) => i && typeof i.label === 'string')
        .map((i: any) => ({
          id: String(i.id || i.label),
          label: i.label,
          ok: i.ok === true ? true : i.ok === false ? false : null,
          detail: typeof i.detail === 'string' ? i.detail : '',
        }))
    : [];
  return {
    enabled: data?.enabled === true,
    mode: data?.mode === 'test' || data?.mode === 'live' ? data.mode : null,
    missing: Array.isArray(data?.missing)
      ? data.missing.filter((m: any) => typeof m === 'string')
      : [],
    problems: Array.isArray(data?.problems)
      ? data.problems.filter((p: any) => typeof p === 'string')
      : [],
    items,
  };
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; checklist: StripeChecklist };

export function StripeAchChecklistCard() {
  const { canAccessFinancials } = useRoleAccess();
  const staff = canAccessFinancials();
  const [state, setState] = useState<LoadState>({ kind: 'loading' });

  const load = useCallback(async () => {
    setState({ kind: 'loading' });
    try {
      const res = await authFetch('/api/stripe/ach/checklist');
      if (!res.ok) {
        setState({ kind: 'error' });
        return;
      }
      setState({
        kind: 'ready',
        checklist: normalizeStripeChecklist(await res.json().catch(() => null)),
      });
    } catch {
      setState({ kind: 'error' });
    }
  }, []);

  useEffect(() => {
    if (staff) load();
  }, [staff, load]);

  // Staff-only surface: other roles never see it (and the server 403s them).
  if (!staff) return null;

  const checklist = state.kind === 'ready' ? state.checklist : null;
  const modeBadge = !checklist
    ? null
    : checklist.enabled && checklist.mode === 'live'
      ? { text: 'LIVE — real money', className: 'bg-red-600 text-white' }
      : checklist.enabled && checklist.mode === 'test'
        ? { text: 'TEST mode — staff testing only', className: 'bg-amber-500 text-white' }
        : { text: 'OFF — disabled by default', className: 'bg-gray-500 text-white' };

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <Landmark className="w-5 h-5" />
          <CardTitle>Stripe ACH — client bank payments</CardTitle>
          {modeBadge && <Badge className={modeBadge.className}>{modeBadge.text}</Badge>}
          <Button
            size="sm"
            variant="outline"
            className="ml-auto"
            onClick={load}
            disabled={state.kind === 'loading'}
          >
            <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
            Refresh
          </Button>
        </div>
        <CardDescription>
          Go-live checklist for homeowners paying draws by bank (ACH). Staff
          only. Keys are never entered here — they go in Secret Manager per{' '}
          <code>docs/STRIPE_ACH_GO_LIVE.md</code>. Nothing can move money
          while this says OFF.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {state.kind === 'loading' && (
          <p className="text-sm text-gray-500">Checking Stripe configuration…</p>
        )}
        {state.kind === 'error' && (
          <div className="flex items-start gap-2 text-sm text-amber-800">
            <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
            <span>
              Could not load the checklist. Treat bank payments as OFF until
              this loads cleanly.
            </span>
          </div>
        )}
        {checklist && (
          <div className="space-y-3">
            {checklist.problems.length > 0 && (
              <div className="px-4 py-3 rounded-lg bg-red-50 border border-red-200 text-sm text-red-800">
                {checklist.problems.map((p) => (
                  <p key={p}>{p}. ACH stays off until this is fixed.</p>
                ))}
              </div>
            )}
            <ul className="space-y-2">
              {checklist.items.map((item) => (
                <li key={item.id} className="flex items-start gap-2 text-sm">
                  {item.ok === true ? (
                    <CheckCircle2 className="w-4 h-4 flex-shrink-0 mt-0.5 text-emerald-600" />
                  ) : item.ok === false ? (
                    <XCircle className="w-4 h-4 flex-shrink-0 mt-0.5 text-red-600" />
                  ) : (
                    <CircleHelp className="w-4 h-4 flex-shrink-0 mt-0.5 text-gray-400" />
                  )}
                  <span>
                    <span className="font-medium text-gray-900">{item.label}</span>
                    {item.ok === null && (
                      <span className="text-gray-400"> (confirm manually)</span>
                    )}
                    {item.detail && (
                      <span className="block text-xs text-gray-500 mt-0.5">
                        {item.detail}
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
            <p className="text-xs text-gray-500">
              Order matters: set up Stripe in test mode first, prove a test
              payment end to end, then swap in live keys and flip{' '}
              <code>STRIPE_ACH_ENABLED</code> to <code>true</code> last. To
              stop new bank debits at any time, set it to anything else —
              payments already processing still record when they settle.
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
