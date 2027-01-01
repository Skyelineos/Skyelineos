const { onRequest } = require("firebase-functions/v2/https");
const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
import { registerIngestionLabOAuth } from './ingestionLab/oauthHandlers';
import { FieldValue } from 'firebase-admin/firestore';
import { registerGmailIngester } from './ingestionLab/gmailIngester';
import { registerDriveIngester } from './ingestionLab/driveIngester';
import { registerUploadEndpoint } from './ingestionLab/uploadEndpoint';
import { registerBrainPass } from './ingestionLab/brainPass';
import { registerPlacesRoutes } from './places/placesRoutes';
import { registerTaskLibrary } from './taskLibrary/routes';
import { registerExtractEstimateRoute } from './estimates/extractEstimateRoute';
import { registerBidCompareRoutes } from './bids/analyzeBidsRoute';
import { registerTaskSignoffRoute } from './tasks/signoffRoute';
import { registerDailyWorkflowRoutes } from './tasks/dailyWorkflowRoute';
import { registerEstimateRoutes }   from './estimates/estimateRoutes';
import { registerExpenseRoutes }    from './expenses/expenseRoutes';
import { registerDrawRoutes }       from './expenses/drawRoutes';
import { registerApRoutes }         from './ap/apRoutes';

// Security middleware — added 2026-07-05 to close IDOR + RBAC gaps flagged in
// security-audit-2026-07-05.md §5 + §6. The legacy /api/** block below only had
// an outer authMiddleware gate; these enforce per-project ownership and
// per-route role checks the same way firestore.rules would for a direct read.
import {
  requireStaff,
  requireGcOnly,
  requireAdmin,
  requireFinance,
  requireBidsStaff,
  requireRole,
} from './middleware/rbac';
import {
  requireProjectAccess,
  requireExpenseProjectAccess,
  requirePoProjectAccess,
} from './middleware/requireProjectAccess';
// P0 isolation round 2 — role/row scoping for Admin SDK routes (mirrors
// firestore.rules read predicates) + the PM project-field allowlist.
import {
  isGcOrAdmin,
  filterTasksForRole,
  filterSelectionsForRole,
  filterPurchaseOrdersForRole,
  isPoSigner,
  splitProjectUpdate,
  changedRejectedProjectFields,
  // P0-4 / P0-5 (isolation round 2b)
  accessibleProjectIds,
  docsForProjects,
  projectsByIds,
  checkStaffProjectWrite,
  changedProtectedContactFields,
  requireAuthorizedStoragePath,
} from './middleware/projectScope';
// Aliased so they cannot collide with any later declaration in this file.
import { normalizeRole as normalizeRoleP0 } from './middleware/rbac';
import { callerCanAccessProject as callerCanAccessProjectP0 } from './middleware/requireProjectAccess';
import { loadProjectContacts } from './contacts/projectContacts';
// P0 round 3 — PM project DTO, contact scoping, social publish routes.
import { sanitizeProjectForRole } from './projects/projectDto';
import { resolveOrgIdForWrite, resolveCallerOrgId, filterDocsForOrg, filterFinancialRowsForOrg, requestedOrgIdFromReq, TenantAuthError, callerStaffOrgOk, singletonScope } from './lib/tenantAuth';
import { isUsableContact } from './contacts/archivedContact';
import { qboConnectionDocId } from './qbo/client';
import { sanitizeSelectionForRole } from './projects/selectionDto';
import {
  splitSelectionInternal, mergeSelectionInternal, selectionInternalRef,
} from './projects/selectionInternal';
import { searchContactsForCaller, callerCanAccessContact } from './contacts/contactScope';
import { registerContactDirectoryRoutes, registerContactCreateRoute } from './contacts/contactRoutes';
// P0 round 4 — selection approve (Blocker C) + portal-invite resolve (Blocker A).
import { registerSelectionApproveRoute } from './projects/selectionApproveRoute';
import { registerSelectionEsignRoutes } from './projects/selectionEsignRoute';
import { registerSelectionPurchaseRoute } from './projects/selectionPurchaseRoute';
import { registerMoodBoardItemReviewRoute } from './projects/moodBoardItemReviewRoute';
import { registerChangeOrderRoutes } from './projects/changeOrderRoutes';
import { registerTradeBudgetRoutes } from './budget/tradeBudgetRoutes';
import { registerPoBudgetRoutes } from './budget/poBudget';
import { registerPortalInviteResolveRoute } from './auth/portalInviteResolveRoute';
import { registerInstagramRoutes } from './social/instagramRoutes';

// Initialize Firebase Admin
admin.initializeApp();
const db = admin.firestore();

const app = express();

app.use(cors({ origin: true }));
// Wave35: rate limiting mounts BEFORE the 30mb body parser — an
// unauthenticated flood must be rejected before we parse/retain up
// to 30MB of JSON per request.
import { rateLimitMiddleware } from './middleware/rateLimit';
import { hashBearerToken, timingSafeStringEqual } from './lib/tokenHash';
import {
  validateQboCallback, isSingleString,
  oauthBindCookie, oauthBindClearCookie, readOauthBindCookie,
} from './lib/oauthValidation';
import { effectiveRole } from './middleware/authMiddleware';
app.use(rateLimitMiddleware);
// ── Auth middleware helper ────────────────────────────────────────────────────
// Verifies the caller's Firebase ID token and populates req.user + req.userProfile.
// Declared up here (rather than inline at first use) so that `app.use('/api', authMiddleware)`
// below can gate the legacy Express routes wholesale. Closes the unauthed
// /api/** exposure called out in docs/Security_Exposure_Assessment.md.
// SKY-003 round 6 (P4): the implementation lives in
// ./middleware/authMiddleware so the cutoff + profile resolution are
// regression-testable without importing this file (which boots the
// whole app at import time). The middleware also enforces the
// emergency session cutoff (auth_time > 1796582400, same as
// firestore.rules:18) — a pre-cutoff session is rejected with 401.
import { createAuthMiddleware } from './middleware/authMiddleware';
const authMiddleware = createAuthMiddleware(db);

// Wave37: auth BEFORE the 30mb parser for non-allowlisted /api paths
// (unauthenticated flood must not be parsed/retained first), and a
// small body cap for public allowlisted posts.
import { normalizeRatePath } from './middleware/rateLimit';
const PUBLIC_API_PATHS = [
  /^\/api\/health$/, /^\/api\/contact$/, /^\/api\/feedback\/guest$/,
  /^\/api\/sms\/(inbound|webhook)$/, /^\/api\/voice\//,
  /^\/api\/bid-requests\/by-token\//, /^\/api\/proposals\/sign\//,
  /^\/api\/trade-progress\/by-token\//,
  /^\/api\/leads\/(intake|public-intake)$/,
  /^\/api\/portal-invites\/resolve$/,
  /^\/api\/(qbo|stripe)\/webhook$/,
  /^\/api\/ingestionlab\/oauth\/(gmail|drive|calendar)\/callback$/,
];
app.use((req: any, res: any, next: any) => {
  const path = normalizeRatePath(String(req.path || req.url || ''));
  const isPublic = PUBLIC_API_PATHS.some((re) => re.test(path));
  if (isPublic && req.method === 'POST') {
    const len = Number(req.headers?.['content-length'] || 0);
    const cap = /^\/api\/trade-progress\/by-token\//.test(path) ? 8 * 1024 * 1024 : 256 * 1024;
    if (len > cap) return res.status(413).json({ error: 'Request body too large' });
    return next();
  }
  if (path.startsWith('/api/') && !isPublic && req.method !== 'OPTIONS') {
    return authMiddleware(req, res, next);
  }
  return next();
});

// Raised from the 100kb default so the AI Inbox ingest route can accept
// base64-encoded invoice PDFs / receipt images inline (a ~20MB PDF is ~27MB
// base64). Other routes are unaffected — this is just an upper bound.
// `verify` captures the raw request bytes on `req.rawBody` so webhook
// handlers (currently just the Intuit QBO webhook in qbo/webhookRoute.ts) can
// HMAC-verify the payload Intuit signed. The verify callback runs before the
// JSON parser stores the parsed object on req.body, so we get the exact bytes
// without disabling the global parser.
app.use(express.json({
  limit: '30mb',
  verify: (req: any, _res: any, buf: Buffer) => {
    if (buf && buf.length) req.rawBody = buf;
  },
}));
// Twilio inbound webhooks (STOP/HELP) post application/x-www-form-urlencoded.
app.use(express.urlencoded({ extended: false }));



// ── Public route allowlist ────────────────────────────────────────────────────
// These MUST be registered BEFORE `app.use('/api', authMiddleware)` so they
// bypass the gate. Each has its own out-of-band gating (Twilio signature,
// magic-link token, OAuth state nonce, shared secret, honeypot+validation).
//
//   POST /api/sms/inbound                         Twilio webhook (legacy URL, signed)
//   POST /api/sms/webhook                         Twilio webhook (Phase 1 SMS Agent, signed)
//   GET  /api/bid-requests/by-token/:token        Magic-link landing (token is auth)
//   POST /api/leads/intake                        LEAD_INTAKE_SECRET shared secret
//   POST /api/leads/public-intake                 Honeypot + strict validation
//   POST /api/portal-invites/resolve              Invite token is the capability (minimal prefill, generic 404)
//   GET  /api/ingestionLab/oauth/{gmail|drive}/callback   Google redirect (state nonce gates)
//   GET  /api/health                              Liveness probe
//
// (The QBO OAuth callback is at /qbo/oauth/callback — not under /api — so it's
// outside this gate entirely.)
import { registerContactFormHandler }   from './contactFormHandler';
import { registerGuestFeedbackRoute, registerFeedbackRoutes } from './feedback/feedbackRoutes';
import { registerSmsInboundRoute }      from './notifications/smsInboundRoute';
import { registerBidTokenEndpoint }     from './bids/bidTokenEndpoint';
import { registerLeadIntakeRoute }      from './leads/intakeRoute';
// QBO → Skyeline Customer/Job sync. The webhook POST is a public Intuit
// callback (HMAC-signed) and the staff routes (GET /sync-customers, GET
// /customers, POST /import-customers) verify their own Firebase ID token
// inside the handlers — including the emergency session cutoff via the
// shared isSessionAfterCutoff() helper (SKY-003 round 7, P3) — so they
// live with the other public routes ahead of the `/api` auth gate.
import { registerQboWebhookRoutes }     from './qbo/webhookRoute';
// Skyeline Homes SMS Agent (Phase 1). The webhook is signed by Twilio so it
// lives in the public allowlist alongside /api/sms/inbound. The staff routes
// (/api/sms/send, /api/sms/threads, /api/sms/contacts, /api/sms/generate)
// register AFTER the /api auth gate — see the late-bound section below.
import { registerSmsWebhookRoute }      from './sms/routes';
// Skyeline Homes Voice AI Receptionist (Phase 1) — Twilio voice webhooks.
// Public (Twilio signature is the gate). Mounted BEFORE the /api auth
// middleware so Twilio's POSTs aren't rejected for missing JWTs.
import { registerVoiceRoutes }          from './voice/voiceRoutes';
registerContactFormHandler(app);           // POST /api/contact — public, no auth
registerGuestFeedbackRoute(app);           // POST /api/feedback/guest — public, no auth
registerSmsInboundRoute(app, admin.firestore());
registerSmsWebhookRoute(app, admin.firestore());
registerVoiceRoutes(app, admin.firestore());
registerBidTokenEndpoint(app, admin.firestore());
import { registerTradeProgressPublic, registerTradeProgressStaff } from './tradeProgress/routes';
registerTradeProgressPublic(app, admin.firestore()); // GET/POST /api/trade-progress/by-token/:token
// Proposal e-sign (feat/70-ai): public token view/sign — token is the auth,
// hashed at rest, single-use. Staff link issue/revoke register after gate.
import { registerProposalSignPublicRoutes, registerProposalSignStaffRoutes } from './estimates/proposalSignRoutes';
registerProposalSignPublicRoutes(app, admin.firestore()); // GET/POST /api/proposals/sign/:token
registerLeadIntakeRoute(app, admin.firestore());
registerQboWebhookRoutes(app, admin.firestore()); // POST /api/qbo/webhook + GET /api/qbo/sync-customers
// Stripe ACH webhook (build-only): HMAC signature is the auth, so it mounts
// before the /api gate like the QBO webhook. Rejects 503 until
// STRIPE_WEBHOOK_SECRET exists. See payments/stripeAch.ts.
import { registerStripeWebhookRoute } from './payments/paymentRoutes';
registerStripeWebhookRoute(app, admin.firestore()); // POST /api/stripe/webhook
// P0 round 4 (Blocker A): POST /api/portal-invites/resolve — public (the
// visitor has no account yet). Exact token lookup, pending + unexpired only,
// minimal prefill fields, generic 404 otherwise. Replaces the world-readable
// portalInvites Firestore rule.
registerPortalInviteResolveRoute(app, admin.firestore());

// /api/health stays public (liveness probe).
app.get('/api/health', async (_req: any, res: any) => {
  try {
    await db.collection('_health').doc('test').get();
    res.json({
      status: 'OK',
      timestamp: new Date().toISOString(),
      version: '2.0.0',
      environment: 'Firebase Functions',
      database: 'Firestore',
      endpoints: 'COMPLETE FIREBASE INTEGRATION',
      services: { firestore: 'connected', functions: 'operational', api: 'all_endpoints_active' },
    });
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Health check error:', error);
    res.status(500).json({ status: 'ERROR', timestamp: new Date().toISOString(), error: 'Firestore connection failed' });
  }
});

// ── /api auth gate ────────────────────────────────────────────────────────────
// Everything under /api registered AFTER this line requires a valid Firebase
// ID token (Bearer header). Module-scoped Route.ts files (bids/, contracts/,
// notifications/, qa/, etc.) layer their own role checks on top — this is the
// outer gate that closes the ~46 previously-unauthed legacy routes (lines
// ~50–1340 below) from anonymous internet traffic.
//
// Allowlist for /api paths that MUST stay unauthed even after this gate.
// These are top-level browser redirects (OAuth callbacks) — they can't carry
// a Bearer header, so the upstream state nonce is the gate instead.
const API_AUTH_ALLOWLIST = [
  /^\/ingestionLab\/oauth\/(gmail|drive|calendar)\/callback$/,
];
app.use('/api', (req: any, res: any, next: any) => {
  if (API_AUTH_ALLOWLIST.some((re) => re.test(req.path))) return next();
  return authMiddleware(req, res, next);
});
// Paid-AI/Places buckets key on the VERIFIED uid — mount after the
// auth gate (public/IP buckets run pre-parser above).
import { authenticatedRateLimitMiddleware } from './middleware/rateLimit';
app.use(authenticatedRateLimitMiddleware);

// Ingestion Lab — registered early so the routes sit alongside other /api/**
// routes and resolve before the catch-all 404 below.
// (Note: the gmail/drive OAuth /callback paths are registered ABOVE the gate
// because Google's redirect can't send a Bearer header. The /start paths use
// adminOnly middleware inside oauthHandlers.ts, so going through the gate
// here is correct — admin already has an ID token.)
registerIngestionLabOAuth(app, db);  // /api/ingestionLab/oauth/{gmail|drive}/{start|callback}
registerGmailIngester(app, db);      // POST /api/ingestionLab/ingest/gmail
registerDriveIngester(app, db);      // POST /api/ingestionLab/ingest/drive
registerUploadEndpoint(app, db);     // POST /api/ingestionLab/upload
registerBrainPass(app, db);          // POST /api/ingestionLab/brain/process

// AI Inbox — admin review/approval routes. Approve is the only path that
// writes to QuickBooks, and only after a human confirms.
// See functions/src/aiInbox/.
import { registerAiInboxReviewRoutes } from './aiInbox/reviewRoutes';
registerAiInboxReviewRoutes(app, db); // /api/ai-inbox/{status,:id/approve,:id/reject,:id/reprocess}

// Communication Center AI (Phase 3) — staff-triggered extraction + summaries.
// Suggestions land in a review queue; humans confirm before they become real
// action items / decisions. ANTHROPIC_API_KEY is already bound to `api`.
import { registerCommunicationAiRoutes } from './communications/routes';
registerCommunicationAiRoutes(app, db); // /api/communications/threads/:id/{analyze,summarize} + /summarize-project

import { registerDesignerAiActionsRoute } from './designer/aiActionsRoute';
registerDesignerAiActionsRoute(app, db); // POST /api/designer/ai/:action
import { registerMarketingAiDraftRoute } from './marketing/aiDraftRoute';
registerMarketingAiDraftRoute(app); // POST /api/marketing/ai-draft (GC/admin, drafts only)

// Google Places proxy — address autocomplete for the jobsite "Set pin" flow.
// Key stays server-side (Secret Manager); see places/placesRoutes.ts.
registerPlacesRoutes(app);           // GET /api/places/{autocomplete,details}

// Master Task Library & Project Task Template system. Library CRUD + closeout
// are admin-only; project task generation/editing is GC-level. See
// taskLibrary/routes.ts for the full route map.
registerTaskLibrary(app, db);        // /api/taskLibrary/...
registerExtractEstimateRoute(app, authMiddleware); // POST /api/extract-estimate
registerBidCompareRoutes(app, authMiddleware);
registerTaskSignoffRoute(app, db);   // POST /api/tasks/:taskId/signoff  (GC/PM/admin approval flow)
registerDailyWorkflowRoutes(app, db); // /api/projects/:id/daily-workflow, /api/daily-digest, /api/project-tasks/*, /api/material-orders/*
registerEstimateRoutes(app, db);     // POST /api/estimates/:id/{send-to-client,client-response}
registerExpenseRoutes(app, db);      // /api/expenses/{capture,:id,:id/reconcile} + /api/projects/:id/expenses
registerDrawRoutes(app, db);
import { registerPaymentRoutes } from './payments/paymentRoutes';
registerPaymentRoutes(app, db); // /api/projects/:id/client-invoices/* (incl. ACH intent, 503 until configured)
import { registerInvoiceBuilderRoutes } from './payments/invoiceBuilderRoutes';
registerInvoiceBuilderRoutes(app, db); // /api/projects/:id/invoice-build{,/select,/submit}
registerFeedbackRoutes(app);         // POST /api/feedback (authenticated, with optional screenshot upload)
registerApRoutes(app, db);          // /api/ap/{scan,invoices,:id,summary}
import { registerInvoiceReviewRoutes } from './ap/invoiceReviewQueue';
registerInvoiceReviewRoutes(app, db); // /api/ap/review-queue{,/:id,/approve,/reject} — extraction→human review→AP invoice
registerProposalSignStaffRoutes(app, db); // POST /api/estimates/:id/sign-link{,/revoke}
import { registerCostLedgerRoutes } from './financial/costLedgerRoutes';
registerCostLedgerRoutes(app, db);  // GET /api/financial/cost-ledger + /api/projects/:id/cost-ledger (finance, read-only)
import { registerCashflowForecastRoutes } from './financial/cashflowRoutes';
registerCashflowForecastRoutes(app, db);  // GET /api/financial/cashflow-forecast (finance, read-only)
import { registerQbExportRoutes } from './qbo/exportRoutes';
registerQbExportRoutes(app, db);  // GET /api/financial/qb-export/preview + POST /api/financial/qb-export (finance; stamps exported docs)

// Real Firestore API endpoints
// Global project list — staff only. Clients/subs use per-project endpoints.
// P0-4 (isolation round 2b): was company-wide for any staff role. admin/gc
// still get every project; a PM gets ONLY assigned projects (projects read
// rule: isGCOnly() || pmInList()).
// Wave 7 tenant scan filter: dual-read org filter for whole-collection
// server scans. No memberships = legacy unchanged; skyeline org = skyeline
// + legacy (no-orgId) docs; any other org = only its own docs, legacy
// excluded (filterDocsForOrg legacyOrgId='skyeline'); multi-org without
// selection throws (fail closed 500).
async function orgFilterRows<T extends { orgId?: unknown }>(uid: string, rows: T[], requestedOrgId?: unknown): Promise<T[]> {
  const orgId = await resolveCallerOrgId(db as any, uid, requestedOrgId);
  return filterDocsForOrg(rows, orgId);
}
// Wave17: X-Org-Id selection threaded from the request (header only).
async function orgFilterRowsForReq<T extends { orgId?: unknown }>(req: any, rows: T[]): Promise<T[]> {
  return orgFilterRows(req.user.uid, rows, requestedOrgIdFromReq(req));
}
// Wave38: in-memory createdAt sort (Timestamp | Date | ISO | epoch);
// missing/malformed sorts last, never throws.
function createdAtMs(row: any): number {
  const v = row?.createdAt;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v && typeof v.toMillis === 'function') {
    const ms = v.toMillis();
    return typeof ms === 'number' && Number.isFinite(ms) ? ms : 0;
  }
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'string') {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}
async function orgFilterFinancialForReq<T extends { orgId?: unknown; projectId?: unknown }>(req: any, rows: T[]): Promise<T[]> {
  return orgFilterFinancial(req.user.uid, rows, requestedOrgIdFromReq(req));
}
// Wave 9/15 financial shadow filter: project-org inheritance; legacy-null
// keeps unstamped/legacy rows, drops other-org stamped/inherited rows.
async function orgFilterFinancial<T extends { orgId?: unknown; projectId?: unknown }>(uid: string, rows: T[], requestedOrgId?: unknown): Promise<T[]> {
  const orgId = await resolveCallerOrgId(db as any, uid, requestedOrgId);
  const projSnap = await db.collection('projects').select('orgId').get();
  const map = new Map<string, string | null>(projSnap.docs.map((d: any) => [d.id, typeof d.data()?.orgId === 'string' ? d.data().orgId : null]));
  return filterFinancialRowsForOrg(rows, orgId, map);
}

app.get('/api/projects', requireStaff, async (req: any, res: any) => {
  try {
    const scope = await accessibleProjectIds(db, req.user.uid, req.userProfile?.role);
    const rawRows = scope === 'all'
      ? (await db.collection('projects').get()).docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
      : await projectsByIds(db, scope);
    const rows = await orgFilterRowsForReq(req, rawRows);
    // P0 round 3 (Blocker 1): a PM gets the operational allowlist only.
    const projects = rows.map((p: any) => sanitizeProjectForRole(req.userProfile?.role, p));

    console.log(`📊 Firebase Functions: Retrieved ${projects.length} projects from Firestore`);
    res.json(projects);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Firebase Functions get projects error:', error);
    res.status(500).json({ error: 'Failed to fetch projects' });
  }
});

// Contacts directory — GET /api/contacts + POST /api/contacts/list-unclaimed-subs.
// P0 round 3 (Blocker 5): moved to contacts/contactRoutes.ts. GC/admin keep
// the full directory; a PM gets only contacts on assigned projects (directory
// DTO); list-unclaimed-subs is an exact verified-email match for non-GC.
// Client/sub/designer are 403 on GET /api/contacts via requireStaff.
registerContactDirectoryRoutes(app, db, authMiddleware);

// Project contacts list — anyone with project access can see who's on the team.
// Isolation round (Dec 14 2026, P0 #3): this used to return the WHOLE
// contacts collection (every sub/vendor/client in the company, full docs)
// to any project member, homeowners and subs included. It now returns only
// the contacts linked to THIS project, stripped to directory fields — see
// contacts/projectContacts.ts.
app.get('/api/contacts/project/:projectId', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const projectData = (req as any).project?.data || {};
    const contacts = await loadProjectContacts(db, projectId, projectData);
    res.json(contacts);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Firebase Functions get project contacts error:', error);
    res.status(500).json({ error: 'Failed to fetch project contacts' });
  }
});

// Minimum-data client lookup (isolation round, Dec 14 2026, P0 #1). The
// `clients` collection is GC/admin-only in firestore.rules (client docs have
// no project linkage, so a PM cannot be scoped there). Project screens a PM
// may open (ProjectOverview) still need the homeowner's name/email/phone:
// this returns exactly those three fields for THIS project's sales client,
// to staff who pass requireProjectAccess (admin/gc anywhere, PM only on an
// assigned project). Never the client doc itself.
app.get('/api/projects/:projectId/client-summary', requireStaff, requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectData = (req as any).project?.data || {};
    const salesClientId = projectData.salesClientId ? String(projectData.salesClientId) : '';
    if (!salesClientId) {
      res.json(null);
      return;
    }
    const snap = await db.collection('clients').doc(salesClientId).get();
    if (!snap.exists) {
      res.json(null);
      return;
    }
    const d = snap.data() || {};
    // P0 round 3 (Blocker 1): client contact info (email/phone) is GC/admin
    // only. A PM gets the homeowner's display name; email/phone are blank.
    const gcView = isGcOrAdmin(req.userProfile?.role);
    res.json({
      name: typeof d.name === 'string' ? d.name : '',
      email: gcView && typeof d.email === 'string' ? d.email : '',
      phone: gcView && typeof d.phone === 'string' ? d.phone : '',
    });
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('[client-summary] error:', error);
    res.status(500).json({ error: 'Failed to load client summary' });
  }
});

// Wave33: was a stub returning [] — every project list resolved its PM
// to "Unassigned". Return staff users + PM-tagged contacts (the two id
// spaces assignedProjectManager can hold), name/email/role only.
app.get('/api/project-managers', requireStaff, async (req: any, res: any) => {
  try {
    const pmRole = (v: any) => ['projectmanager', 'pm', 'gc', 'admin', 'team', 'employee']
      .includes(String(v || '').toLowerCase().replace(/_/g, ''));
    const [usersSnap, contactsSnap] = await Promise.all([
      db.collection('users').get(),
      db.collection('contacts').get(),
    ]);
    const byId = new Map<string, any>();
    const add = (id: string, d: any) => {
      if (!byId.has(id)) byId.set(id, {
        id, name: d.name || d.displayName || d.email || 'Unnamed',
        email: d.email || '', role: d.role || d.type || '',
        ...(d.orgId ? { orgId: d.orgId } : {}),
      });
    };
    usersSnap.docs.forEach((d: any) => { const v = d.data(); if (pmRole(v.role) && v.isActive !== false) add(d.id, v); });
    contactsSnap.docs.forEach((d: any) => { const v = d.data(); if ((pmRole(v.role) || pmRole(v.type)) && isUsableContact(v)) add(d.id, v); });
    res.json(await orgFilterRowsForReq(req, Array.from(byId.values())));
  } catch (e) {
    if (e instanceof TenantAuthError) return res.status(403).json({ error: e.message });
    console.error('[project-managers] error:', e);
    res.status(500).json({ error: 'Failed to load project managers' });
  }
});

// Wave33: was a stub returning [] for every caller. Return the
// caller's own notifications (same collection the real center reads).
app.get('/api/notifications', async (req: any, res: any) => {
  try {
    const snap = await db.collection('notifications')
      .where('userId', '==', req.user.uid)
      .orderBy('createdAt', 'desc')
      .limit(50)
      .get();
    res.json(snap.docs.map((d: any) => ({ id: d.id, ...d.data() })));
  } catch (e) {
    console.error('[notifications] error:', e);
    res.status(500).json({ error: 'Failed to load notifications' });
  }
});

// Individual project endpoints
// requireProjectAccess: audit §5 — previously any signed-in user could read any project.
app.get('/api/projects/:id', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = req.params.id;
    
    console.log(`🔍 Firebase Functions: Fetching project ${projectId} from Firestore`);
    
    // Get from Firestore
    const projectRef = db.collection('projects').doc(projectId);
    const projectDoc = await projectRef.get();
    
    if (!projectDoc.exists) {
      console.log(`❌ Project ${projectId} not found in Firestore`);
      return res.status(404).json({ error: 'Project not found' });
    }
    
    // P0 round 3 (Blocker 1): a PM gets the operational allowlist only.
    const project = sanitizeProjectForRole(req.userProfile?.role, {
      id: projectDoc.id,
      ...projectDoc.data()
    });

    console.log(`✅ Successfully retrieved project ${projectId} from Firestore`);
    res.json(project);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Firebase Functions get project error:', error);
    res.status(500).json({ error: 'Failed to fetch project' });
  }
});

// Archive is a project mutation — staff only + project ownership.
app.patch('/api/projects/:id/archive', requireStaff, requireProjectAccess, async (req: any, res: any) => {
  // Wave33: was a no-op fake success — reload resurrected the project.
  try {
    const ref = db.collection('projects').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Project not found' });
    await ref.update({
      status: 'archived',
      isArchived: true,
      archivedAt: FieldValue.serverTimestamp(),
      archivedBy: req.user.uid,
      updatedAt: FieldValue.serverTimestamp(),
    });
    res.json({ success: true, message: 'Project archived successfully' });
  } catch (e) {
    console.error('[archive project] error:', e);
    res.status(500).json({ error: 'Failed to archive project' });
  }
});

// DELETE endpoint for projects - FIXED FOR PRODUCTION
// Audit §6: delete is destructive — admin/gc only (matches firestore.rules `allow delete: if isAdmin()`
// but broaden to gc to match D-001; PM is explicitly excluded from destructive project ops).
app.delete('/api/projects/:id', requireGcOnly, requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = req.params.id;
    
    console.log(`🔥 Firebase Functions: Deleting project ${projectId}`);
    
    // Delete from Firestore
    const projectRef = db.collection('projects').doc(projectId);
    const projectDoc = await projectRef.get();
    
    if (!projectDoc.exists) {
      return res.status(404).json({ 
        success: false, 
        error: 'Project not found' 
      });
    }
    
    // Delete the project document
    await projectRef.delete();
    
    // Also delete related documents (estimates, bids, etc.)
    const batch = db.batch();
    
    // Delete estimates for this project
    const estimatesSnapshot = await db.collection('estimates')
      .where('projectId', '==', parseInt(projectId))
      .get();
    
    estimatesSnapshot.forEach(doc => {
      batch.delete(doc.ref);
    });
    
    // Delete bids for this project
    const bidsSnapshot = await db.collection('bids')
      .where('projectId', '==', parseInt(projectId))
      .get();
    
    bidsSnapshot.forEach(doc => {
      batch.delete(doc.ref);
    });
    
    // Delete tasks for this project
    const tasksSnapshot = await db.collection('tasks')
      .where('projectId', '==', parseInt(projectId))
      .get();
    
    tasksSnapshot.forEach(doc => {
      batch.delete(doc.ref);
    });
    
    // Execute all deletions
    await batch.commit();
    
    console.log(`✅ Successfully deleted project ${projectId} and related data`);
    
    // Return proper JSON response for successful deletion
    res.status(200).json({ 
      success: true, 
      message: `Project ${projectId} deleted successfully`,
      deletedId: parseInt(projectId)
    });
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Firebase Functions delete error:', error);
    res.status(500).json({ 
      success: false, 
      error: 'Failed to delete project' 
    });
  }
});

// Real Firestore project tasks endpoints
// Any project member (client/sub/designer/staff) can reach this route, but
// the ROWS are filtered by role exactly like the `tasks` read rule (P0-2):
// client → visibleToClient only; sub → only tasks assigned to them.
// NOTE: registerDailyWorkflowRoutes() (tasks/dailyWorkflowRoute.ts) registers
// the same path EARLIER, so that handler is the one Express actually runs;
// it applies the same filter. This one stays filtered as defense-in-depth.
app.get('/api/projects/:id/tasks', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = req.params.id;
    const tasksSnapshot = await db.collection('tasks')
      .where('projectId', '==', projectId)
      .get();

    const tasks = filterTasksForRole(
      req.projectRole,
      req.user.uid,
      tasksSnapshot.docs.map((doc: any) => ({ id: doc.id, ...doc.data() })),
    );

    console.log(`📋 Retrieved ${tasks.length} tasks for project ${projectId}`);
    res.json(tasks);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Get project tasks error:', error);
    res.status(500).json({ error: 'Failed to fetch project tasks' });
  }
});

// Same rows as /tasks → same role filter as the `tasks` read rule (P0-2).
app.get('/api/projects/:id/schedule', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = req.params.id;
    const tasksSnapshot = await db.collection('tasks')
      .where('projectId', '==', projectId)
      .get();

    const tasks = filterTasksForRole(
      req.projectRole,
      req.user.uid,
      tasksSnapshot.docs.map((doc: any) => ({ id: doc.id, ...doc.data() })),
    );

    res.json({
      projectId: projectId,
      tasks: tasks,
      dependencies: []
    });
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Get project schedule error:', error);
    res.status(500).json({ error: 'Failed to fetch project schedule' });
  }
});

// Schedule regeneration mutates project data — staff only.
app.post('/api/projects/:id/schedule/generate', requireStaff, requireProjectAccess, (req: any, res: any) => {
  // Wave33: was fake success generating nothing. No client caller;
  // honest 501 until a real generator exists.
  res.status(501).json({ error: 'Schedule generation is not implemented' });
});

app.get('/api/projects/:id/dependencies', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = req.params.id;
    const dependenciesSnapshot = await db.collection('dependencies')
      .where('projectId', '==', projectId)
      .get();
    
    const dependencies = dependenciesSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    }));
    
    res.json(dependencies);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Get project dependencies error:', error);
    res.status(500).json({ error: 'Failed to load records' }); // wave33: error is not empty
  }
});

app.get('/api/projects/:id/photos', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = req.params.id;
    const photosSnapshot = await db.collection('photos')
      .where('projectId', '==', projectId)
      .get();
    
    let photos = photosSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    })) as any[];
    if (req.projectRole === 'client') photos = photos.filter((x:any)=>x.visibleToClient===true && x.approvedByAdmin!==false);
    res.json(photos);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Get project photos error:', error);
    res.status(500).json({ error: 'Failed to load records' }); // wave33: error is not empty
  }
});
app.post('/api/projects/:id/photos', requireProjectAccess, async (req:any,res:any)=>{
  try{
    const {url,storagePath,caption,category,fileName,fileSize,visibleToClient}=req.body||{};
    if(typeof url!=='string'||!url.includes('firebasestorage.googleapis.com')&&!url.includes('storage.googleapis.com')) return res.status(400).json({error:'Photo url must be Firebase Storage'});
    if(typeof storagePath!=='string'||!storagePath.startsWith(`projects/${req.params.id}/photos/`)) return res.status(400).json({error:'Photo storagePath mismatch'});
    const staff=['admin','gc','projectManager'].includes(req.projectRole);
    const orgId=await resolveOrgIdForWrite(db as any,{uid:req.user?.uid,projectId:req.params.id});
    const ref=await db.collection('photos').add({projectId:req.params.id,url,storagePath:typeof storagePath==='string'?storagePath:null,caption:String(caption||'').slice(0,500),category:String(category||'Progress').slice(0,80),fileName:String(fileName||'photo').slice(0,200),fileSize:Number(fileSize)||0,visibleToClient:staff?visibleToClient!==false:false,approvedByAdmin:staff,uploadedBy:req.user?.uid||null,role:req.projectRole||null,...(orgId?{orgId}:{}),createdAt:FieldValue.serverTimestamp(),updatedAt:FieldValue.serverTimestamp()});
    res.status(201).json({id:ref.id});
  }catch(e){res.status(500).json({error:'Failed to save photo'});}
});
async function photoStaffGate(req:any,res:any){
  const snap=await db.collection('photos').doc(req.params.id).get();
  if(!snap.exists){res.status(404).json({error:'Photo not found'});return null;}
  const role=req.userProfile?.role;
  if(!['admin','gc','projectManager'].includes(role)){res.status(403).json({error:'Staff only'});return null;}
  if(role==='projectManager'){
    const proj=await db.collection('projects').doc(String(snap.data()?.projectId||'')).get();
    const assigned=proj.exists?(proj.data()?.assignedUserIds||[]):[];
    if(!assigned.includes(req.user?.uid)){res.status(403).json({error:'Not assigned to this project'});return null;}
  }
  return snap;
}
app.patch('/api/photos/:id/visibility', async(req:any,res:any)=>{const s=await photoStaffGate(req,res);if(!s)return;await s.ref.update({visibleToClient:req.body?.visibleToClient===true,updatedAt:FieldValue.serverTimestamp()});res.json({success:true});});
app.patch('/api/photos/:id/approve', async(req:any,res:any)=>{const s=await photoStaffGate(req,res);if(!s)return;await s.ref.update({approvedByAdmin:true,approvedBy:req.user?.uid||null,updatedAt:FieldValue.serverTimestamp()});res.json({success:true});});
app.delete('/api/photos/:id', async(req:any,res:any)=>{const s=await photoStaffGate(req,res);if(!s)return;await s.ref.delete();res.json({success:true});});
app.post('/api/bids/request-revision', requireGcOnly, async(req:any,res:any)=>{
  const bidId=req.body?.bidId; if(!bidId) return res.status(400).json({error:'Missing bidId'});
  const ref=db.collection('bids').doc(String(bidId)); const snap=await ref.get();
  if(!snap.exists) return res.status(404).json({error:'Bid not found'});
  if(req.body?.projectId && snap.data()?.projectId!==req.body.projectId) return res.status(400).json({error:'Project mismatch'});
  if(['awarded','selected_pending_paperwork'].includes(snap.data()?.status)) return res.status(409).json({error:'Awarded bid cannot request revision; deselect first'});
  await ref.update({status:'revision_requested',revisionRequestedAt:FieldValue.serverTimestamp(),revisionRequestedBy:req.user?.uid||null,updatedAt:FieldValue.serverTimestamp()});
  res.json({ok:true});
});

// Real Firestore estimates endpoints
// Global estimate list reveals contract pricing across all projects.
// P0-4 (isolation round 2b): was requireStaff (any PM read every estimate
// company-wide). The estimates read rule is isGCOnly() (+ the owning client,
// who has per-project routes), so this is now admin/gc only.
// TODO(P0-4): any PM-reachable screen still calling GET /api/estimates now
// gets 403 — intended per D-001 (PMs don't see financials), same call as
// /api/estimates/approved in P0-2.
app.get('/api/estimates', requireGcOnly, async (req: any, res: any) => {
  try {
    const estimatesSnapshot = await db.collection('estimates').get();
    const estimates = await orgFilterFinancialForReq(req, estimatesSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    })));
    
    console.log(`📊 Retrieved ${estimates.length} estimates from Firestore`);
    res.json(estimates);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Get estimates error:', error);
    res.status(500).json({ error: 'Failed to fetch estimates' });
  }
});

// Approved estimates reveal contract pricing. Mirrors the `estimates` read
// rule (P0-2): admin/gc, or the client who owns the project
// (requireProjectAccess already proved ownership). PM/sub/designer → 403
// (D-001: PMs don't see financials).
// TODO(P0-2): DocumentsTab / PurchaseOrdersSection also call
// /api/estimates/approved on the GC documents page, which PMs can open —
// a PM now gets 403 there (the approved-estimate panel renders empty).
// Intended per D-001; revisit if PMs need a price-stripped view.
function canReadApprovedEstimates(req: any): boolean {
  return isGcOrAdmin(req.projectRole) || req.projectRole === 'client';
}

app.get('/api/projects/:id/estimates/approved', requireProjectAccess, async (req: any, res: any) => {
  if (!canReadApprovedEstimates(req)) {
    return res.status(403).json({ error: 'Insufficient permissions' });
  }
  try {
    const projectId = req.params.id;
    const estimatesSnapshot = await db.collection('estimates')
      .where('projectId', '==', projectId)
      .where('status', '==', 'approved')
      .get();
    
    const estimates = estimatesSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    }));
    
    res.json(estimates);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Get approved estimates error:', error);
    res.status(500).json({ error: 'Failed to load records' }); // wave33: error is not empty
  }
});

// Duplicate of the above with :projectId param — same gate.
app.get('/api/estimates/approved/:projectId', requireProjectAccess, async (req: any, res: any) => {
  if (!canReadApprovedEstimates(req)) {
    return res.status(403).json({ error: 'Insufficient permissions' });
  }
  try {
    const projectId = req.params.projectId;
    const estimatesSnapshot = await db.collection('estimates')
      .where('projectId', '==', projectId)
      .where('status', '==', 'approved')
      .get();
    
    const estimates = estimatesSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    }));
    
    res.json(estimates);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Get approved estimates error:', error);
    res.status(500).json({ error: 'Failed to load records' }); // wave33: error is not empty
  }
});

// Real Firestore bids endpoints
// Bids reveal competitive sub pricing — restrict to staff on this project.
// Static GET /api/bids/* routes registered later (my-invite-projects in
// sendBidRequestRoute, trades in bidSolicitationRoutes) must not be
// captured as a projectId here — requireBidsStaff 403'd Sam's
// my-invite-projects call, breaking first-invite visibility for subs
// who are not yet project members (2026-12-21 role audit).
const RESERVED_BID_SEGMENTS = new Set(['my-invite-projects', 'trades', 'solicitations']);
app.get('/api/bids/:projectId', (req: any, res: any, next: any) => {
  if (RESERVED_BID_SEGMENTS.has(req.params.projectId)) return next('route');
  return next();
}, requireBidsStaff, requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = req.params.projectId;
    const bidsSnapshot = await db.collection('bids')
      .where('projectId', '==', projectId)
      .get();
    
    const bids = bidsSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    }));
    
    res.json(bids);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Get bids error:', error);
    res.status(500).json({ error: 'Failed to load records' }); // wave33: error is not empty
  }
});

// Real Firestore trades endpoints
app.get('/api/trades', requireRole('admin','gc','projectManager','designer'), async (req: any, res: any) => {
  try {
    const tradesSnapshot = await db.collection('trades').get();
    // Builder2: mixed-org list — caller sees only own-org (+legacy for
    // the legacy org) trades; another org's taxonomy never leaks.
    const visibleTrades = await orgFilterRowsForReq(req, tradesSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })));

    if (visibleTrades.length === 0) {
      // Return default trades if none exist
      console.log('📋 No trades found, returning default trades');
      const defaultTrades = [
        { id: "1", name: "Electrical", description: "Electrical work", isActive: true },
        { id: "2", name: "Plumbing", description: "Plumbing work", isActive: true },
        { id: "3", name: "HVAC", description: "Heating and cooling", isActive: true },
        { id: "4", name: "Framing", description: "Structural framing", isActive: true },
        { id: "5", name: "Foundation", description: "Foundation work", isActive: true }
      ];
      
      // Optionally seed the database
      const seedOrgId = await resolveOrgIdForWrite(db as any, { uid: req.user?.uid, requestedOrgId: requestedOrgIdFromReq(req) });
      const batch = db.batch();
      defaultTrades.forEach(trade => {
        const tradeRef = db.collection('trades').doc();
        batch.set(tradeRef, {
          ...trade,
          ...(seedOrgId ? { orgId: seedOrgId } : {}),
          createdAt: FieldValue.serverTimestamp()
        });
      });
      await batch.commit();
      
      return res.json(defaultTrades);
    }
    
    const trades = visibleTrades;
    
    console.log(`🔧 Retrieved ${trades.length} trades from Firestore`);
    res.json(trades);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Get trades error:', error);
    res.status(500).json({ error: 'Failed to fetch trades' });
  }
});

// Trade taxonomy mutations — staff only (audit §6).
app.post('/api/trades', requireStaff, async (req: any, res: any) => {
  try {
    const tradeData = req.body;
    
    if (!tradeData.name) {
      return res.status(400).json({ error: 'Trade name is required' });
    }
    
    const { orgId: _tOrgId, ...safeTradeData } = tradeData || {};
    const tradeOrgId = await resolveOrgIdForWrite(db as any, { uid: req.user?.uid, requestedOrgId: requestedOrgIdFromReq(req) });
    const docRef = await db.collection('trades').add({
      ...safeTradeData,
      ...(tradeOrgId ? { orgId: tradeOrgId } : {}),
      isActive: tradeData.isActive !== false,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    
    const tradeDoc = await docRef.get();
    const trade = {
      id: tradeDoc.id,
      ...tradeDoc.data()
    };
    
    console.log(`✅ Created trade: ${trade.name}`);
    res.status(201).json(trade);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Create trade error:', error);
    res.status(500).json({ error: 'Failed to create trade' });
  }
});

app.patch('/api/trades/:id', requireStaff, async (req: any, res: any) => {
  try {
    const tradeId = req.params.id;
    const { orgId: _tpOrg, ...tradeData } = req.body || {};
    const tradeSnap = await db.collection('trades').doc(tradeId).get();
    if (!tradeSnap.exists) return res.status(404).json({ error: 'Trade not found' });
    if (!(await callerStaffOrgOk(db as any, req.user.uid, (tradeSnap.data() as any)?.orgId, { requestedOrgId: requestedOrgIdFromReq(req), denyLegacyCallerStampedOther: true }))) {
      return res.status(403).json({ error: 'Trade belongs to another organization' });
    }
    await db.collection('trades').doc(tradeId).update({
      ...tradeData,
      updatedAt: FieldValue.serverTimestamp()
    });
    
    console.log(`✅ Updated trade: ${tradeId}`);
    res.json({ success: true, message: 'Trade updated successfully' });
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Update trade error:', error);
    res.status(500).json({ error: 'Failed to update trade' });
  }
});

// Deleting a trade cascades — gc-only.
app.delete('/api/trades/:id', requireGcOnly, async (req: any, res: any) => {
  try {
    const tradeId = req.params.id;
    const tradeSnap = await db.collection('trades').doc(tradeId).get();
    if (!tradeSnap.exists) return res.status(404).json({ error: 'Trade not found' });
    if (!(await callerStaffOrgOk(db as any, req.user.uid, (tradeSnap.data() as any)?.orgId, { requestedOrgId: requestedOrgIdFromReq(req), denyLegacyCallerStampedOther: true }))) {
      return res.status(403).json({ error: 'Trade belongs to another organization' });
    }
    await db.collection('trades').doc(tradeId).delete();
    
    console.log(`✅ Deleted trade: ${tradeId}`);
    res.json({ success: true, message: 'Trade deleted successfully' });
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Delete trade error:', error);
    res.status(500).json({ error: 'Failed to delete trade' });
  }
});

// Contacts create — staff only (contacts are the sub/vendor CRM).
// P0 round 4 (Blocker E): moved to contacts/contactRoutes.ts. The inline
// handler logged req.headers (the caller's bearer token) and the full body.
registerContactCreateRoute(app, db);
// Wave 25-B: POST /api/contacts/import (CSV, GC/admin) — the Import
// Contacts modal called this route before it existed.
import { registerContactImportRoute } from './contacts/contactImportRoute';
registerContactImportRoute(app, db);
// Wave 26-A: subcontractor W-9/insurance/agreement documents
// (SubcontractorDocuments.tsx) — admin/gc only, private Storage paths,
// short signed URLs on read. Registered before PATCH /api/contacts/:id
// (distinct paths, no shadowing either way).
import { registerSubcontractorDocumentsRoutes } from './contacts/subcontractorDocumentsRoute';
registerSubcontractorDocumentsRoutes(app, db);

// P0-4 (isolation round 2b): the body used to be spread wholesale, so any
// PM could rewrite a contact's linkedUserId / linkedVia (the bid-ownership
// proof), role/type (first-sign-in portal role), email, or compliance (the
// award gate). Contacts stay staff-editable (rules: update isGC()), but a
// PM may not CHANGE CONTACT_PROTECTED_FIELDS (an unchanged echo from the
// full-form editor is fine); admin/gc may. id/createdAt are never written.
app.patch('/api/contacts/:id', requireStaff, async (req: any, res: any) => {
  try {
    const contactId = String(req.params.id || '');
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
    if (!body) return res.status(400).json({ error: 'Invalid request body' });

    const ref = db.collection('contacts').doc(contactId);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Contact not found' });
    // Wave 5: PM may patch only contacts on assigned projects.
    if (!(await callerCanAccessContact(db, req.user.uid, req.userProfile?.role, contactId, snap.data() || {}, requestedOrgIdFromReq(req)))) {
      return res.status(403).json({ error: 'Contact is not on an assigned project' });
    }
    if (!isGcOrAdmin(req.userProfile?.role)) {
      const denied = changedProtectedContactFields(body, snap.data() || {});
      if (denied.length > 0) {
        return res.status(403).json({
          error: 'Insufficient permissions to change these contact fields',
          fields: denied,
        });
      }
    }
    const updateData: Record<string, unknown> = { ...body };
    delete updateData.id;
    delete updateData.createdAt;
    delete updateData.orgId; // tenancy: orgId immutable, body never trusted

    await ref.update({
      ...updateData,
      updatedAt: FieldValue.serverTimestamp()
    });
    
    console.log(`✅ Updated contact: ${contactId}`);
    res.json({ success: true, message: 'Contact updated successfully' });
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Update contact error:', error);
    res.status(500).json({ error: 'Failed to update contact' });
  }
});

// Contact deletion — admin only to match firestore.rules `allow delete: if isAdmin()`.
app.delete('/api/contacts/:id', requireAdmin, async (req: any, res: any) => {
  try {
    const contactId = req.params.id;
    
    await db.collection('contacts').doc(contactId).delete();
    
    console.log(`✅ Deleted contact: ${contactId}`);
    res.json({ success: true, message: 'Contact deleted successfully' });
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Delete contact error:', error);
    res.status(500).json({ error: 'Failed to delete contact' });
  }
});

// Real Firestore documents endpoints — staff only for the global view.
// P0-4: admin/gc read all; a PM reads only documents on assigned projects
// (documents read rule: isProjectScopedStaff(projectId)). Documents with no
// projectId are GC-only, as in the rules.
app.get('/api/documents', authMiddleware, async (req: any, res: any) => {
  try {
    // Wave 5 designer scope: staff + assigned designer only; client/sub 403.
    const docRole = normalizeRoleP0(req.userProfile?.role);
    if (!['admin','gc','projectManager','designer'].includes(docRole)) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }
    const scope = await accessibleProjectIds(db, req.user.uid, req.userProfile?.role);
    const wantedPid = req.query.projectId ? String(req.query.projectId) : '';
    if (wantedPid && scope !== 'all' && !scope.includes(wantedPid)) {
      return res.status(403).json({ error: 'Not assigned to this project' });
    }
    const documents = wantedPid
      ? await docsForProjects(db, 'documents', [wantedPid])
      : scope === 'all'
        ? (await db.collection('documents').get()).docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
        : await docsForProjects(db, 'documents', scope);

    const orgDocuments = await orgFilterRowsForReq(req, documents);
    console.log(`📄 Retrieved ${orgDocuments.length} documents from Firestore`);
    res.json(orgDocuments);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Get documents error:', error);
    res.status(500).json({ error: 'Failed to load records' }); // wave33: error is not empty
  }
});

// Real Firestore tasks endpoints — global list is staff-only.
// P0-4: admin/gc read all; a PM reads only tasks on assigned projects
// (tasks read rule: isProjectScopedStaff(projectId)).
// Builder 2 (Dec 23, 2026): these were the last global staff lists with
// no org filter — admin/gc got every org's stamped tasks. Now dual-read
// org-filtered like /api/projects, /api/search and /api/dashboard.
app.get('/api/tasks', requireStaff, async (req: any, res: any) => {
  try {
    const scope = await accessibleProjectIds(db, req.user.uid, req.userProfile?.role);
    const rawTasks = scope === 'all'
      ? (await db.collection('tasks').get()).docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
      : await docsForProjects(db, 'tasks', scope);
    const tasks = await orgFilterRowsForReq(req, rawTasks);

    console.log(`✅ Retrieved ${tasks.length} tasks from Firestore`);
    res.json(tasks);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Get tasks error:', error);
    res.status(500).json({ error: 'Failed to load records' }); // wave33: error is not empty
  }
});

// P0-4: same scoping as GET /api/tasks. (projectId == + isActive == is an
// equality-only query, served by the single-field indexes — no composite.)
app.get('/api/tasks/all-active', requireStaff, async (req: any, res: any) => {
  try {
    const scope = await accessibleProjectIds(db, req.user.uid, req.userProfile?.role);
    const rawTasks = scope === 'all'
      ? (await db.collection('tasks').where('isActive', '==', true).get())
          .docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
      : await docsForProjects(db, 'tasks', scope, (q) => q.where('isActive', '==', true));
    const tasks = await orgFilterRowsForReq(req, rawTasks);

    console.log(`✅ Retrieved ${tasks.length} active tasks from Firestore`);
    res.json(tasks);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Get active tasks error:', error);
    res.status(500).json({ error: 'Failed to load records' }); // wave33: error is not empty
  }
});

// Real Firestore search endpoint — staff-only cross-project search.
// P0-4: projects + tasks are scoped like GET /api/projects and /api/tasks
// (PM → assigned projects only). P0 round 3: contacts follow GET
// /api/contacts (PM → assigned-project contacts, directory DTO).
app.get('/api/search', requireStaff, async (req: any, res: any) => {
  try {
    const query = req.query.q?.toString().toLowerCase() || '';

    if (!query || query.length < 2) {
      return res.json([]);
    }

    const scope = await accessibleProjectIds(db, req.user.uid, req.userProfile?.role);

    // Search across projects, contacts, and tasks
    const searchResults: any[] = [];

    // Search projects
    const projectRows: any[] = await orgFilterRowsForReq(req, scope === 'all'
      ? (await db.collection('projects').get()).docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
      : await projectsByIds(db, scope));
    // P0 round 3 (Blocker 1): PM project hits carry the operational allowlist only.
    const projects = projectRows.map((p: any) => ({
      type: 'project',
      ...sanitizeProjectForRole(req.userProfile?.role, p),
    })).filter((item: any) =>
      item.name?.toLowerCase().includes(query) ||
      item.clientName?.toLowerCase().includes(query)
    );

    // Search contacts — P0 round 3 (Blocker 5): GC/admin search the whole
    // directory; a PM only contacts on assigned projects (directory DTO).
    const contacts = await searchContactsForCaller(db, req.user.uid, req.userProfile?.role, query, requestedOrgIdFromReq(req));
    
    // Search tasks
    const taskRows: any[] = await orgFilterRowsForReq(req, scope === 'all'
      ? (await db.collection('tasks').get()).docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
      : await docsForProjects(db, 'tasks', scope));
    const tasks = taskRows.map((t: any) => ({
      type: 'task',
      ...t,
    })).filter((item: any) =>
      item.title?.toLowerCase().includes(query) ||
      item.description?.toLowerCase().includes(query)
    );
    
    searchResults.push(...projects, ...contacts, ...tasks);
    
    console.log(`🔍 Search for "${query}" returned ${searchResults.length} results`);
    res.json(searchResults.slice(0, 20)); // Limit to 20 results
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Search error:', error);
    res.status(500).json({ error: 'Failed to load records' }); // wave33: error is not empty
  }
});

// Branding + default subcontractor agreement (wave 25-B): real
// Firestore/Storage-backed endpoints in settings/companySettingsRoutes.ts.
// This replaces a hardcoded GET /api/branding whose logo path did not
// exist, and gives the Settings logo upload/remove and the default-
// agreement upload/view/remove the routes they always called.
import { registerCompanySettingsRoutes } from './settings/companySettingsRoutes';
registerCompanySettingsRoutes(app, db);

// (Comprehensive health check endpoint moved above the /api auth gate so it
// remains a public liveness probe.)

// Additional Firebase-specific endpoints
// Project create — gc-only (matches firestore.rules `allow create: if isGCOnly()`; PM excluded per D-001).
app.post('/api/projects', requireGcOnly, async (req: any, res: any) => {
  try {
    const projectData = req.body;
    
    console.log('🏗️ Firebase Functions: Creating project:', projectData);
    
    if (!projectData.name) {
      return res.status(400).json({ error: 'Project name is required' });
    }
    
    // Tenancy prep: body orgId is never trusted (forge hole); stamp only
    // the caller's provable org, else omit (legacy dual-read shape).
    const { orgId: _forgedOrgId, ...safeProjectData } = projectData || {};
    const projectOrgId = await resolveOrgIdForWrite(db as any, { uid: (req as any).user?.uid , requestedOrgId: requestedOrgIdFromReq(req) });
    const docRef = await db.collection('projects').add({
      ...safeProjectData,
      ...(projectOrgId ? { orgId: projectOrgId } : {}),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    
    const projectDoc = await docRef.get();
    const project = {
      id: projectDoc.id,
      ...projectDoc.data()
    };
    
    console.log(`✅ Created project: ${project.name}`);
    res.status(201).json(project);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Create project error:', error);
    res.status(500).json({ error: 'Failed to create project' });
  }
});

// Project update — staff (admin/gc/pm) AND assigned to the project.
// P0-1 (isolation round 2): the body is NO LONGER spread wholesale. A PM may
// only change PM_PROJECT_UPDATE_FIELDS (projectScope.ts — same list as the
// projects update rule in firestore.rules); membership / client / designer /
// financial / ownership fields are GC/admin only. An unchanged echo of a
// GC-only field (the edit form sends the whole doc) is dropped silently; an
// actual change is a 403. id/createdAt/createdBy are never patchable.
app.patch('/api/projects/:id', requireStaff, requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = req.params.id;
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const { allowed, rejected } = splitProjectUpdate(req.projectRole, body);
    const denied = changedRejectedProjectFields(rejected, body, req.project?.data || {});
    if (denied.length > 0) {
      return res.status(403).json({
        error: 'Insufficient permissions to change these project fields',
        fields: denied,
      });
    }

    await db.collection('projects').doc(projectId).update({
      ...allowed,
      updatedAt: FieldValue.serverTimestamp()
    });
    
    console.log(`✅ Updated project: ${projectId}`);
    res.json({ success: true, message: 'Project updated successfully' });
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Update project error:', error);
    res.status(500).json({ error: 'Failed to update project' });
  }
});

// Estimate create (has cost/margin data).
// P0-4 (isolation round 2b): was requireStaff with no project check — any
// PM could create an estimate on ANY project. The estimates write rule is
// isGCOnly(), so create / update / delete are now admin/gc only.
// TODO(P0-4): if a PM-facing estimate builder writes through these routes
// it now gets 403 — intended per D-001 (direct Firestore writes were
// already denied to PMs by the rules, so the API was the only bypass).
app.post('/api/estimates', requireGcOnly, async (req: any, res: any) => {
  try {
    const estimateData = req.body;
    
    if (!estimateData.projectId || !estimateData.name) {
      return res.status(400).json({ error: 'Project ID and name are required' });
    }
    
    const { orgId: _eOrg, ...safeEstimate } = estimateData || {};
    const estimateOrgId = await resolveOrgIdForWrite(db as any, { uid: req.user?.uid, projectId: estimateData.projectId });
    const docRef = await db.collection('estimates').add({
      ...safeEstimate,
      ...(estimateOrgId ? { orgId: estimateOrgId } : {}),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    
    const estimateDoc = await docRef.get();
    const estimate = {
      id: estimateDoc.id,
      ...estimateDoc.data()
    };
    
    console.log(`✅ Created estimate: ${estimate.name}`);
    res.status(201).json(estimate);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Create estimate error:', error);
    res.status(500).json({ error: 'Failed to create estimate' });
  }
});

// Delete an estimate — admin/gc only (P0-4: rules write isGCOnly()).
app.delete('/api/estimates/:id', requireGcOnly, async (req: any, res: any) => {
  try {
    const estimateId = req.params.id;
    
    if (!estimateId) {
      return res.status(400).json({ error: 'Invalid estimate ID' });
    }

    console.log(`🗑️ Firebase Functions: Deleting estimate ${estimateId}`);

    // Check if estimate exists
    const estimateDoc = await db.collection('estimates').doc(estimateId).get();
    
    if (!estimateDoc.exists) {
      console.log(`❌ Estimate ${estimateId} not found`);
      return res.status(404).json({ error: 'Estimate not found' });
    }
    
    // Delete the estimate
    await db.collection('estimates').doc(estimateId).delete();
    
    console.log(`✅ Successfully deleted estimate ${estimateId}`);
    res.json({ message: 'Estimate deleted successfully' });
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Delete estimate error:', error);
    res.status(500).json({ error: 'Failed to delete estimate' });
  }
});

// Update (partial merge) an estimate — admin/gc only (P0-4: was any staff
// role on any project; rules write isGCOnly()).
// Accepts any subset of: name, status, lineItems, totalCost, totalSubCost,
// markup, notes. Merges into the existing Firestore doc so callers only need
// to send changed fields.
app.put('/api/estimates/:id', requireGcOnly, async (req: any, res: any) => {
  try {
    const estimateId = String(req.params.id || '').trim();
    if (!estimateId) {
      return res.status(400).json({ error: 'Invalid estimate ID' });
    }

    const estRef = db.collection('estimates').doc(estimateId);
    const estSnap = await estRef.get();
    if (!estSnap.exists) {
      return res.status(404).json({ error: 'Estimate not found' });
    }

    // Whitelist the fields callers are allowed to overwrite via this endpoint.
    // Internal fields (sentAt, sentBy, clientResponse*) are mutated only by
    // their dedicated sub-routes and must not be overridable here.
    const ALLOWED_FIELDS = new Set([
      'name',
      'status',
      'lineItems',
      'totalCost',
      'totalSubCost',
      'markup',
      'notes',
    ]);

    const body: Record<string, unknown> = req.body || {};
    const updateData: Record<string, unknown> = {};
    for (const key of ALLOWED_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(body, key)) {
        updateData[key] = body[key];
      }
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({
        error: 'No updatable fields provided. Accepted: name, status, lineItems, totalCost, totalSubCost, markup, notes.',
      });
    }

    updateData.updatedAt = FieldValue.serverTimestamp();

    await estRef.update(updateData);

    const updated = await estRef.get();
    console.log(`✅ Updated estimate: ${estimateId}`);
    return res.json({ id: updated.id, ...updated.data() });
  } catch (error: any) {
    console.error('❌ Update estimate error:', error);
    return res.status(500).json({ error: error?.message || 'Failed to update estimate' });
  }
});

// Task create — staff only.
// P0-4 (isolation round 2b): was any staff role on any project. Mirrors the
// tasks create rule isProjectScopedStaff(projectId): admin/gc anywhere
// (projectId optional); a PM must name a project they are assigned to.
app.post('/api/tasks', requireStaff, async (req: any, res: any) => {
  try {
    const taskData = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};

    if (!taskData.title) {
      return res.status(400).json({ error: 'Task title is required' });
    }

    const scope = await checkStaffProjectWrite(db, req.user.uid, req.userProfile?.role, taskData.projectId);
    if (!scope.ok) {
      const denied = scope as { status: number; error: string };
      return res.status(denied.status).json({ error: denied.error });
    }

    // createdBy/createdAt are server-stamped from the verified token —
    // a body-supplied creator (legacy ScheduleEditor sent createdBy: 1)
    // is never trusted. Sign-off trail fields are server-only too.
    const {
      orgId: _tOrg, createdBy: _tCreatedBy, createdById: _tCreatedById, createdByName: _tCreatedByName, createdAt: _tCreatedAt,
      signedOffBy: _tS1, signedOffByName: _tS2, signedOffAt: _tS3, signoffNote: _tS4,
      rejectedBy: _tR1, rejectedByName: _tR2, rejectedAt: _tR3, rejectionNote: _tR4,
      submittedForSignoffAt: _tSub1, submittedForSignoffBy: _tSub2,
      ...safeTask
    } = taskData;
    const taskOrgId = await resolveOrgIdForWrite(db as any, { uid: req.user.uid, projectId: taskData.projectId });
    const docRef = await db.collection('tasks').add({
      ...safeTask,
      ...(taskOrgId ? { orgId: taskOrgId } : {}),
      createdBy: req.user.uid,
      createdById: req.user.uid,
      createdByName: req.userProfile?.name || req.userProfile?.displayName || req.user?.email || null,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    
    const taskDoc = await docRef.get();
    const task = {
      id: taskDoc.id,
      ...taskDoc.data()
    };
    
    console.log(`✅ Created task: ${task.title}`);
    res.status(201).json(task);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Create task error:', error);
    res.status(500).json({ error: 'Failed to create task' });
  }
});

// Dashboard endpoint with real Firestore data
// P0-4 (isolation round 2b): this had NO role gate — any authenticated
// user (homeowner, sub, designer, pending_gc) got company-wide project +
// task stats, the 5 most recent full project docs, and company revenue.
// Now every role is scoped to the projects it can access (same membership
// as requireProjectAccess / the projects read rule), tasks are row-filtered
// like the tasks read rule, and totalRevenue is admin/gc only (null for
// everyone else — financial per D-001). pending_gc / unknown roles get an
// empty dashboard. Kept open to all roles (scoped) rather than 403'd so a
// portal screen that calls it degrades to "your projects" instead of
// erroring.
app.get('/api/dashboard', async (req: any, res: any) => {
  try {
    const uid: string = req.user.uid;
    const role = req.userProfile?.role;
    const scope = await accessibleProjectIds(db, uid, role);
    const isGc = scope === 'all';

    // Get project statistics
    const projects: any[] = await orgFilterRowsForReq(req, isGc
      ? (await db.collection('projects').get()).docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
      : await projectsByIds(db, scope));

    const activeProjects = projects.filter((p: any) => p.status === 'in_progress' || p.status === 'active');
    const completedProjects = projects.filter((p: any) => p.status === 'completed');

    // Calculate total revenue from completed projects (admin/gc only)
    const totalRevenue = isGc
      ? completedProjects.reduce((sum: number, project: any) => {
          return sum + (project.actualCost || project.estimatedBudget || 0);
        }, 0)
      : null;

    // Get task statistics
    const rawTasks: any[] = await orgFilterRowsForReq(req, isGc
      ? (await db.collection('tasks').get()).docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
      : await docsForProjects(db, 'tasks', scope));
    const tasks = filterTasksForRole(role, uid, rawTasks);
    const completedTasks = tasks.filter((t: any) => t.status === 'completed');
    const overdueTasks = tasks.filter((t: any) => t.status !== 'completed' && new Date(t.dueDate) < new Date());
    
    const dashboardData = {
      totalProjects: projects.length,
      activeProjects: activeProjects.length,
      completedProjects: completedProjects.length,
      totalRevenue: totalRevenue,
      avgProjectDuration: 6.5, // Calculated value
      totalTasks: tasks.length,
      completedTasks: completedTasks.length,
      overdueTasks: overdueTasks.length,
      // P0 round 3 (Blocker 1): PM gets the operational allowlist only.
      recentProjects: projects.slice(0, 5).map((p: any) => sanitizeProjectForRole(role, p)),
      upcomingTasks: tasks.filter(t => t.status !== 'completed').slice(0, 5)
    };
    
    console.log(`📊 Dashboard data compiled: ${projects.length} projects, ${tasks.length} tasks`);
    res.json(dashboardData);
  } catch (error) {
    if (error instanceof TenantAuthError) return res.status(403).json({ error: error.message });
    console.error('❌ Dashboard error:', error);
    res.status(500).json({ error: 'Failed to fetch dashboard data' });
  }
});

// Authentication endpoints — extracted modules (SKY-003 round-9
// follow-up, F2): the handlers verify their own Firebase token and
// live in importable modules so they can be regression-tested without
// importing index.ts (which boots the whole app at import time).
// No behavior change — same routes, same checks, same order.
import { registerAuthExchangeRoutes } from './auth/authExchangeRoute';
registerAuthExchangeRoutes(app, db);

// Create or update user profile in Firestore (called after first login).
// SKY-003 round 6 (P1): the handler lives in ./auth/profileRoute — the
// old inline version accepted `role` from the request body and wrote it
// with the Admin SDK, bypassing every Firestore rule. The module creates
// ONLY a plain client profile and never reads a role from the body.
import { registerProfileRoute } from './auth/profileRoute';
registerProfileRoute(app, db);

app.post('/api/auth/logout', (_req: any, res: any) => {
  res.json({ success: true, message: 'Logged out successfully' });
});

// Admin user-management endpoints — extracted module (SKY-003 round-9
// follow-up, F2): same reason as above, no behavior change.
import { registerAdminUsersRoutes } from './auth/adminUsersRoute';
registerAdminUsersRoutes(app, db);

// ── Selections ────────────────────────────────────────────────────────────────

// Selections — any project member can read (client sees their own to pick).
// P0-2: rows filtered like the selections read rule — an assigned sub sees
// only selections promoted into the SSOT (inSsot == true).
// Hotfix Dec 16 2026: rows are also FIELD-stripped per role — a sub gets
// spec only (no allowance/cost/bids), a client gets spec + client-facing
// money (no bids/actualCost/internal links). See projects/selectionDto.ts.
app.get('/api/projects/:projectId/selections', requireProjectAccess, async (req: any, res: any) => {
  try {
    const { projectId } = req.params;
    const snap = await db.collection('projects').doc(projectId).collection('selections').orderBy('createdAt', 'asc').get();
    let docs = snap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
    // Internal split (Dec 16 overnight): vendor/internal fields live in
    // selections/{id}/internal/data. Only staff/designer get them merged
    // back; client/sub payloads never touch the internal doc (and the DTO
    // below strips regardless — defense in depth).
    const role = normalizeRoleP0(req.projectRole);
    if (['admin', 'gc', 'projectManager', 'designer'].includes(role) && docs.length > 0) {
      const internalSnaps = await db.getAll(
        ...docs.map((d: any) => selectionInternalRef(db, projectId, d.id)),
      );
      docs = docs.map((d: any, i: number) =>
        mergeSelectionInternal(d, internalSnaps[i].exists ? internalSnaps[i].data() : null));
    }
    const rows = filterSelectionsForRole(req.projectRole, docs)
      .map((r: any) => sanitizeSelectionForRole(req.projectRole, r));
    res.json(rows.map((r: any) => ({ ...r, createdAt: r.createdAt?.toDate?.()?.toISOString() || null })));
  } catch (e) { res.status(500).json({ error: 'Failed to fetch selections' }); }
});

// Selection create — staff only (client picks via the /approve endpoint below).
app.post('/api/projects/:projectId/selections', requireStaff, requireProjectAccess, async (req: any, res: any) => {
  try {
    const { projectId } = req.params;
    // Internal fields in the body go to internal/data, never the main doc.
    const { main: rawMain, internal } = splitSelectionInternal(req.body || {});
    const { orgId: _sOrg, ...main } = rawMain as any;
    const selectionOrgId = await resolveOrgIdForWrite(db as any, { uid: req.user?.uid, projectId });
    const ref = await db.collection('projects').doc(projectId).collection('selections').add({
      ...main,
      ...(selectionOrgId ? { orgId: selectionOrgId } : {}),
      options: req.body.options || [],
      selectedOptionId: null,
      approvedBy: null,
      approvedAt: null,
      changeOrderId: null,
      status: 'pending_selection',
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (Object.keys(internal).length > 0) {
      await selectionInternalRef(db, projectId, ref.id).set(internal, { merge: true });
    }
    const doc = await ref.get();
    res.status(201).json(mergeSelectionInternal({ id: doc.id, ...doc.data() }, internal));
  } catch (e) { res.status(500).json({ error: 'Failed to create selection' }); }
});

// Selection edit (option add/edit/allowance change) — staff only.
app.patch('/api/projects/:projectId/selections/:selectionId', requireStaff, requireProjectAccess, async (req: any, res: any) => {
  try {
    const { projectId, selectionId } = req.params;
    const ref = db.collection('projects').doc(projectId).collection('selections').doc(selectionId);
    const { main, internal } = splitSelectionInternal(req.body || {});
    await ref.update({ ...main, updatedAt: FieldValue.serverTimestamp() });
    if (Object.keys(internal).length > 0) {
      await selectionInternalRef(db, projectId, selectionId).set(internal, { merge: true });
    }
    const [doc, internalSnap] = await Promise.all([
      ref.get(), selectionInternalRef(db, projectId, selectionId).get(),
    ]);
    res.json(mergeSelectionInternal(
      { id: doc.id, ...doc.data() },
      internalSnap.exists ? internalSnap.data() : null,
    ));
  } catch (e) { res.status(500).json({ error: 'Failed to update selection' }); }
});

// Client approves a selection option — auto-creates change order if over allowance.
// P0 round 4 (Blocker C): moved to projects/selectionApproveRoute.ts. Owning
// client or GC/admin only (was any project member incl. PM/sub/designer);
// approver identity from the auth uid (body approvedBy ignored); one
// transaction + deterministic CO id so a double approve creates ONE CO.
registerSelectionApproveRoute(app, db);

// Grouped selection proposal e-sign (Dec 20 2026): staff/designer batch
// proposals, owning-client signed approve/reject/comment with per-item
// exceptions. Over-allowance selections fail closed to the single
// approve route above (which owns overage CO minting); approval never
// authorizes purchase. See projects/selectionEsignRoute.ts.
registerSelectionEsignRoutes(app, db);

// Purchase authorization (staff only, server-guarded vendor/price/
// changed-since-approval; rules deny direct client stamps).
registerSelectionPurchaseRoute(app, db);

// Mood board item review (wave26): approvalStatus-only server path —
// rules deny direct client items writes (array contents can't be
// diffed in rules, so the wave25 same-size allowlist let a client
// rewrite item title/price/vendor). See projects/moodBoardItemReviewRoute.ts.
registerMoodBoardItemReviewRoute(app, db);

// ── Change Orders ─────────────────────────────────────────────────────────────
// P0 round 5: moved to projects/changeOrderRoutes.ts. Client decisions are
// origin-gated (gc/server only), decidedBy from auth, transitions validated.
registerChangeOrderRoutes(app, db);

// ── Internal Budget Baseline (first slice) ─────────────────────────────
// Staff-only per-trade placeholder slots (integer cents, never billable,
// never a client allowance). PM see-not-edit on assigned projects;
// designer/client/sub none; writes GC/admin only. See
// budget/tradeBudgetRoutes.ts + docs/internal-budget-baseline.md.
registerTradeBudgetRoutes(app, db);
registerTradeProgressStaff(app, db); // settings/assignments/request/review (staff, PM-assigned review)
// POs tied to budget: committed vs actual vs remaining per trade line
// (staff-only; vendor pricing). See budget/poBudget.ts.
registerPoBudgetRoutes(app, db);

// ── AI Rendering ──────────────────────────────────────────────────────────────

app.post('/api/ai/render', requireRole('admin','gc','projectManager','designer'), async (req: any, res: any) => {
  try {
    const { selections, roomType, style, projectName, provider = 'dalle' } = req.body;
    const openaiKey = process.env.OPENAI_API_KEY;
    const replicateKey = process.env.REPLICATE_API_TOKEN;

    // Build a rich prompt from selections
    const selectionDesc = (selections || [])
      .map((s: any) => `${s.category}: ${s.selectedOption?.name || s.description}`)
      .join(', ');

    const prompt = `Photo-realistic interior design rendering of a ${roomType || 'room'} in a custom home. Style: ${style || 'modern transitional'}. Materials and finishes: ${selectionDesc}. Project: ${projectName || 'custom home'}. High-end residential photography, natural lighting, architectural digest quality, 8k resolution.`;

    if (provider === 'dalle' && openaiKey) {
      const response = await fetch('https://api.openai.com/v1/images/generations', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${openaiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'dall-e-3', prompt, n: 1, size: '1792x1024', quality: 'hd' }),
      });
      const data: any = await response.json();
      if (!response.ok) return res.status(500).json({ error: data.error?.message || 'DALL-E error' });
      return res.json({ url: data.data[0].url, prompt, provider: 'dalle' });
    }

    if (provider === 'flux' && replicateKey) {
      const startRes = await fetch('https://api.replicate.com/v1/models/black-forest-labs/flux-1.1-pro/predictions', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${replicateKey}`, 'Content-Type': 'application/json', 'Prefer': 'wait' },
        body: JSON.stringify({ input: { prompt, aspect_ratio: '16:9', output_format: 'jpg', output_quality: 90 } }),
      });
      const data: any = await startRes.json();
      if (!startRes.ok) return res.status(500).json({ error: data.detail || 'Replicate error' });
      const url = Array.isArray(data.output) ? data.output[0] : data.output;
      return res.json({ url, prompt, provider: 'flux' });
    }

    res.status(400).json({ error: 'No AI provider configured. Set OPENAI_API_KEY or REPLICATE_API_TOKEN in Cloud Functions environment.' });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// (authMiddleware helper hoisted to the top of the file so `app.use('/api', authMiddleware)`
// can gate the legacy routes block above. Module-scoped Route.ts files import
// authMiddleware indirectly via the gate.)

// ── Sub portal contact-claim routes ──────────────────────────────────────────
// Same reason as analyze-bill: org policy blocks new Cloud Run services with
// public IAM, so the claim flow lives as Express routes on the existing api
// function instead of as standalone callables.

// (POST /api/contacts/list-mine — P0 round 4 (Blocker B): moved to
// contacts/contactRoutes.ts + contactScope.listMineForCaller, registered with
// GET /api/contacts above. Email matches now require a VERIFIED token email,
// contacts linked to another uid are excluded, and rows are a minimal DTO.)

// (POST /api/contacts/list-unclaimed-subs — P0 round 3: moved to
// contacts/contactRoutes.ts, registered with GET /api/contacts above.)

// Claim a contact with one of three modes: claim | replace | add.
//
// SKY-003 round 5 (Finding 3) — SECURE CLAIMING. The old endpoint linked
// ANY unlinked contact to the caller on their say-so (and 'replace'/'add'
// overwrote the contact's email), with no email check, no verification,
// and no role check — and /api/bids/submit treated the linkedUserId stamp
// as vendor identity, so sub A could claim sub B's contact and bid against
// B's invitation. Now there are exactly two outcomes:
//   * VERIFIED-EMAIL MATCH → link immediately (claim). The caller's auth
//     email is verified AND equals the contact's email. linkedVia is
//     stamped 'verified_email' — the provenance /api/bids/submit trusts.
//   * ANYTHING ELSE (unverified, or a different email) → the claim is
//     QUEUED for staff review (linkReviewQueue, source 'contact_claim',
//     202). No link is made and the contact's email is never overwritten
//     by a caller. Staff resolve it in AdminLinkQueue, which stamps
//     linkedVia 'staff_approved'.
// The 'replace'/'add' modes are kept as REQUESTED intent (recorded on the
// queue entry) — the email reconciliation itself happens only through the
// staff decision. Only subs may claim (the dialog is sub-portal only);
// staff link contacts directly from the Contacts UI / link review queue.
app.post('/api/contacts/claim', authMiddleware, async (req: any, res: any) => {
  try {
    const uid: string = req.user.uid;
    const email: string = ((req.user.email || '') as string).toLowerCase().trim();
    const emailVerified = req.user.email_verified === true;
    const callerRole = String(req.userProfile?.role || 'client');
    const { contactId, mode } = req.body || {};
    if (!contactId) return res.status(400).json({ error: 'contactId required' });
    if (!['claim', 'replace', 'add'].includes(mode)) {
      return res.status(400).json({ error: "mode must be 'claim', 'replace', or 'add'" });
    }
    if (!email) return res.status(400).json({ error: 'Auth account has no email' });
    if (!['sub', 'subcontractor'].includes(callerRole)) {
      return res.status(403).json({ error: 'Only subcontractors can claim a contact' });
    }

    const ref = db.collection('contacts').doc(contactId);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Contact not found' });
    const data: any = snap.data();

    // Wave17: archived/blacklisted contacts are do-not-use — never claimable.
    if (!isUsableContact(data)) {
      return res.status(409).json({ error: 'This contact is archived or blacklisted and cannot be claimed.' });
    }
    if (data.linkedUserId && data.linkedUserId !== uid) {
      return res.status(409).json({
        error: 'This contact is already linked to another user. Ask the GC to reset it if this is a mistake.',
      });
    }
    if (data.linkedUserId === uid) {
      return res.json({ ok: true, contactId, outcome: 'already_linked' });
    }

    const contactEmail = String(data.email || '').toLowerCase().trim();
    if (emailVerified && contactEmail && contactEmail === email) {
      await ref.update({
        linkedUserId: uid,
        linkedAt: FieldValue.serverTimestamp(),
        linkedVia: 'verified_email',
        claimedBy: email,
      });
      return res.json({ ok: true, contactId, mode: 'claim', outcome: 'linked' });
    }

    // Different email (or unverified): queue for staff review. No link,
    // no email overwrite.
    const queueDoc = await db.collection('linkReviewQueue').add({
      userId: uid,
      userEmail: email || null,
      userVendorName: data.name || null,
      userPhone: (req.body || {}).phone || null,
      userCompany: data.company || null,
      candidates: [{
        contactId,
        vendorName: data.name || '(no name)',
        email: data.email || null,
        phone: data.phone || null,
        company: data.company || null,
        matchScore: 1,
        matchReasons: ['explicit claim request (contact email differs from sign-in email or is unverified)'],
      }],
      status: 'pending',
      source: 'contact_claim',
      requestedContactId: contactId,
      requestedMode: mode,
      createdAt: FieldValue.serverTimestamp(),
    });
    return res.status(202).json({
      ok: true,
      contactId,
      outcome: 'queued_for_review',
      linkReviewQueueId: queueDoc.id,
      message: 'Your claim needs staff review because the contact email differs from your sign-in email. Skyeline will review it shortly.',
    });
  } catch (e: any) {
    console.error('[contacts/claim]', e);
    res.status(500).json({ error: e.message || String(e) });
  }
});

// ── AI Bill OCR via Claude vision ─────────────────────────────────────────────
// Routed through the api Express app (instead of standalone callable) to avoid
// Cloud Run IAM 'allUsers' which is blocked by org policy.

// P0-5 (isolation round 2b): storagePath was read verbatim with the Admin
// SDK, so ANY signed-in user could have the server download ANY object in
// the bucket (bid packages, compliance docs, another project's files) and
// get its contents back as extracted text. requireAuthorizedStoragePath
// ('bill') now requires admin/gc AND a normalized path under bills/
// (Bills page uploads bills/{YYYY-MM}/{file}); the handler only ever reads
// req.authorizedStoragePath.
app.post('/api/analyze-bill', authMiddleware, requireAuthorizedStoragePath('bill'), async (req: any, res: any) => {
  try {
    const { mimeType } = req.body || {};
    const storagePath: string = req.authorizedStoragePath;
    if (!storagePath) return res.status(400).json({ error: 'storagePath required' });

    const Anthropic = require('@anthropic-ai/sdk');
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured' });

    const bucket = admin.storage().bucket();
    const file = bucket.file(storagePath);
    const [exists] = await file.exists();
    if (!exists) return res.status(404).json({ error: `File not found at ${storagePath}` });
    const [buffer] = await file.download();
    const [metadata] = await file.getMetadata();
    const detectedMime = mimeType || metadata.contentType || 'image/jpeg';

    const supportedImageTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    const isPdf = detectedMime === 'application/pdf';
    const isImage = supportedImageTypes.includes(detectedMime);
    if (!isPdf && !isImage) return res.status(400).json({ error: `Unsupported mime type: ${detectedMime}` });

    const SCHEMA_HINT = `{"vendor":"string or null","vendorAddress":"string or null","vendorPhone":"string or null","invoiceNumber":"string or null","billDate":"YYYY-MM-DD or null","dueDate":"YYYY-MM-DD or null","amount":"number or null","subtotal":"number or null","tax":"number or null","description":"string or null","category":"materials|labor|equipment|fees|subcontractor|other or null","projectReference":"string or null","lineItems":[{"description":"string","qty":"number or null","unitCost":"number or null","amount":"number"}],"paymentTerms":"string or null","rawText":"string","confidence":"high|medium|low"}`;

    const SYSTEM_PROMPT = `You are an expert at extracting structured data from construction industry vendor bills, invoices, and receipts. Extract the data into the provided JSON schema.

Rules:
- For dates, return YYYY-MM-DD format. Infer year from context if missing.
- For amounts, return numbers only (no $ or commas).
- For category, pick: materials, labor, equipment, fees, subcontractor, other.
- For projectReference, look for P.O. Number, Job, Project, Reference fields.
- If a field isn't visible, return null. Don't guess.
- For lineItems, only include rows with clear description and amount.
- For confidence: "high" if clear; "medium" if some ambiguity; "low" if blurry.
- Return ONLY valid JSON. No prose, no markdown.`;

    const client = new Anthropic({ apiKey });
    const userContent: any[] = [
      { type: 'text', text: `Extract bill data into this exact JSON schema:\n\n${SCHEMA_HINT}\n\nReturn only the JSON.` },
      {
        type: isPdf ? 'document' : 'image',
        source: { type: 'base64', media_type: detectedMime, data: buffer.toString('base64') },
      },
    ];

    const response = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 2048,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userContent }],
    });

    const textBlock = response.content.find((b: any) => b.type === 'text');
    if (!textBlock) return res.status(500).json({ error: 'No text response from Claude' });

    let raw = textBlock.text.trim();
    if (raw.startsWith('```')) raw = raw.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
    const extraction = JSON.parse(raw);
    if (!Array.isArray(extraction.lineItems)) extraction.lineItems = [];

    return res.json({ extraction });
  } catch (e: any) {
    console.error('[analyze-bill] error:', e);
    return res.status(500).json({ error: e.message || String(e) });
  }
});

// ── Content Studio: Claude Vision analyzes media for caption + tags ────────

// P0-5 (isolation round 2b): same arbitrary-path read as analyze-bill.
// requireAuthorizedStoragePath('contentMedia'): admin/gc may analyze
// content/**; admin/gc or an ASSIGNED PM may analyze a non-sensitive
// projects/{pid}/** or site-logs/{pid}/** object of a project they can
// access. Sensitive project folders (bid packages, compliance, estimates,
// sub invoices, …) and every other prefix are refused.
app.post('/api/content/analyze-media', authMiddleware, requireAuthorizedStoragePath('contentMedia'), async (req: any, res: any) => {
  try {
    const { mimeType, projectName, projectPhase } = req.body || {};
    const storagePath: string = req.authorizedStoragePath;
    if (!storagePath) return res.status(400).json({ error: 'storagePath required' });

    const Anthropic = require('@anthropic-ai/sdk');
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured' });

    const bucket = admin.storage().bucket();
    const file = bucket.file(storagePath);
    const [exists] = await file.exists();
    if (!exists) return res.status(404).json({ error: `File not found at ${storagePath}` });
    const [buffer] = await file.download();
    const [metadata] = await file.getMetadata();
    const detectedMime = mimeType || metadata.contentType || 'image/jpeg';

    const supportedImageTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    if (!supportedImageTypes.includes(detectedMime)) {
      // For videos: extract first frame is a separate problem. For now, reject.
      return res.status(400).json({ error: `Unsupported mime type for analysis: ${detectedMime}. Videos require a thumbnail.` });
    }

    const SYSTEM_PROMPT = `You are an Instagram content creator and copywriter for Skyeline Homes — a custom luxury home builder in Utah. Your voice: confident, warm, specific, occasionally witty. NEVER use cliché real-estate phrases ("dream home", "sanctuary", "oasis", "stunning"). Write captions that sound human, not corporate.

Given a construction site or finished-home photo, return ONLY valid JSON in this schema:

{
  "subject": "string — what's in the photo (e.g. 'Kitchen', 'Foundation pour', 'Front exterior')",
  "phase": "foundation|framing|mep|drywall|finishes|exterior|completed|design|other",
  "tags": ["string", "string", ...] — 3-6 descriptive tags,
  "captions": [
    "string — caption option 1, conversational + specific",
    "string — caption option 2, slightly different angle",
    "string — caption option 3, can be punchier or include a question"
  ],
  "hashtags": ["string", ...] — 8-12 mix of broad + niche Utah-specific (e.g. #utahcustomhomes #americanforkbuilder #wasatchcustomhomes #parkcityhomebuilder),
  "confidence": "high|medium|low"
}

Rules:
- Captions: 1-3 sentences each. Specific details over generic praise.
- If projectName is provided, weave it in naturally to ONE caption (not all three).
- If projectPhase context is provided, it's a hint — verify with what you see.
- Hashtags: lowercase, no spaces. Mix #utahcustomhomes (broad) with #moabbuilder (niche).
- No emoji unless it adds genuine visual specificity (e.g. 🪵 for woodwork is OK; 🏠✨ is not).`;

    const userText = projectName
      ? `Photo from the ${projectName} project${projectPhase ? `, current phase: ${projectPhase}` : ''}. Analyze and generate Instagram-ready content.`
      : 'Analyze this construction/home photo for Instagram content.';

    const userContent: any[] = [
      { type: 'text', text: userText },
      {
        type: 'image',
        source: { type: 'base64', media_type: detectedMime, data: buffer.toString('base64') },
      },
    ];

    const client = new Anthropic({ apiKey });
    const response = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 1024,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userContent }],
    });

    const textBlock = response.content.find((b: any) => b.type === 'text');
    if (!textBlock) return res.status(500).json({ error: 'No text response from Claude' });

    let raw = textBlock.text.trim();
    if (raw.startsWith('```')) raw = raw.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
    const analysis = JSON.parse(raw);
    return res.json({ analysis });
  } catch (e: any) {
    console.error('[content/analyze-media] error:', e);
    return res.status(500).json({ error: e.message || String(e) });
  }
});

// ── Designer Access Requests ──────────────────────────────────────────────────

app.post('/api/designer/request-access', authMiddleware, async (req: any, res: any) => {
  try {
    const { projectId, projectName, clientName, designerName } = req.body;
    if (!projectId) return res.status(400).json({ error: 'projectId required' });
    // Wave15 B6: identity from token/profile only, designer role required.
    if (normalizeRoleP0(req.userProfile?.role) !== 'designer') {
      return res.status(403).json({ error: 'Only designers can request designer access' });
    }
    const designerId = req.user.uid;
    const designerEmail = req.user.email || req.userProfile?.email || '';

    // Prevent duplicate pending requests
    const existing = await db.collection('accessRequests')
      .where('projectId', '==', projectId)
      .where('designerId', '==', designerId)
      .where('status', '==', 'pending')
      .limit(1)
      .get();

    if (!existing.empty) {
      return res.json({ id: existing.docs[0].id, alreadyPending: true });
    }

    const docRef = await db.collection('accessRequests').add({
      projectId,
      projectName,
      clientName,
      designerId,
      designerName,
      designerEmail,
      status: 'pending',
      requestedAt: FieldValue.serverTimestamp(),
    });

    res.status(201).json({ id: docRef.id });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

app.get('/api/designer/access-requests', authMiddleware, async (req: any, res: any) => {
  try {
    // Admin/gc can see all; designer sees only their own
    const role = normalizeRoleP0(req.userProfile?.role);
    let q;
    if (role === 'admin' || role === 'gc') {
      q = db.collection('accessRequests').orderBy('requestedAt', 'desc');
    } else {
      q = db.collection('accessRequests')
        .where('designerId', '==', req.user.uid)
        .orderBy('requestedAt', 'desc');
    }
    const snap = await q.get();
    const rows = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    // Builder2: GC list was unfiltered mixed-org; scope by the request's
    // org stamp, else its project's org (financial shadow filter).
    res.json(role === 'admin' || role === 'gc' ? await orgFilterFinancialForReq(req, rows) : rows);
  } catch (e: any) { if (e instanceof TenantAuthError) return res.status(403).json({ error: e.message }); res.status(500).json({ error: e.message }); }
});

// P0-4 (isolation round 2b): the role came from req.user.role (a token
// custom claim, not the users/{uid} SSOT every other gate uses) and a PM
// could resolve a request for ANY project — including approving, which
// writes assignedDesignerId (designer-of-record membership: GC/admin only
// per the projects update rule / PM_PROJECT_UPDATE_FIELDS, P0-1). Now:
//   admin/gc → approve or deny any request
//   PM       → DENY only, and only for a project they are assigned to
//   others   → 403
// A request with no projectId fails closed.
// TODO(P0-4): the old comment intended PMs to APPROVE designer access too.
// That is a membership change, which P0-1 made GC/admin-only; a PM's
// approve click now gets 403. If PM approval is wanted, route it through a
// GC confirmation (like pendingSubAssignments) rather than reopening this.
app.patch('/api/designer/access-requests/:reqId', authMiddleware, async (req: any, res: any) => {
  try {
    const { status } = req.body || {}; // 'approved' | 'denied'
    const role = normalizeRoleP0(req.userProfile?.role);
    const isGc = isGcOrAdmin(role);
    if (!isGc && role !== 'projectManager') return res.status(403).json({ error: 'Insufficient permissions' });
    if (!['approved', 'denied'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
    if (!isGc && status === 'approved') {
      return res.status(403).json({ error: 'Only admin/GC can approve designer access (changes project membership)' });
    }

    const reqDoc = await db.collection('accessRequests').doc(req.params.reqId).get();
    if (!reqDoc.exists) return res.status(404).json({ error: 'Request not found' });
    const data = reqDoc.data()!;
    const targetProjectId = data.projectId != null ? String(data.projectId).trim() : '';
    if (!targetProjectId) return res.status(400).json({ error: 'Access request has no projectId' });
    const projSnap = await db.collection('projects').doc(targetProjectId).get();
    if (!projSnap.exists) return res.status(404).json({ error: 'Project not found' });
    if (!(await callerCanAccessProjectP0(db, req.user.uid, role, projSnap.data() || {}, undefined, { requestedOrgId: requestedOrgIdFromReq(req) }))) {
      return res.status(403).json({ error: 'Not assigned to this project' });
    }

    await db.collection('accessRequests').doc(req.params.reqId).update({
      status,
      resolvedBy: req.user.uid,
      resolvedAt: FieldValue.serverTimestamp(),
    });

    // Wave15 B4: approve replaces previous designer (strip membership);
    // deny of a previously-approved request revokes designer-of-record.
    const proj = projSnap.data() || {};
    const prevDesigner = proj.assignedDesignerId;
    if (status === 'approved') {
      const upd: any = {
        assignedDesignerId: data.designerId,
        assignedDesignerName: data.designerName,
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (prevDesigner && prevDesigner !== data.designerId) {
        upd.assignedUserIds = FieldValue.arrayRemove(prevDesigner);
      }
      await db.collection('projects').doc(targetProjectId).update(upd);
    } else if (status === 'denied' && data.status === 'approved' && prevDesigner === data.designerId) {
      await db.collection('projects').doc(targetProjectId).update({
        assignedDesignerId: null,
        assignedDesignerName: null,
        assignedUserIds: FieldValue.arrayRemove(data.designerId),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }

    res.json({ success: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ── Selections Catalog ────────────────────────────────────────────────────────

app.get('/api/catalog', authMiddleware, requireRole('admin','gc','projectManager','designer'), async (req: any, res: any) => {
  try {
    const snap = await db.collection('selectionsCatalog')
      .orderBy('usedCount', 'desc')
      .get();
    // Builder2: mixed-org list filtered to caller's org.
    res.json(await orgFilterRowsForReq(req, snap.docs.map(d => ({ id: d.id, ...d.data() }))));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

app.post('/api/catalog', authMiddleware, requireRole('admin','gc','projectManager','designer'), async (req: any, res: any) => {
  try {
    const { item } = req.body;
    if (!item) return res.status(400).json({ error: 'item required' });
    const { orgId: _cOrg, ...safeItem } = item;
    const catalogOrgId = await resolveOrgIdForWrite(db as any, { uid: req.user.uid , requestedOrgId: requestedOrgIdFromReq(req) });
    const docRef = await db.collection('selectionsCatalog').add({
      ...safeItem,
      ...(catalogOrgId ? { orgId: catalogOrgId } : {}),
      savedBy: req.user.uid,
      savedAt: FieldValue.serverTimestamp(),
      usedCount: item.usedCount ?? 1,
      projectNames: item.projectNames ?? [],
      tags: item.tags ?? [],
    });
    res.status(201).json({ id: docRef.id });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/catalog/:itemId', authMiddleware, requireRole('admin','gc','projectManager','designer'), async (req: any, res: any) => {
  try {
    const ref = db.collection('selectionsCatalog').doc(req.params.itemId);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Catalog item not found' });
    const role = String(req.userProfile?.role || '');
    if (!isGcOrAdmin(role) && snap.data()?.savedBy !== req.user.uid) {
      return res.status(403).json({ error: 'Only the saver or admin/GC can delete a catalog item' });
    }
    if (!(await callerStaffOrgOk(db as any, req.user.uid, (snap.data() as any)?.orgId, { requestedOrgId: requestedOrgIdFromReq(req), denyLegacyCallerStampedOther: isGcOrAdmin(role) }))) {
      return res.status(403).json({ error: 'Catalog item belongs to another organization' });
    }
    await ref.delete();
    res.json({ success: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ── Instagram Graph API ───────────────────────────────────────────────────────
// P0 round 3 (Blocker 4): moved to social/instagramRoutes.ts. Every route is
// admin/gc only (was auth-only), and publish paths must be existing image /
// video objects under the social directory content/** (was: any path in the
// bucket, signed with the Admin SDK). Response shapes unchanged.
registerInstagramRoutes(app, authMiddleware);

// ─── QuickBooks Online OAuth routes (folded into api function) ──────────────
// Org IAM blocks new public Cloud Functions, so the OAuth flow piggybacks on
// the already-public `api` function. Hosting rewrites `/qbo/oauth/**` here,
// so Intuit's redirect URI is the clean `https://skyelineos.web.app/qbo/oauth/callback`.
const QBO_REDIRECT_URI = 'https://skyelineos.web.app/qbo/oauth/callback';
const QBO_APP_BASE     = 'https://skyelineos.web.app';

// Wave33 CRITICAL: start was public — anyone could mint a state,
// authorize their own Intuit company, and overwrite the company QBO
// connection. Now admin-only POST (Bearer) returning the authorize
// URL, mirroring ingestionLab; state is crypto-random, bound to the
// admin uid, and expires in 10 minutes (checked in callback).
app.get('/qbo/oauth/start', (_req: any, res: any) => {
  res.status(410).send('Start the QuickBooks connection from Skyeline OS Settings.');
});
app.post('/api/qbo/oauth/start', requireAdmin, async (req: any, res: any) => {
  try {
    // Wave38: validate config + env allowlist at start; bind env,
    // org, and the browser nonce into the state so the callback
    // cannot be relabeled or completed from another browser.
    const env = (process.env.QBO_ENV || 'sandbox').trim();
    if (!(process.env.QBO_CLIENT_ID || '').trim()
      || !(process.env.QBO_CLIENT_SECRET || '').trim()
      || !['sandbox', 'production'].includes(env)) {
      return res.status(503).json({ error: 'QuickBooks connection is not configured' });
    }
    const state = require('crypto').randomBytes(32).toString('hex');
    const bindNonce = require('crypto').randomBytes(32).toString('hex');
    // Builder2: scope from memberships, never the profile orgId field.
    const qboScope = await singletonScope(db as any, req.user.uid, requestedOrgIdFromReq(req));
    await db.collection('qboOAuthStates').doc(hashBearerToken(state)).set({ stateHash: hashBearerToken(state),
      bindHash: hashBearerToken(bindNonce),
      adminUid: req.user.uid,
      orgId: qboScope,
      env,
      createdAt: FieldValue.serverTimestamp(),
      expiresAtMs: Date.now() + 10 * 60 * 1000,
    });
    res.set('Set-Cookie', oauthBindCookie(bindNonce));
    const params = new URLSearchParams({
      client_id: (process.env.QBO_CLIENT_ID || '').trim(),
      response_type: 'code',
      scope: 'com.intuit.quickbooks.accounting',
      redirect_uri: QBO_REDIRECT_URI,
      state,
    });
    res.json({ url: `https://appcenter.intuit.com/connect/oauth2?${params.toString()}` });
  } catch (e: any) {
    console.error('[qbo/oauth/start] failed:', e);
    res.status(500).json({ error: 'Failed to start QuickBooks connection' });
  }
});

app.get('/qbo/oauth/callback', async (req: any, res: any) => {
  const { code, state, realmId, error: oauthError, error_description } = req.query;
  const escHtml = (v: any) => String(v ?? '').replace(/[<>&"']/g, (c: string) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c] as string));
  res.set('Set-Cookie', oauthBindClearCookie());
  if (oauthError) {
    if (isSingleString(state)) {
      await db.collection('qboOAuthStates').doc(hashBearerToken(state)).delete().catch(() => undefined);
    }
    return res.status(400).send(`<h2>Connection cancelled</h2><p>${escHtml(oauthError)}: ${escHtml(error_description || '')}</p><p><a href="${QBO_APP_BASE}/financials">Back to Skyeline OS</a></p>`);
  }
  if (!isSingleString(code) || !isSingleString(state) || !isSingleString(realmId)) {
    return res.status(400).send('Missing code / state / realmId');
  }
  try {
    // Wave35: consume state atomically — get-then-delete let two
    // concurrent callbacks with the same state both pass.
    const stateRef = db.collection('qboOAuthStates').doc(hashBearerToken(state));
    const stateData: any = await db.runTransaction(async (tx: any) => {
      const snap = await tx.get(stateRef);
      if (!snap.exists) return null;
      tx.delete(stateRef);
      return snap.data() || {};
    });
    if (!stateData) {
      return res.status(400).send('Invalid state token. Restart the connection from Skyeline OS.');
    }
    if (!stateData.adminUid || typeof stateData.expiresAtMs !== 'number' || stateData.expiresAtMs < Date.now()) {
      return res.status(400).send('Expired state token. Restart the connection from Skyeline OS.');
    }
    const bindNonce = readOauthBindCookie(req.headers?.cookie);
    if (!bindNonce || !stateData.bindHash
      || !timingSafeStringEqual(hashBearerToken(bindNonce), stateData.bindHash)) {
      return res.status(400).send('Connection must be completed in the browser that started it. Restart the connection from Skyeline OS.');
    }
    const adminProfile = await db.collection('users').doc(stateData.adminUid).get();
    if (!adminProfile.exists || effectiveRole(adminProfile.data()) !== 'admin') {
      return res.status(403).send('Admin access required. Restart the connection from Skyeline OS.');
    }

    const rawCid = process.env.QBO_CLIENT_ID || '';
    const rawSec = process.env.QBO_CLIENT_SECRET || '';
    const qboClientId = rawCid.trim();
    const qboClientSecret = rawSec.trim();
    // Diagnostic: lengths only. P0 round 4 (Blocker E): this used to log the
    // first/last characters of the client id AND the client SECRET — any
    // part of a secret in Cloud Logging is a leak. Lengths are enough to
    // spot a whitespace/truncation problem.
    console.log('[qbo/oauth/callback] cid raw len:', rawCid.length, 'trim len:', qboClientId.length);
    console.log('[qbo/oauth/callback] sec raw len:', rawSec.length, 'trim len:', qboClientSecret.length);
    const basic = Buffer.from(`${qboClientId}:${qboClientSecret}`).toString('base64');
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: QBO_REDIRECT_URI,
    });
    const tokenRes = await fetch('https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${basic}`,
      },
      body: body.toString(),
    });
    if (!tokenRes.ok) {
      const text = await tokenRes.text();
      console.error('[qbo/oauth/callback] token exchange failed:', tokenRes.status, text);
      return res.status(500).send(`Token exchange failed: ${tokenRes.status}`);
    }
    const tokens: any = await tokenRes.json();
    // Wave38: validate BEFORE overwriting the connection — a
    // malformed token response or crafted realmId must never
    // replace a good connection.
    const validated = validateQboCallback(req.query, tokens);
    if (validated.ok === false) {
      return res.status(400).send(`${escHtml(validated.error)}. Restart the connection from Skyeline OS.`);
    }
    const env = ['sandbox', 'production'].includes(stateData.env) ? stateData.env : 'sandbox';

    await db.collection('qboConnections').doc(qboConnectionDocId(stateData.orgId ?? null)).set({
      realmId: validated.realmId,
      accessToken: validated.tokens.accessToken,
      refreshToken: validated.tokens.refreshToken,
      accessTokenExpiresAt: Date.now() + (validated.tokens.expiresIn * 1000),
      refreshTokenExpiresAt: Date.now() + (validated.tokens.refreshExpiresIn * 1000),
      tokenType: validated.tokens.tokenType,
      env,
      orgId: stateData.orgId ?? null,
      scope: 'com.intuit.quickbooks.accounting',
      connectedAt: FieldValue.serverTimestamp(),
      connectedByUid: stateData.adminUid,
      updatedAt: FieldValue.serverTimestamp(),
    });

    res.send(`
      <!doctype html>
      <html><head><meta charset="utf-8"><title>QuickBooks connected</title>
      <style>
        body { font-family: -apple-system, sans-serif; max-width: 480px; margin: 80px auto; text-align: center; }
        .check { font-size: 64px; color: #22c55e; }
        a { display: inline-block; margin-top: 24px; padding: 12px 24px; background: #C9A96E; color: #141414; text-decoration: none; border-radius: 6px; font-weight: 600; }
        code { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; }
      </style>
      </head><body>
        <div class="check">✓</div>
        <h2>QuickBooks connected</h2>
        <p>Skyeline OS is linked to your QuickBooks <strong>${escHtml(env)}</strong> company (realm <code>${escHtml(validated.realmId)}</code>).</p>
        <a href="${QBO_APP_BASE}/financials">Back to Skyeline OS</a>
      </body></html>
    `);
  } catch (e: any) {
    console.error('[qbo/oauth/callback] failed:', e);
    res.status(500).send('Callback failed. Restart the connection from Skyeline OS.');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Late-bound bid + auth route registrations. These MUST be added before the
// catch-all 404 below (Express runs middleware in registration order — anything
// registered after the catch-all is unreachable).
// ─────────────────────────────────────────────────────────────────────────────

// Bid requests: send rough/final bid request emails + SMS to external vendors
// (Phase 1D Slice 1 magic-link flow). Route: POST /api/bid-requests/send
import { registerBidRequestRoute } from './bids/sendBidRequestRoute';
registerBidRequestRoute(app, admin.firestore());

// QBO draw payment links: POST /api/qbo/draw-payment-link + GET /api/qbo/status.
// Lets the client portal mint a QuickBooks online-payment link for a draw.
import { registerQboPaymentLink } from './qbo/paymentLink';
registerQboPaymentLink(app, admin.firestore());

// QBO two-way sync admin routes:
//   POST /api/qbo/reconcile     — match recent QBO Purchases to expenses
//   GET  /api/qbo/sync-status   — connection + token + last-sync snapshot
import { registerQboSyncRoutes } from './qbo/reconcileRoute';
registerQboSyncRoutes(app, admin.firestore());

// (Public magic-link bid endpoint /api/bid-requests/by-token/:token is
// registered at the top of the file in the public allowlist, BEFORE the gate.)

// Post-signup contact linking for new subs (D-012-h).
// Route: POST /api/sub/post-signup-link
import { registerPostSignupLinkRoute } from './auth/postSignupLinkRoute';
registerPostSignupLinkRoute(app, admin.firestore());

// Staff-side resolver for linkReviewQueue entries.
// Route: POST /api/sub/link-queue/:id/resolve
import { registerLinkQueueResolveRoute } from './auth/linkQueueResolveRoute';
registerLinkQueueResolveRoute(app, admin.firestore());

// Bid package dispatch: ONE consolidated email per vendor across all trades
// in a package. Called after per-trade /api/bid-requests/send with skipDispatch.
// Route: POST /api/bid-packages/dispatch
import { registerBidPackageDispatchRoute } from './bids/bidPackageDispatchRoute';
registerBidPackageDispatchRoute(app, admin.firestore());

// Bid request deletion with token + orphan-package cascade.
// Route: POST /api/bid-requests/delete
import { registerDeleteBidRequestRoute } from './bids/deleteBidRequestRoute';
registerDeleteBidRequestRoute(app, admin.firestore());

// Bid award with server-side compliance gate (D-016).
// Route: POST /api/bids/award
import { registerAwardBidRoute } from './bids/awardBidRoute';
registerAwardBidRoute(app, admin.firestore());

// Bid deselect / un-award — inverse of award; releases the
// pending-paperwork hold, voids unsigned POs, unwinds budget sync.
// Route: POST /api/bids/deselect
import { registerDeselectBidRoute } from './bids/deselectBidRoute';
registerDeselectBidRoute(app, admin.firestore());
import { registerPoRoutes } from './bids/generatePoRoute';
registerPoRoutes(app, admin.firestore());

// Bid submission — closes the loop: writes the bid AND flips the parent
// bidRequest.vendors[i].bidStatus = 'submitted' atomically. Without this,
// Tyler's dashboard kept showing invited subs as "pending" forever.
// Route: POST /api/bids/submit
import { registerSubmitBidRoute } from './bids/submitBidRoute';
registerSubmitBidRoute(app, admin.firestore());

// Manual bid recording — the GC records an emailed PDF quote through the
// server (SKY-003 round 11, Fix 1) so ownership provenance is validated
// once, server-side, instead of the modal stamping ownerDisputed: false
// on a direct write.
// Route: POST /api/bids/record-manual
import { registerRecordManualBidRoute } from './bids/recordManualBidRoute';
registerRecordManualBidRoute(app, admin.firestore());

// Bid summary — per-project at-a-glance of every bid package + vendor
// status (INVITED → VIEWED → SUBMITTED → ANALYZED → AWARDED).
// Route: GET /api/projects/:id/bids/summary
import { registerBidsSummaryRoute } from './bids/bidsSummaryRoute';
registerBidsSummaryRoute(app, admin.firestore());

// Bid coverage — per-project trade-by-trade gap analysis. Walks the 22
// canonical construction phases from phaseCatalog and reports MISSING /
// INVITED / SUBMITTED / ANALYZED / AWARDED for each. Drives the
// BidCoveragePanel on the project Bids tab.
// Route: GET /api/projects/:id/bids/coverage
import { registerBidCoverageRoute } from './bids/bidCoverageRoute';
registerBidCoverageRoute(app, admin.firestore());

// Automated Bid Solicitation System — direct-outreach engine that queues +
// emails Utah County contractors for each trade on a project. Sits alongside
// the magic-link bid request flow above.
// Routes:
//   POST   /api/bids/solicit
//   POST   /api/bids/solicit/:projectId/send-all
//   POST   /api/bids/solicit/gardanier
//   GET    /api/bids/solicitations/:projectId
//   POST   /api/bids/solicitations/:id/send
//   POST   /api/bids/solicitations/:id/remind
//   DELETE /api/bids/solicitations/:id
//   GET    /api/bids/trades
import { registerBidSolicitationRoutes } from './bids/bidSolicitationRoutes';
registerBidSolicitationRoutes(app, admin.firestore());

// Route: POST /api/contracts/:id/commencement
import { registerCommenceRoute } from './contracts/commenceRoute';
registerCommenceRoute(app, admin.firestore());

// Sub self-service compliance doc registration (Stream 4 — Wave B).
// Storage upload lands at projects/{projectId}/compliance/{subContactId}/...
// under Stream 1's isOnProject(projectId) rule; this route writes the
// Firestore side and mirrors to users/{uid} for the D-016 award gate.
// Route: POST /api/compliance/upload
import { registerComplianceUploadRoute } from './compliance/uploadRoute';
registerComplianceUploadRoute(app, admin.firestore());

// Sub self-service invoice / pay-application submission (Stream 4 — Wave B).
// Writes to /financials with submittedBy:'sub' so the GC's existing Bills
// page surfaces it; server verifies the sub is awarded on the project.
// Route: POST /api/sub/invoices/submit
import { registerSubmitInvoiceRoute } from './sub/submitInvoiceRoute';
registerSubmitInvoiceRoute(app, admin.firestore());

// (Public lead intake /api/leads/intake + /api/leads/public-intake are
// registered at the top of the file in the public allowlist, BEFORE the gate.)

// (Twilio inbound SMS webhook /api/sms/inbound is registered at the top of the
// file in the public allowlist, BEFORE the /api auth gate.)

// Portal-invite email — sends a stage-specific template (emailTemplates/{id})
// to a client's documented address via SendGrid. Route: POST /api/send-portal-invite
import { registerSendPortalInviteRoute } from './email/sendPortalInviteRoute';
registerSendPortalInviteRoute(app, admin.firestore());

// Configurable notification engine — catalog + seed defaults + live test send.
// Routes: GET /api/notifications/catalog, POST /api/notifications/rules/init,
// POST /api/notifications/test
import { registerNotificationRulesRoutes } from './notifications/rulesRoutes';
registerNotificationRulesRoutes(app, admin.firestore());

// Wave-2 universal fire endpoint — every client-side createNotification call
// site routes through here so audience resolution, per-user prefs, and
// SMS/email/push fan-out run server-side. Auth-gated by authMiddleware.
import { registerFireTriggerRoute } from './notifications/fireTriggerRoute';
registerFireTriggerRoute(app, admin.firestore());

// Skyeline Homes SMS Agent (Phase 1) — staff routes. The webhook was
// registered above the gate (Twilio signature is the auth). These routes are
// gated by staffOnly inside the registrar:
//   POST /api/sms/send
//   GET  /api/sms/threads
//   GET  /api/sms/threads/:id/messages
//   POST /api/sms/contacts
//   GET  /api/sms/contacts
//   POST /api/sms/generate
// Uses ANTHROPIC_API_KEY + TWILIO_* secrets already bound to the api function.
import { registerSmsStaffRoutes } from './sms/routes';
registerSmsStaffRoutes(app, admin.firestore());

// Skyeline Homes Voice AI Receptionist — staff routes:
//   GET /api/voice/calls
//   GET /api/voice/calls/:callSid
//   GET /api/projects/:id/calls
// Gated by staffOnly inside the registrar. Uses ANTHROPIC_API_KEY +
// TWILIO_* secrets already bound to the api function.
import { registerVoiceAgentRoutes } from './voice/voiceAgentRoute';
registerVoiceAgentRoutes(app, admin.firestore());

// ── Financial API routes ────────────────────────────────────────────────────
// Honest sums of records already in Firestore only. The old stub routes
// (profitability-trends, cash-flow-analysis, cash-flow-forecasts,
// company-summary, budget-variances) returned empty/fake data and were
// removed Dec 16, 2026 along with the dead Financials tabs that called
// them. Unknowns are null, never zero.

// Math lives in financial/enhancedSummary.ts (unit-tested): contract
// value covers contracted projects only, costs cover all projects, so
// contractValueMinusRecordedCosts is null while any project is missing
// a contract amount — the two sides must cover the same projects.
import { computeEnhancedSummary } from './financial/enhancedSummary';
app.get('/api/financial/enhanced-summary', requireFinance, async (req: any, res: any) => {
  try {
    const [projectsSnap, expensesSnap, purchaseOrdersSnap] = await Promise.all([
      db.collection('projects').get(),
      db.collectionGroup('expenses').get(),
      db.collection('purchaseOrders').get(),
    ]);
    const projects = await orgFilterRowsForReq(req, projectsSnap.docs.map(d => ({ id: d.id, ...d.data() })));
    const expenses = await orgFilterFinancialForReq(req, expensesSnap.docs.filter(d => d.ref.path.startsWith('projects/')).map(d => ({ ...d.data(), projectId: d.ref.parent.parent?.id || '' })));
    const pos = await orgFilterFinancialForReq(req, purchaseOrdersSnap.docs.map(d => d.data()));
    res.json(computeEnhancedSummary(projects, expenses, pos));
  } catch (e) { res.status(500).json({ error: 'Failed to load financial summary' }); }
});

// Cross-job cash/WIP first slice: per-project contract / billed /
// collected / balance due / AP unpaid / overdue, from client invoices
// (payments core), legacy draws without an invoice, and ap_invoices
// attributed by exact job name. Math + honesty rules (unknown = null,
// never zero; invoice claims its draw so nothing double-counts) live in
// financial/cashWip.ts (unit-tested). Finance-gated like the summary
// above: admin/gc only, PM/client/sub/designer get 403 (D-001).
import { computeCashWip } from './financial/cashWip';
import { validateClientPayment, validateInvoicePayment } from './financial/paymentRecordValidation';
import { todayYmd } from './payments/clientInvoice';
app.get('/api/financial/cash-wip', requireFinance, async (req: any, res: any) => {
  try {
    const [projectsSnap, invoicesSnap, drawsSnap, apSnap] = await Promise.all([
      db.collection('projects').get(),
      // Subcollections: projectId comes from the doc path, not the body,
      // so a stale/missing projectId field can never misattribute money.
      db.collectionGroup('clientInvoices').get(),
      db.collectionGroup('drawPeriods').get(),
      db.collection('ap_invoices').get(),
    ]);
    // id/projectId AFTER the spread: stored fields can never override the
    // doc id or the path-derived project. Collection-group queries match
    // same-named subcollections anywhere, so only projects/{id}/... docs
    // count — anything else is dropped, never misattributed.
    const withProjectId = (d: any) => ({
      ...d.data(),
      id: d.id,
      projectId: d.ref.parent.parent?.id || '',
    });
    const underProjects = (d: any) => d.ref.path.startsWith('projects/');
    res.json(computeCashWip(
      await orgFilterRowsForReq(req, projectsSnap.docs.map(d => ({ ...d.data(), id: d.id }))),
      await orgFilterFinancialForReq(req, invoicesSnap.docs.filter(underProjects).map(withProjectId)),
      await orgFilterFinancialForReq(req, drawsSnap.docs.filter(underProjects).map(withProjectId)),
      await orgFilterFinancialForReq(req, apSnap.docs.map(d => ({ ...d.data(), id: d.id }))),
      todayYmd(),
    ));
  } catch (e) {
    console.error('[financial/cash-wip] error:', e);
    res.status(500).json({ error: 'Failed to load cash/WIP summary' });
  }
});

// ── Invoices (sub-contractor invoice stub) ───────────────────────────────────
// The sub-invoice flow uses /financials in Firestore; these stubs satisfy the
// frontend queries until a dedicated invoice collection is implemented.

app.get('/api/invoices', requireFinance, async (req: any, res: any) => {
  try {
    // Wave38 documents-500: orderBy('createdAt') needed a composite
    // index that was never declared — on any project without a
    // console-created index this threw FAILED_PRECONDITION → 500
    // (Documents tab invoices, Budget, PaymentDashboard). Indexes
    // are now declared, but sort in memory so the route can never
    // 500 again during an index build.
    const snap = await db.collection('financials')
      .where('type', '==', 'invoice')
      .get();
    const invoices = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    invoices.sort((a: any, b: any) => createdAtMs(b) - createdAtMs(a));
    res.json(await orgFilterFinancialForReq(req, invoices));
  } catch (e) { console.error('[money list] error:', e); res.status(500).json({ error: 'Failed to load records' }); }
});

// P0-2: `financials` read rule is isGCOnly() — PM/client/sub/designer → 403
// even when they belong to the project. Only caller is the GC budget page.
app.get('/api/invoices/project/:projectId', requireProjectAccess, async (req: any, res: any) => {
  if (!isGcOrAdmin(req.projectRole)) {
    return res.status(403).json({ error: 'Insufficient permissions' });
  }
  try {
    const snap = await db.collection('financials')
      .where('projectId', '==', req.params.projectId)
      .where('type', '==', 'invoice')
      .get();
    const rows = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    rows.sort((a: any, b: any) => createdAtMs(b) - createdAtMs(a));
    res.json(rows);
  } catch (e) { console.error('[money list] error:', e); res.status(500).json({ error: 'Failed to load records' }); }
});

app.post('/api/invoices/:id/payments', requireFinance, async (req: any, res: any) => {
  try {
    const validated = validateInvoicePayment(req.body);
    if (validated.ok === false) return res.status(400).json({ error: validated.error });
    const invoiceRef = db.collection('financials').doc(req.params.id);
    const invoiceSnap = await invoiceRef.get();
    if (!invoiceSnap.exists) return res.status(404).json({ error: 'Invoice not found' });
    // Only invoice/bill records take payments — never append a payment
    // array onto a client-payment or other financials doc by id.
    const docType = String((invoiceSnap.data() as any)?.type || '');
    if (!['invoice', 'bill'].includes(docType)) {
      return res.status(409).json({ error: 'Record is not an invoice' });
    }
    const payment = {
      ...validated.record,
      recordedByUid: req.user?.uid || null,
      // ISO string, not FieldValue.serverTimestamp(): Firestore rejects
      // server-timestamp sentinels inside arrayUnion elements, so the
      // old shape failed every payment append. The ms timestamp also
      // keeps two otherwise-identical payments from arrayUnion-deduping
      // into one.
      recordedAt: new Date().toISOString(),
    };
    await invoiceRef.update({
      payments: FieldValue.arrayUnion(payment),
      updatedAt: FieldValue.serverTimestamp(),
    });
    res.status(201).json({ success: true, payment: validated.record });
  } catch (e) { res.status(500).json({ error: 'Failed to record payment' }); }
});

app.post('/api/invoices/:id/link-po/:poId', requireFinance, async (req: any, res: any) => {
  try {
    const invoiceRef = db.collection('financials').doc(req.params.id);
    const invoiceSnap = await invoiceRef.get();
    if (!invoiceSnap.exists) return res.status(404).json({ error: 'Invoice not found' });
    const invoice = invoiceSnap.data() as any;
    if (!['invoice', 'bill'].includes(String(invoice?.type || ''))) {
      return res.status(409).json({ error: 'Record is not an invoice' });
    }
    // PO must exist (root collection, or the invoice project's
    // subcollection) and, when both name a project, be the same project.
    let po: any = null;
    const rootPo = await db.collection('purchaseOrders').doc(req.params.poId).get();
    if (rootPo.exists) po = rootPo.data();
    else if (invoice.projectId) {
      const subPo = await db.collection('projects').doc(String(invoice.projectId))
        .collection('purchaseOrders').doc(req.params.poId).get();
      if (subPo.exists) po = { ...subPo.data(), projectId: String(invoice.projectId) };
    }
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    if (invoice.projectId && po.projectId
      && String(invoice.projectId) !== String(po.projectId)) {
      return res.status(409).json({ error: 'Purchase order belongs to a different project' });
    }
    await invoiceRef.update({
      linkedPoId: req.params.poId,
      updatedAt: FieldValue.serverTimestamp(),
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Failed to link PO' }); }
});

// ── Purchase Orders ──────────────────────────────────────────────────────────

app.get('/api/purchase-orders', requireStaff, async (req: any, res: any) => {
  try {
    // Wave 6: PM only assigned-project POs (was every PO).
    const scope = await accessibleProjectIds(db, req.user.uid, req.userProfile?.role);
    const rows = scope === 'all'
      ? (await db.collection('purchaseOrders').orderBy('createdAt', 'desc').get()).docs.map(d => ({ id: d.id, ...d.data() }))
      : await docsForProjects(db, 'purchaseOrders', scope);
    res.json(await orgFilterFinancialForReq(req, rows));
  } catch (e) { console.error('[money list] error:', e); res.status(500).json({ error: 'Failed to load records' }); }
});

// P0-2: both PO list routes mirror the `purchaseOrders` read rule —
// admin/gc and an assigned PM (requireProjectAccess proved assignment) read
// every PO on the project; a sub reads only POs naming them as vendor;
// client/designer → 403 (no PO access in the rules).
app.get('/api/purchase-orders/project/:projectId', requireProjectAccess, async (req: any, res: any) => {
  if (filterPurchaseOrdersForRole(req.projectRole, req.user.uid, []) === null) {
    return res.status(403).json({ error: 'Insufficient permissions' });
  }
  try {
    const snap = await db.collection('purchaseOrders')
      .where('projectId', '==', req.params.projectId)
      .orderBy('createdAt', 'desc')
      .get();
    res.json(filterPurchaseOrdersForRole(
      req.projectRole,
      req.user.uid,
      snap.docs.map((d: any) => ({ id: d.id, ...d.data() })),
    ) || []);
  } catch (e) { console.error('[money list] error:', e); res.status(500).json({ error: 'Failed to load records' }); }
});

app.get('/api/purchase-orders/available/:projectId', requireProjectAccess, async (req: any, res: any) => {
  if (filterPurchaseOrdersForRole(req.projectRole, req.user.uid, []) === null) {
    return res.status(403).json({ error: 'Insufficient permissions' });
  }
  try {
    const snap = await db.collection('purchaseOrders')
      .where('projectId', '==', req.params.projectId)
      .where('status', 'in', ['draft', 'sent'])
      .get();
    res.json(filterPurchaseOrdersForRole(
      req.projectRole,
      req.user.uid,
      snap.docs.map((d: any) => ({ id: d.id, ...d.data() })),
    ) || []);
  } catch (e) { console.error('[money list] error:', e); res.status(500).json({ error: 'Failed to load records' }); }
});

app.get('/api/purchase-orders/subcontractor/:subId', requireStaff, async (req: any, res: any) => {
  try {
    const snap = await db.collection('purchaseOrders')
      .where('subId', '==', req.params.subId)
      .orderBy('createdAt', 'desc')
      .get();
    // Wave33: PM sees only assigned-project POs.
    const scope = await accessibleProjectIds(db, req.user.uid, req.userProfile?.role);
    const rows = snap.docs.map(d => ({ id: d.id, ...d.data() } as any))
      .filter((r: any) => scope === 'all' || scope.includes(String(r.projectId || '')));
    res.json(await orgFilterFinancialForReq(req, rows));
  } catch (e) { console.error('[money list] error:', e); res.status(500).json({ error: 'Failed to load records' }); }
});

app.post('/api/purchase-orders/:poId/send', requireStaff, async (req: any, res: any) => {
  try {
    // Wave33: PM only on assigned projects (derive project from PO).
    const poSnap = await db.collection('purchaseOrders').doc(req.params.poId).get();
    if (!poSnap.exists) return res.status(404).json({ error: 'Purchase order not found' });
    const scope = await accessibleProjectIds(db, req.user.uid, req.userProfile?.role);
    if (scope !== 'all' && !scope.includes(String((poSnap.data() as any).projectId || ''))) {
      return res.status(403).json({ error: 'Not assigned to this project' });
    }
    await poSnap.ref.update({
      status: 'sent',
      sentAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Failed to send PO' }); }
});

// P0-3 (isolation round 2): was an IDOR — requireProjectAccess resolved the
// project from a caller-supplied body/query projectId (the path only has
// :poId), then ANY PO id was signed. Now requirePoProjectAccess derives the
// project from the PO doc itself (a mismatching hint is a 403), and only the
// intended signer may sign:
//   * the sub/vendor named on the PO (isPoSigner: subId/subUserId/vendorId/
//     vendorUid == caller uid), or
//   * admin/gc recording a signature on the vendor's behalf (the GC
//     documents page Sign button) — stamped signedOnBehalf: true.
// PM / client / designer / any other sub → 403.
// TODO(P0-3): PurchaseOrdersSection renders a Sign button in the CLIENT
// portal (SkyelineClientPortal → DocumentsTab); clients are not a PO party
// and now get 403 — hide the button there. A vendor named on the PO but not
// on the project's assignedUserIds is also denied by requireProjectAccess;
// if suppliers need to sign without project assignment, relax that here.
app.post('/api/purchase-orders/:poId/sign', requirePoProjectAccess, async (req: any, res: any) => {
  try {
    const uid: string = req.user.uid;
    const po = req.po?.data || {};
    const isSigner = isPoSigner(po, uid);
    const onBehalf = !isSigner && isGcOrAdmin(req.projectRole);
    if (!isSigner && !onBehalf) {
      return res.status(403).json({ error: 'Only the vendor on this purchase order may sign it' });
    }
    const status = String(po.status || '');
    if (status === 'signed') return res.status(409).json({ error: 'Purchase order already signed' });
    if (['cancelled', 'canceled', 'void', 'voided'].includes(status)) {
      return res.status(409).json({ error: `Purchase order is ${status}` });
    }
    await db.collection('purchaseOrders').doc(req.po.id).update({
      status: 'signed',
      signedAt: FieldValue.serverTimestamp(),
      signedBy: uid,
      signedOnBehalf: onBehalf,
      updatedAt: FieldValue.serverTimestamp(),
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Failed to sign PO' }); }
});

// ── Client Payments ──────────────────────────────────────────────────────────

app.get('/api/client-payments', requireFinance, async (req: any, res: any) => {
  try {
    const snap = await db.collection('financials')
      .where('type', '==', 'client-payment')
      .orderBy('createdAt', 'desc')
      .get();
    res.json(await orgFilterFinancialForReq(req, snap.docs.map(d => ({ id: d.id, ...d.data() }))));
  } catch (e) { console.error('[money list] error:', e); res.status(500).json({ error: 'Failed to load records' }); }
});

app.post('/api/client-payments', requireFinance, async (req: any, res: any) => {
  try {
    const validated = validateClientPayment(req.body);
    if (validated.ok === false) return res.status(400).json({ error: validated.error });
    const paymentOrgId = await resolveOrgIdForWrite(db as any, {
      uid: req.user?.uid,
      projectId: String(validated.record.projectId),
    });
    const ref = await db.collection('financials').add({
      ...validated.record,
      ...(paymentOrgId ? { orgId: paymentOrgId } : {}),
      type: 'client-payment',
      createdBy: req.user?.uid || null,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    const doc = await ref.get();
    res.status(201).json({ id: doc.id, ...doc.data() });
  } catch (e) { res.status(500).json({ error: 'Failed to create payment' }); }
});

app.put('/api/client-payments/:id', requireFinance, async (req: any, res: any) => {
  try {
    const validated = validateClientPayment(req.body);
    if (validated.ok === false) return res.status(400).json({ error: validated.error });
    const ref = db.collection('financials').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Payment not found' });
    // Type is immutable here: an update can never turn a client payment
    // into an invoice/bill (or edit some other financials doc by id).
    if (String((snap.data() as any)?.type || '') !== 'client-payment') {
      return res.status(409).json({ error: 'Record is not a client payment' });
    }
    await ref.update({
      ...validated.record,
      updatedBy: req.user?.uid || null,
      updatedAt: FieldValue.serverTimestamp(),
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Failed to update payment' }); }
});

app.delete('/api/client-payments/:id', requireFinance, async (req: any, res: any) => {
  try {
    const ref = db.collection('financials').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Payment not found' });
    if (String((snap.data() as any)?.type || '') !== 'client-payment') {
      return res.status(409).json({ error: 'Record is not a client payment' });
    }
    await ref.delete();
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Failed to delete payment' }); }
});

// ── Estimates: approved (top-level, not project-scoped) ──────────────────────

// Wave33: requireFinance — PM read all approved pricing company-wide.
app.get('/api/estimates/approved', requireFinance, async (req: any, res: any) => {
  try {
    const snap = await db.collection('estimates')
      .where('status', '==', 'approved')
      .orderBy('updatedAt', 'desc')
      .get();
    res.json(await orgFilterFinancialForReq(req, snap.docs.map(d => ({ id: d.id, ...d.data() }))));
  } catch (e) { console.error('[money list] error:', e); res.status(500).json({ error: 'Failed to load records' }); }
});

// ── Deprecated legacy chat endpoints ─────────────────────────────────────────
// Do not fake successful message delivery. The legacy ChatThread was retired
// from active views; supported messages live in Firestore Communication Center.
app.get('/api/chat/threads/:threadId/messages', (_req: any, res: any) => {
  res.status(410).json({ error: 'Legacy chat retired. Use /communications.' });
});
app.post('/api/chat/messages', (_req: any, res: any) => {
  res.status(410).json({ error: 'Legacy chat retired. Use /communications.' });
});

// Catch-all 404 — must come AFTER all route registrations (QBO routes above included)
app.use('*', (req: any, res: any) => {
  console.log(`❌ 404 - API endpoint not found: ${req.method} ${req.originalUrl}`);
  res.status(404).json({
    error: 'API endpoint not found',
    method: req.method,
    path: req.originalUrl,
    timestamp: new Date().toISOString(),
  });
});

// Legacy Socket.IO polling removed. Firebase Hosting / Cloud Functions does not
// guarantee session affinity between long-poll requests. The legacy consumers
// were replaced with Firestore-backed Communication Center and task polling.
// A transient 400 or missing socket must not block project rendering.

// API function — bound to Anthropic + Meta + QBO credentials via Secret Manager
exports.api = onRequest(
  {
    cors: true,
    secrets: [
      'ANTHROPIC_API_KEY',
      'META_APP_ID',
      'META_APP_SECRET',
      'META_PAGE_ID',
      'META_IG_BUSINESS_ID',
      'META_PAGE_ACCESS_TOKEN',
      'QBO_CLIENT_ID',
      'QBO_CLIENT_SECRET',
      'QBO_ENV',
      // Ingestion Lab OAuth — Gmail + Drive use one Google OAuth client.
      'GOOGLE_CLIENT_ID',
      'GOOGLE_CLIENT_SECRET',
      // Google Places (New) autocomplete proxy for jobsite address entry.
      'GOOGLE_MAPS_API_KEY',
      // Bid request route (/api/bid-requests/send) reads these via process.env.
      // Same secret names as the standalone dispatchNotification function uses.
      'RESEND_API_KEY',
      'TWILIO_ACCOUNT_SID',
      'TWILIO_AUTH_TOKEN',
      'TWILIO_FROM_NUMBER',
      // Skyeline Homes SMS Agent (Phase 1) signs Twilio webhook callbacks
      // against this URL. Set after deploy: e.g. https://skyelineos.web.app/api/sms/webhook.
      // When unset the validator falls back to the host header.
      'TWILIO_WEBHOOK_URL',
      // 10DLC Messaging Service SID (MG...). When set, all outbound SMS from
      // smsService.sendSms route through this campaign instead of the raw From
      // number. Required for 10DLC compliance once the campaign is approved.
      'TWILIO_MESSAGING_SERVICE_SID',
      'APP_BASE_URL',
      // Crestview Solace lead-intake form (/api/leads/intake) shared secret.
      'LEAD_INTAKE_SECRET',
      // QA harness: GitHub PAT (actions:write) to dispatch the qa-suite workflow,
      // and the shared bearer the workflow uses to post results back.
      'GH_DISPATCH_TOKEN',
      'QA_REPORT_TOKEN',
      // Stripe ACH (payments/stripeAch.ts) is disabled by default and NOT
      // bound yet: binding a secret that does not exist in Secret Manager
      // breaks the deploy. Tyler's exact go-live steps (create secrets in
      // test mode first, THEN uncomment these names, flip the flag last):
      // docs/STRIPE_ACH_GO_LIVE.md. Staff checklist: Settings →
      // Integrations (GET /api/stripe/ach/checklist, admin/gc only).
      //   'STRIPE_SECRET_KEY', 'STRIPE_PUBLISHABLE_KEY',
      //   'STRIPE_WEBHOOK_SECRET', 'STRIPE_ACH_ENABLED',
    ],
    memory: '512MiB',
    timeoutSeconds: 540, // Reels can take 30-90s to process
  },
  app,
);


// ── Phase 3: Notification dispatch (email + SMS) ─────────────────────────────
export { dispatchNotification } from './notifications/dispatch';

// ── Delayed-step executor for the configurable notification engine. Runs every
//    5 min; fires due notificationJobs (multi-step / delayed automation steps).
export { notificationJobSweep } from './notifications/notificationJobs';

// ── New-lead alert: on every clients/{id} create (any avenue), notify admins
//    in-app + push + forced SMS. dispatchNotification does the actual sending.
export { newLeadAlert } from './leads/newLeadAlert';

// (The /api/bid-requests/send, /api/bid-requests/by-token/:token,
//  /api/sub/post-signup-link, and /api/sub/link-queue/:id/resolve routes
//  are registered above, just before the catch-all 404. Don't add them again
//  here — Express middleware runs in registration order and the catch-all
//  swallows anything added after it.)

// ── Phase 3: Scheduled due-date sweep (7am MT daily) ─────────────────────────
export { dueSweep } from './notifications/scheduledDueSweep';
export { tradeProgressHourlySweep } from './tradeProgress/sweep';

// ── Wave-2: Schedule slip sweep (7:30am MT daily). Fires schedule_slip for any
//    active project that transitioned into amber/red since yesterday. Idempotent
//    via projects.scheduleSlipLastFiredOn marker.
export { scheduleSlipSweep } from './notifications/scheduleSlipSweep';

// ── Skyeline OS task system: assignment + completion loop. ───────────────────
//    dailyDigestSweep    7:30am MT — sends task reminders + Tyler's morning
//                                     summary; also runs the overdue check.
//    overdueTaskSweep    8:00am MT — standalone safety-net overdue pass that
//                                     escalates HIGH-priority overdue tasks
//                                     to Tyler via the notifications pipeline.
export { dailyDigestSweep } from './tasks/dailyDigestCron';
export { overdueTaskSweep } from './tasks/overdueChecker';

// ── Auto-create Firebase Auth account for every contact with an email ────────
// Lets any contact use the "Forgot password" flow without an admin first
// having to manually invite them.
export { ensureContactAuthAccount } from './auth/ensureContactAuth';

// ── One-shot backfill: scan all contacts and run the same flow. Runs on
//    a 5-minute schedule but writes a marker doc after the first
//    successful run and exits early afterwards.
export { oneShotContactAuthBackfill } from './auth/contactAuthBackfill';

// ── Warranty reminders: when a project gets a moveInDate, auto-create
//    reminders at 3 / 6 / 11 / 12 months from that date.
export { createWarrantyReminders } from './projects/warrantyReminders';

// ── One-shot: remap legacy project phases to the new client milestones.
//    Runs on a 5-min schedule, writes a marker after a clean run, exits early
//    thereafter. Idempotent.
export { oneShotPhaseMigration } from './projects/phaseMigration';

// ── Recommended-For-You bridge: when a client sets aside a recommended look,
//    create a client "upload a photo" task; complete it when they upload; notify
//    the designers throughout. (Clients can't write projectTasks directly.)
export { recommendationTaskBridge } from './projects/recommendationTaskBridge';

// ── Selection internal-field guard: moves vendor/internal fields off the
//    client-readable main selection doc into selections/{id}/internal/data.
export { selectionInternalGuard } from './projects/selectionInternalGuard';

// ── One-shot selection-internal sweep: REMOVED Dec 17, 2026. The sweep
//    completed clean in prod (marker _admin/selectionInternalMigration:
//    scanned=1, moved=0, errors=0), so the 5-minute scheduled function
//    no longer needs to exist — selectionInternalGuard above remains
//    the permanent backstop for any future stray internal field.
//    The marker doc is deliberately left in Firestore as the record
//    of the completed run; do not delete it. Deploying this removal
//    deletes the deployed function + its scheduler job (firebase
//    deploy --only functions prompts / needs --force non-interactively).

// ── AP Invoice Scanner: scheduled every 30 minutes ────────────────────────────
// Scans Gmail for invoice emails, classifies with Claude Haiku, stores in
// ap_invoices Firestore collection, and emails review prompts (in-app approve/reject).
// scheduledApScan removed — OpenClaw cron handles the 30-min trigger instead (no IAM issues)


// (qboOAuth standalone removed — routes folded into the api Express app
//  to avoid the org-IAM block on new public Cloud Functions.)

// (analyzeBill standalone function removed — moved into api Express app at /api/analyze-bill
//  to avoid org policy blocking allUsers IAM on a separate Cloud Run service)