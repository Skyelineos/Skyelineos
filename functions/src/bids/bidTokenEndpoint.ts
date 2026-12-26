// Public token-resolution endpoint for the magic-link bid response flow.
// Per docs/sub-portal-design.md Slice 1.
//
// Flow:
//   1. Sub clicks SMS/email link → /bid/respond/:token
//   2. Frontend calls GET /api/bid-requests/by-token/:token (this endpoint)
//   3. Endpoint resolves the token → returns project + scope info
//   4. If sub not signed in, frontend prompts sign-in / sign-up (preserving the token)
//   5. After sign-in, sub lands on the bid response form
//
// Public: no auth required (the token IS the auth for view-only access).
// Returns only public-safe fields. NEVER returns other vendors' info, internal
// notes, bid amounts from other respondents, or anything that would leak
// competitive bid pricing.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { Timestamp } from 'firebase-admin/firestore';
import { parseExpiryMs } from '../lib/expiry';
import { isBidsWriteSuspended } from '../lib/maintenance';
import { hashBearerToken } from '../lib/tokenHash';
import { sameVendorIdentity } from './vendorTx';

interface PublicBidPlan {
  name: string;
  url: string;          // short-lived (1h) v4 signed read URL when a storagePath
                        // is known; falls back to the stored download URL only
                        // when the plan predates storagePath capture.
  storagePath?: string;
  size?: number;
}

// Redact a bearer token for logging: first/last 4 chars + length. The
// middle — the entropy that makes the token a capability — is never
// written to logs. (SKY-003 round 11, small item.) Exported so other
// routes that mint invite tokens (sendBidRequestRoute) redact the same
// way instead of growing a second copy — round-13 follow-up (F1).
export function redactToken(token: string): string {
  if (typeof token !== 'string' || token.length === 0) return '(empty)';
  if (token.length <= 8) return '…' + token.length + ' chars';
  return token.slice(0, 4) + '…' + token.slice(-4) + ' (len=' + token.length + ')';
}

// Mint a short-lived (1 hour) signed read URL for a plan so a leaked link
// stops working within the hour instead of granting permanent file access.
// Best-effort: if signing fails (missing file / IAM), we fall back to the
// caller-provided long-lived URL so the sub can still see their plans.
async function signPlanUrl(storagePath: string): Promise<string | null> {
  try {
    const file = admin.storage().bucket().file(storagePath);
    const [url] = await file.getSignedUrl({
      action: 'read',
      expires: Date.now() + 60 * 60 * 1000, // 1h
      version: 'v4',
    });
    return url;
  } catch (e: any) {
    console.warn('[bidToken] signed URL failed for', storagePath, e?.message || e);
    return null; // never fall back to a long-lived stored URL
  }
}

// Public-safe shape of a client selection. Subs see only what they need to
// bid against the right product — image, brand, spec — never the allowance
// amount or any other competitive-bid info.
interface PublicSelection {
  id: string;
  category?: string;
  area?: string;
  room?: string;
  productName?: string;
  vendor?: string;
  description?: string;
  imageUrl?: string;
  productUrl?: string;
}

interface PublicBidContext {
  bidRequestId: string;
  projectId: string;
  projectName?: string;
  trade?: string;
  type: 'general' | 'item';
  stage: string;
  selectionTitle?: string;
  selectionSpecs?: string;
  tierGuidance?: { parade: string; midLuxury: string; lowLuxury: string };
  customMessage?: string;
  // Bid-package fields — surfaced so BidRespond can render scope, callouts,
  // and plan downloads above the submission CTA. The token IS the auth: any
  // sub holding a valid invite token to this bidRequest may view these.
  scope?: string;                             // per-trade scope-of-work narrative
  callouts?: string;                          // common notes for all subs on this package
  plans?: PublicBidPlan[];                    // plans / docs the sub should review
  // IA-audit gap #3: selections attached by trade. Subs need these to bid
  // against the actual brand/finish/spec the client picked. Resolved by ID
  // from projects/{id}/selections/{id}; competitive-bid fields are stripped.
  selections?: PublicSelection[];
  dueByDate: string;                          // ISO
  requesterName?: string;
  vendor: {
    vendorName: string;
    email?: string;
    contactId?: string;
    bidStatus: 'pending' | 'viewed' | 'submitted' | 'declined' | 'expired';
    alreadyResponded: boolean;
    bidResponseId?: string;
  };
  tokenExpired: boolean;
}

export function registerBidTokenEndpoint(app: Express, db: admin.firestore.Firestore) {
  app.get('/api/bid-requests/by-token/:token', async (req: any, res: any) => {
    try {
      const { token } = req.params;
      if (!token || typeof token !== 'string' || token.length < 16) {
        console.warn('[bidToken] Rejecting malformed token (len=' + (token?.length ?? 0) + ')');
        return res.status(400).json({ error: 'Invalid token format' });
      }

      // O(1) token lookup. Log only a REDACTED fingerprint — never the
      // full token: the token IS the auth for this view, so printing it
      // would write a bearer capability into Cloud Function logs. The
      // first/last 4 chars + length are enough to cross-reference a
      // 404/410 against bidInviteTokens with staff help.
      // Wave34 hash-at-rest: new docs are keyed by sha256(token).
      // Dual-read the legacy plaintext doc so already-emailed links
      // keep working, and migrate it on use (copy hashed, delete
      // plaintext) so the capability leaves storage. Best-effort:
      // a migration failure never blocks the sub's view.
      const tokenHash = hashBearerToken(token);
      let tokenSnap = await db.collection('bidInviteTokens').doc(tokenHash).get();
      // Wave35: a hashed doc must prove it is the hash doc (tokenHash
      // field matches). Otherwise a leaked doc-id (the hash itself)
      // supplied as the token would fall through to the legacy branch
      // and redeem — hash-at-rest must neutralize a Firestore leak.
      if (tokenSnap.exists && (tokenSnap.data() as any)?.tokenHash !== tokenHash) {
        tokenSnap = null as any;
      }
      let legacyRef: any = null;
      if ((!tokenSnap || !tokenSnap.exists) && tokenHash !== token) {
        const candidateRef = db.collection('bidInviteTokens').doc(token);
        const legacySnap = await candidateRef.get();
        // Legacy means plaintext doc: token field equals the supplied
        // token and no tokenHash stamp. A hashed doc (tokenHash set,
        // no plaintext) is never redeemable via this branch.
        if (legacySnap.exists
          && (legacySnap.data() as any)?.token === token
          && !(legacySnap.data() as any)?.tokenHash) {
          legacyRef = candidateRef;
          tokenSnap = legacySnap;
        }
      }
      if (!tokenSnap || !tokenSnap.exists) {
        console.warn('[bidToken] No bidInviteTokens entry for token=' + redactToken(token));
        return res.status(404).json({
          error: 'This bid invitation is no longer valid. It may have been withdrawn by Skyeline Homes, sent before our portal was live, or the link is from a different project. Contact Skyeline if you believe this is wrong.',
        });
      }
      const tokenData = tokenSnap.data()!;
      const { projectId, bidRequestId, vendorIndex, expiresAt } = tokenData;

      // SKY-003 round 10 (F1): a token doc WITHOUT a valid expiry
      // cannot be redeemed — the old check (`expiresAt &&
      // expiresAt.toMillis() < now`) treated a missing expiry as live,
      // so legacy no-expiry tokens were non-expiring invitations, and
      // a non-Timestamp expiry threw and became a 500. A missing,
      // empty, or unparseable expiry now fails closed with 410 Gone:
      // the link is dead, not merely expired — staff reissue the
      // invitation. A present, parseable expiry in the past keeps the
      // existing behavior (the context below carries tokenExpired:
      // true, which BidRespond renders as the "invitation has expired"
      // card).
      const expiryMs = parseExpiryMs(expiresAt);
      if (expiryMs === null) {
        // SKY-003 round 11 (small item, ChatGPT tenth review): the old
        // warn printed the full token — a bearer capability — into the
        // logs. Log the redacted fingerprint only.
        console.warn('[bidToken] Token has no valid expiry — refusing to redeem: token=' + redactToken(token));
        return res.status(410).json({
          error: 'This bid invitation has no valid expiry and can no longer be used. Contact Skyeline Homes to have the invitation reissued.',
        });
      }
      const now = Timestamp.now();
      const tokenExpired = expiryMs < now.toMillis();
      // Revoked tokens (status stamped, or doc deleted by the delete
      // route) never resolve and are never migrated back to life.
      if ((tokenData as any).status === 'revoked') {
        return res.status(404).json({ error: 'This bid invitation is no longer valid.' });
      }
      // Migrate legacy plaintext -> hashed ONLY for a live token, and
      // atomically: the transaction re-reads the legacy doc, so a
      // revoke/delete landing between the first read and now cannot
      // be resurrected by the migration write. Expired/no-expiry
      // tokens are left untouched (410/expired card above/below).
      // ROLLBACK: pre-Wave34 code reads plaintext doc ids only, so
      // rolling back past this change breaks hashed-only links
      // (new + already-migrated); unmigrated legacy links keep
      // working. A rollback must keep this dual-read or reissue.
      if (legacyRef && !tokenExpired) {
        // Wave35: transaction outcome gates serving — if the token was
        // revoked/deleted/expired between first read and now, do not
        // serve the stale snapshot. A concurrent dispatch refresh of
        // the hashed doc is never clobbered; legacy plaintext is
        // still deleted.
        let migrationVerdict = 'ok' as 'ok' | 'gone';
        try {
          await db.runTransaction(async (tx: any) => {
            const hashedRef = db.collection('bidInviteTokens').doc(tokenHash);
            const fresh = await tx.get(legacyRef);
            const hashed = await tx.get(hashedRef);
            if (!fresh.exists) { migrationVerdict = hashed.exists ? 'ok' : 'gone'; return; }
            const { token: _plaintext, ...rest } = (fresh.data() || {}) as any;
            const freshExpiry = parseExpiryMs(rest.expiresAt);
            if (rest.status === 'revoked' || freshExpiry === null || freshExpiry < Date.now()) {
              migrationVerdict = 'gone';
              return;
            }
            if (hashed.exists) {
              // A hashed doc already exists for this token: it is the
              // authority. Revoked/expired/mismatched hashed doc must
              // not be bypassed by serving (or deleting into) legacy.
              const hd = (hashed.data() || {}) as any;
              const hashedExpiry = parseExpiryMs(hd.expiresAt);
              if (hd.tokenHash !== tokenHash || hd.status === 'revoked'
                || hashedExpiry === null || hashedExpiry < Date.now()
                || hd.projectId !== rest.projectId
                || hd.bidRequestId !== rest.bidRequestId
                || hd.vendorIndex !== rest.vendorIndex) {
                migrationVerdict = 'gone';
                return;
              }
            } else {
              tx.set(hashedRef, { ...rest, tokenHash });
            }
            tx.delete(legacyRef);
          });
        } catch (e: any) {
          // Fail closed: a failed migration tx means we cannot prove
          // the token was not revoked/expired after the first read.
          console.warn('[bidToken] legacy token migration failed:', e?.message || e);
          migrationVerdict = 'gone';
        }
        if ((migrationVerdict as string) === 'gone') {
          return res.status(404).json({ error: 'This bid invitation is no longer valid.' });
        }
      }

      // Load the bid request
      const bidRequestRef = db
        .collection('projects')
        .doc(projectId)
        .collection('bidRequests')
        .doc(bidRequestId);
      const bidRequestSnap = await bidRequestRef.get();
      if (!bidRequestSnap.exists) {
        console.warn('[bidToken] Token resolved but bidRequest missing: project=' + projectId + ' bidRequestId=' + bidRequestId);
        return res.status(404).json({
          error: 'This bid request has been deleted by Skyeline Homes. The invitation is no longer active. Reach out to Skyeline if you have questions.',
        });
      }
      const br = bidRequestSnap.data()!;
      const vendor = (br.vendors as any[])?.[vendorIndex];
      if (!vendor) {
        return res.status(404).json({ error: 'Vendor entry not found on this request' });
      }

      // Load the project for display name (best effort — don't fail if missing)
      let projectName: string | undefined;
      try {
        const projectSnap = await db.collection('projects').doc(projectId).get();
        if (projectSnap.exists) {
          projectName = (projectSnap.data() as any)?.name;
        }
      } catch {
        /* ignore */
      }

      // Mark vendor.bidStatus = 'viewed' if first view + not yet expired/submitted
      //
      // NOTE: FieldValue.serverTimestamp() cannot be used inside an array
      // element — Firestore rejects the whole update if you try. Since we're
      // already inside a Cloud Function (Google's clock), Timestamp.now() is
      // the correct workaround and has the same semantic for our audit needs.
      //
      // SKY-003 round 13 (Fix 4): production write suspension. The
      // viewed flip is a WRITE to the bid request's vendors[] — during
      // the migration window it could be lost when the migration
      // rebuilds vendors[], so it is skipped while the flag is on.
      // The GET itself still serves the invitation (a read); only the
      // flip is suspended. A skipped flip is harmless — the vendor
      // still sees 'pending' and the next unsuspended view flips it.
      if (tokenExpired) {
        // Expired link: minimal stub only. Returning scope/plans/
        // selections + minting fresh signed URLs made expiry cosmetic.
        return res.json({
          bidRequestId, projectId, projectName,
          trade: br.trade || undefined,
          vendor: { vendorName: vendor.vendorName, bidStatus: vendor.bidStatus, alreadyResponded: !!vendor.bidResponseId },
          tokenExpired: true,
        });
      }
      const suspended = await isBidsWriteSuspended(db);
      if (vendor.bidStatus === 'pending' && !tokenExpired && !suspended) {
        // Wave38 bids-overwrite: this flip wrote the WHOLE vendors[]
        // back from the stale read — a concurrent submit/manual
        // recording between read and update was overwritten (row
        // restored to pending, bidResponseId lost). Re-read inside
        // a transaction, re-prove row identity + still-pending on
        // the FRESH array, flip only that row.
        await db.runTransaction(async (tx: any) => {
          const freshSnap = await tx.get(bidRequestRef);
          if (!freshSnap.exists) return;
          const fresh = freshSnap.data() || {};
          const vendorsArr = Array.isArray(fresh.vendors) ? [...fresh.vendors] : [];
          const row = vendorsArr[vendorIndex];
          if (!row || row.bidStatus !== 'pending'
            || !sameVendorIdentity(row, vendor)) return;
          vendorsArr[vendorIndex] = {
            ...row,
            bidStatus: 'viewed',
            viewedAt: Timestamp.now(),
          };
          tx.update(bidRequestRef, { vendors: vendorsArr });
        });
      }

      // Sanitize plans into a minimal public shape — drop storage-internal
      // refs the sub doesn't need, keep download url + filename + size for the
      // UI listing.
      const rawPlans = Array.isArray(br.plans) ? (br.plans as any[]) : [];
      const planPrefix = `projects/${projectId}/`;
      const publicPlans: PublicBidPlan[] = (await Promise.all(
        rawPlans
          .filter(p => p && typeof p.url === 'string' && p.url)
          .map(async p => {
            const storagePath = typeof p.storagePath === 'string' ? p.storagePath : undefined;
            // Only sign objects under THIS project — a stored plan
            // pointing at another project's file must not mint a URL.
            if (storagePath && !storagePath.startsWith(planPrefix)) return null;
            let url: string | null;
            if (storagePath) {
              url = await signPlanUrl(storagePath);
            } else {
              // Legacy plan without storagePath: only Google Storage
              // https URLs, never an arbitrary stored link.
              try {
                const u = new URL(String(p.url));
                url = u.protocol === 'https:'
                  && (u.hostname === 'firebasestorage.googleapis.com' || u.hostname === 'storage.googleapis.com')
                  ? u.href : null;
              } catch { url = null; }
            }
            if (!url) return null;
            return {
              name: typeof p.name === 'string' && p.name ? p.name : 'Plan',
              url,
              storagePath,
              size: typeof p.size === 'number' ? p.size : undefined,
            };
          }),
      )).filter(Boolean) as PublicBidPlan[];

      // Resolve attached selection IDs into public-safe records. The token IS
      // the auth for this view — any sub holding a valid invite token to this
      // bidRequest may see the selections that drive their bid. Allowance
      // amounts and approval status are NEVER returned.
      const selIds: string[] = Array.isArray(br.attachedSelectionIds)
        ? (br.attachedSelectionIds as any[]).filter(x => typeof x === 'string') as string[]
        : [];
      const publicSelections: PublicSelection[] = [];
      if (selIds.length > 0) {
        const fetches = selIds.map(async id => {
          try {
            const snap = await db
              .collection('projects').doc(projectId)
              .collection('selections').doc(id)
              .get();
            if (!snap.exists) return null;
            const d = snap.data() as any;
            const items: any[] = Array.isArray(d.items) ? d.items : [];
            const firstItem = items.find(i => i && i.status !== 'removed') || items[0] || {};
            const parts: string[] = [];
            if (firstItem.size) parts.push(String(firstItem.size));
            if (firstItem.tileLayout) parts.push(`Layout: ${firstItem.tileLayout}`);
            if (firstItem.grout) parts.push(`Grout: ${firstItem.grout}`);
            if (d.area) parts.push(String(d.area));
            if (d.room) parts.push(String(d.room));
            const sel: PublicSelection = {
              id,
              category: typeof d.category === 'string' ? d.category : undefined,
              area: typeof d.area === 'string' ? d.area : undefined,
              room: typeof d.room === 'string' ? d.room : undefined,
              productName: typeof firstItem.productName === 'string' ? firstItem.productName : undefined,
              vendor: typeof firstItem.vendor === 'string' ? firstItem.vendor : undefined,
              description: parts.length > 0 ? parts.join(' · ') : undefined,
              imageUrl: Array.isArray(firstItem.imageUrls) && firstItem.imageUrls[0]
                ? String(firstItem.imageUrls[0])
                : undefined,
              productUrl: typeof firstItem.productUrl === 'string' ? firstItem.productUrl : undefined,
            };
            return sel;
          } catch (e: any) {
            console.warn('[bidToken] selection fetch failed', id, e?.message || e);
            return null;
          }
        });
        const resolved = await Promise.all(fetches);
        for (const r of resolved) if (r) publicSelections.push(r);
      }

      const response: PublicBidContext = {
        bidRequestId,
        projectId,
        projectName,
        trade: br.trade || undefined,
        type: br.type as 'general' | 'item',
        stage: br.stage,
        selectionTitle: br.selectionTitle || undefined,
        selectionSpecs: br.selectionSpecs || undefined,
        tierGuidance: br.tierGuidance || undefined,
        customMessage: br.customMessage || undefined,
        scope: typeof br.scope === 'string' && br.scope ? br.scope : undefined,
        callouts: typeof br.callouts === 'string' && br.callouts ? br.callouts : undefined,
        plans: publicPlans.length > 0 ? publicPlans : undefined,
        selections: publicSelections.length > 0 ? publicSelections : undefined,
        dueByDate: br.dueByDate?.toDate().toISOString(),
        requesterName: br.requesterName || undefined,
        vendor: {
          vendorName: vendor.vendorName,
          email: vendor.email,
          contactId: vendor.contactId,
          bidStatus: vendor.bidStatus,
          alreadyResponded: !!vendor.bidResponseId,
          bidResponseId: vendor.bidResponseId,
        },
        tokenExpired: !!tokenExpired,
      };

      return res.json(response);
    } catch (e: any) {
      console.error('bid-token resolve error:', e);
      return res.status(500).json({ error: e?.message || 'Internal error' });
    }
  });
}
