// Server-side purchase authorization for an approved selection.
//
// POST /api/projects/:projectId/selections/:selectionId/authorize-purchase
// Staff only (admin/gc/projectManager on an accessible project). This is
// the ONLY path that may stamp purchaseAuthorization:'authorized' —
// firestore.rules deny direct client writes that set it, so the guards
// below cannot be bypassed from the browser:
//   - selection must be exactly approved (not proposed/fulfillment),
//   - not already authorized, not locked, not N/A/TBD,
//   - a vendor must be known (selection, selected option, or every
//     counted item) — missing vendor blocks the PO,
//   - price must be known: unknown is never $0. An explicit confirmed
//     zero needs pricingComplete:true; pricingState:'unknown' or
//     pricingComplete:false always blocks,
//   - spec fields must match the latest approval snapshot; a change
//     since approval needs re-approval first.
// Identity is stamped from auth, never the body. Approval alone never
// authorizes purchase; this route never orders anything or moves money.

import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { requireRole } from '../middleware/rbac';
import { requireProjectAccess } from '../middleware/requireProjectAccess';
import { effectivePipelineStatus, mergeApprovalHistory } from './selectionApproveRoute';
import { selectionInternalRef } from './selectionInternal';

export interface PurchaseBlocker { code: string; message: string }

const clean = (v: any): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : null;
const num = (v: any): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

function countedItems(sel: any): any[] {
  const items = Array.isArray(sel?.items) ? sel.items.filter((i: any) => i && typeof i === 'object') : [];
  const approved = items.filter((i: any) => i.status === 'approved');
  return approved.length ? approved : items.filter((i: any) => i.status !== 'removed');
}

function selectedOption(sel: any): { option: any | null; missing: boolean } {
  const options = Array.isArray(sel?.options) ? sel.options : [];
  if (!options.length) return { option: null, missing: false };
  const id = clean(sel?.selectedOptionId);
  if (id) {
    const option = options.find((o: any) => o?.id === id) || null;
    return { option, missing: !option };
  }
  const approved = options.filter((o: any) => o?.status === 'approved');
  return { option: approved.length === 1 ? approved[0] : null, missing: false };
}

/** Known price in dollars, or null when unknown (never silently $0). */
export function knownSelectionPrice(sel: any): number | null {
  if (sel?.pricingState === 'unknown' || sel?.pricingComplete === false) return null;
  const selected = num(sel?.selectedAmount);
  if (selected !== null && selected > 0) return selected;
  const unit = num(sel?.unitPrice);
  if (unit !== null && unit > 0) {
    const qty = num(sel?.quantity);
    if (qty === null) return unit;
    return qty > 0 ? unit * qty : null;
  }
  const { option } = selectedOption(sel);
  if (option) {
    const total = num(option.totalCost);
    if (total !== null && total > 0) return total;
    const per = num(option.costPerUnit);
    if (per !== null && per > 0) return per;
  }
  const items = countedItems(sel);
  if (items.length && items.every((i: any) => (num(i.totalCost) ?? 0) > 0)) {
    return items.reduce((s: number, i: any) => s + Number(i.totalCost), 0);
  }
  // Explicit confirmed zero only.
  if (sel?.pricingComplete === true && selected === 0) return 0;
  if (sel?.pricingComplete === true && option && num(option.totalCost) === 0) return 0;
  return null;
}

export function knownSelectionVendor(sel: any): string | null {
  const direct = clean(sel?.vendor);
  if (direct) return direct;
  const { option } = selectedOption(sel);
  if (clean(option?.vendor)) return clean(option.vendor);
  const items = countedItems(sel);
  if (items.length && items.every((i: any) => clean(i.vendor))) {
    return clean(items[0].vendor);
  }
  return null;
}

const SNAPSHOT_FIELDS = [
  'itemName', 'room', 'category', 'vendor', 'sku', 'manufacturer',
  'unitPrice', 'quantity', 'selectedAmount', 'leadTimeDays',
] as const;

export function changedSinceApprovalFields(sel: any, internal: any): string[] {
  const history = mergeApprovalHistory(internal?.approvalHistory, sel?.approvalHistory);
  const snap = history[history.length - 1]?.snapshot;
  if (!snap) return [];
  const norm = (v: any) => (v === '' || v === 0 ? null : v ?? null);
  return SNAPSHOT_FIELDS.filter((f) => norm(snap[f]) !== norm(sel?.[f]));
}

export function purchaseAuthorizationBlockers(sel: any, internal: any = {}): PurchaseBlocker[] {
  const out: PurchaseBlocker[] = [];
  if (!sel) return [{ code: 'SELECTION_NOT_FOUND', message: 'Selection not found' }];
  const pipeline = effectivePipelineStatus(sel);
  const approved = pipeline === 'approved'
    || sel.clientApprovalStatus === 'Approved' || sel.status === 'approved';
  if (['ordered', 'delivered', 'installed'].includes(pipeline)) {
    out.push({ code: 'IN_FULFILLMENT', message: `Selection is already ${pipeline}` });
  } else if (!approved) {
    out.push({ code: 'NOT_APPROVED', message: 'Only an approved selection can be authorized for purchase' });
  }
  if (sel.purchaseAuthorization === 'authorized') {
    out.push({ code: 'ALREADY_AUTHORIZED', message: 'Purchase is already authorized for this selection' });
  }
  if (sel.locked === true) out.push({ code: 'LOCKED', message: 'Selection is locked' });
  if (sel.isNotApplicable) out.push({ code: 'NOT_APPLICABLE', message: 'Selection is marked N/A' });
  if (sel.isTBD) out.push({ code: 'TBD', message: 'Selection is still TBD — nothing concrete to order' });
  if (selectedOption(sel).missing) {
    out.push({ code: 'SELECTED_OPTION_MISSING', message: 'The selected option no longer exists on this selection' });
  }
  if (!knownSelectionVendor(sel)) {
    out.push({ code: 'MISSING_VENDOR', message: 'No vendor — cannot issue a PO. Add the vendor first.' });
  }
  if (knownSelectionPrice(sel) === null) {
    out.push({ code: 'UNKNOWN_PRICE', message: 'Price unknown — cannot issue a PO. Confirm pricing first (unknown is not $0).' });
  }
  const changed = changedSinceApprovalFields(sel, internal);
  if (changed.length) {
    out.push({
      code: 'CHANGED_SINCE_APPROVAL',
      message: `Changed since approval (${changed.join(', ')}) — re-approve first`,
    });
  }
  return out;
}

const requirePurchaseAuthorizer = requireRole('admin', 'gc', 'projectManager');

export function registerSelectionPurchaseRoute(
  app: any,
  db: admin.firestore.Firestore,
): void {
  app.post(
    '/api/projects/:projectId/selections/:selectionId/authorize-purchase',
    requirePurchaseAuthorizer,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const projectId = String(req.params.projectId);
        const selectionId = String(req.params.selectionId);
        const uid = String(req.user.uid);
        const name = clean(req.userProfile?.name || req.user?.name);
        const selRef = db.collection('projects').doc(projectId)
          .collection('selections').doc(selectionId);
        const internalRef = selectionInternalRef(db, projectId, selectionId);
        const outcome = await db.runTransaction(async (tx: any) => {
          const [selSnap, internalSnap] = await Promise.all([tx.get(selRef), tx.get(internalRef)]);
          if (!selSnap.exists) {
            return { status: 404, body: { error: 'Selection not found', code: 'SELECTION_NOT_FOUND' } };
          }
          const sel = selSnap.data() || {};
          const internal = internalSnap.exists ? internalSnap.data() || {} : {};
          const blockers = purchaseAuthorizationBlockers(sel, internal);
          if (blockers.length) {
            return {
              status: 409,
              body: {
                error: blockers.map((b) => b.message).join('; '),
                code: blockers[0].code,
                blockers,
              },
            };
          }
          const nowIso = new Date().toISOString();
          const stamp = {
            purchaseAuthorization: 'authorized',
            purchaseAuthorizedBy: uid,
            purchaseAuthorizedByName: name,
            purchaseAuthorizedAt: nowIso,
            updatedAt: FieldValue.serverTimestamp(),
          };
          tx.update(selRef, stamp);
          tx.set(internalRef, {
            purchaseAuthorizationAudit: {
              authorizedBy: uid,
              authorizedByName: name,
              authorizedByEmail: clean(req.user?.email || req.userProfile?.email),
              authorizedAtIso: nowIso,
              vendor: knownSelectionVendor(sel),
              price: knownSelectionPrice(sel),
            },
          }, { merge: true });
          return {
            status: 200,
            body: {
              ok: true, selectionId,
              purchaseAuthorization: 'authorized',
              purchaseAuthorizedBy: uid,
              purchaseAuthorizedByName: name,
              purchaseAuthorizedAt: nowIso,
            },
          };
        });
        return res.status(outcome.status).json(outcome.body);
      } catch (e: any) {
        console.error('[selection-purchase] error:', e?.message || e);
        return res.status(500).json({ error: 'Failed to authorize purchase' });
      }
    },
  );
}
