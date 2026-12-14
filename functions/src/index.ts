const { onRequest } = require("firebase-functions/v2/https");
const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
import { registerIngestionLabOAuth } from './ingestionLab/oauthHandlers';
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
import { registerApPublicRoutes }   from './ap/apRoutes';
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

// Initialize Firebase Admin
admin.initializeApp();
const db = admin.firestore();

const app = express();

app.use(cors({ origin: true }));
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
registerLeadIntakeRoute(app, admin.firestore());
registerQboWebhookRoutes(app, admin.firestore()); // POST /api/qbo/webhook + GET /api/qbo/sync-customers
registerApPublicRoutes(app, admin.firestore()); // POST /api/ap/telegram-callback (no auth)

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
registerFeedbackRoutes(app);         // POST /api/feedback (authenticated, with optional screenshot upload)
registerApRoutes(app, db);          // /api/ap/{scan,invoices,:id,summary}

// Real Firestore API endpoints
// Global project list — staff only. Clients/subs use per-project endpoints.
// P0-4 (isolation round 2b): was company-wide for any staff role. admin/gc
// still get every project; a PM gets ONLY assigned projects (projects read
// rule: isGCOnly() || pmInList()).
app.get('/api/projects', requireStaff, async (req: any, res: any) => {
  try {
    const scope = await accessibleProjectIds(db, req.user.uid, req.userProfile?.role);
    const projects = scope === 'all'
      ? (await db.collection('projects').get()).docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
      : await projectsByIds(db, scope);

    console.log(`📊 Firebase Functions: Retrieved ${projects.length} projects from Firestore`);
    res.json(projects);
  } catch (error) {
    console.error('❌ Firebase Functions get projects error:', error);
    res.status(500).json({ error: 'Failed to fetch projects' });
  }
});

// Real Firestore contacts endpoints with normalization — staff-only view of the CRM.
// P0-4 review: left staff-wide ON PURPOSE — matches the contacts read rule
// (`allow read: if isGC()`, which includes PM). contacts carry no project
// key, so the rules document this as a staff-wide residual
// (docs/pm-project-isolation-plan.md). Narrowing the API alone would not
// close anything (a PM can read the collection directly). Client/sub/
// designer are already 403 via requireStaff.
app.get('/api/contacts', requireStaff, async (req: any, res: any) => {
  try {
    console.log('🔍 Firebase Functions: Fetching contacts from Firestore...');
    const contactsSnapshot = await db.collection('contacts').get();
    const contacts = contactsSnapshot.docs.map(doc => {
      const data = doc.data();
      // Normalize role/type fields for frontend compatibility
      const normalizedContact = {
        id: doc.id,
        ...data,
        // Ensure both role and type fields exist
        role: data.role || data.type || 'client',
        type: data.type || data.role || 'client',
        // Normalize array fields
        associatedProjects: Array.isArray(data.associatedProjects) 
          ? data.associatedProjects 
          : (data.associatedProjects ? [data.associatedProjects] : []),
        tags: Array.isArray(data.tags) 
          ? data.tags 
          : (data.tags ? [data.tags] : []),
        trades: Array.isArray(data.trades) 
          ? data.trades 
          : (data.trade ? [data.trade] : [])
      };
      return normalizedContact;
    });
    
    // (P0-4: stopped logging every contact / client name to Cloud Logging.)
    console.log(`📋 Firebase Functions: Retrieved ${contacts.length} contacts from Firestore`);
    
    // If no contacts in Firestore, return some default contacts
    if (contacts.length === 0) {
      console.log('📋 No contacts found in Firestore, returning default contacts');
      const defaultContacts = [
        {
          id: "1",
          name: "ABC Construction",
          type: "subcontractor",
          role: "subcontractor",
          trade: "Electrical",
          email: "contact@abcconstruction.com",
          phone: "(555) 123-4567",
          associatedProjects: [],
          tags: [],
          trades: ["Electrical"]
        },
        {
          id: "2", 
          name: "Johnson Family",
          type: "client",
          role: "client",
          email: "johnsons@email.com",
          phone: "(555) 987-6543",
          associatedProjects: [],
          tags: [],
          trades: []
        }
      ];
      res.json(defaultContacts);
    } else {
      res.json(contacts);
    }
  } catch (error) {
    console.error('❌ Firebase Functions get contacts error:', error);
    res.status(500).json({ error: 'Failed to fetch contacts' });
  }
});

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
    res.json({
      name: typeof d.name === 'string' ? d.name : '',
      email: typeof d.email === 'string' ? d.email : '',
      phone: typeof d.phone === 'string' ? d.phone : '',
    });
  } catch (error) {
    console.error('[client-summary] error:', error);
    res.status(500).json({ error: 'Failed to load client summary' });
  }
});

app.get('/api/project-managers', (req: any, res: any) => {
  res.json([
    {
      id: 1,
      name: "David Wilson",
      role: "Senior Project Manager",
      email: "david.wilson@skylinehomes.com",
      phone: "(555) 111-2222",
      projects: ["Modern Lakehouse", "Suburban Estate"]
    },
    {
      id: 2,
      name: "Lisa Martinez",
      role: "Project Manager", 
      email: "lisa.martinez@skylinehomes.com",
      phone: "(555) 333-4444",
      projects: ["Downtown Condo"]
    },
    {
      id: 3,
      name: "Tom Anderson",
      role: "Junior Project Manager",
      email: "tom.anderson@skylinehomes.com",
      phone: "(555) 555-6666", 
      projects: []
    }
  ]);
});

app.get('/api/notifications', (req: any, res: any) => {
  res.json([
    {
      id: 1,
      message: "Welcome to your Firebase-deployed app!",
      type: "info",
      timestamp: new Date().toISOString(),
      read: false
    },
    {
      id: 2,
      message: "Project 'Modern Lakehouse' updated",
      type: "update", 
      timestamp: new Date(Date.now() - 3600000).toISOString(),
      read: true
    }
  ]);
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
    
    const project = {
      id: projectDoc.id,
      ...projectDoc.data()
    };
    
    console.log(`✅ Successfully retrieved project ${projectId} from Firestore`);
    res.json(project);
  } catch (error) {
    console.error('❌ Firebase Functions get project error:', error);
    res.status(500).json({ error: 'Failed to fetch project' });
  }
});

// Archive is a project mutation — staff only + project ownership.
app.patch('/api/projects/:id/archive', requireStaff, requireProjectAccess, (req: any, res: any) => {
  res.json({ success: true, message: 'Project archived successfully' });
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
    console.error('❌ Get project schedule error:', error);
    res.status(500).json({ error: 'Failed to fetch project schedule' });
  }
});

// Schedule regeneration mutates project data — staff only.
app.post('/api/projects/:id/schedule/generate', requireStaff, requireProjectAccess, (req: any, res: any) => {
  res.json({ success: true, message: 'Schedule generated successfully' });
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
    console.error('❌ Get project dependencies error:', error);
    res.json([]); // Graceful fallback
  }
});

app.get('/api/projects/:id/photos', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = req.params.id;
    const photosSnapshot = await db.collection('photos')
      .where('projectId', '==', projectId)
      .get();
    
    const photos = photosSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    }));
    
    res.json(photos);
  } catch (error) {
    console.error('❌ Get project photos error:', error);
    res.json([]); // Graceful fallback
  }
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
    const estimates = estimatesSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    }));
    
    console.log(`📊 Retrieved ${estimates.length} estimates from Firestore`);
    res.json(estimates);
  } catch (error) {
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
    console.error('❌ Get approved estimates error:', error);
    res.json([]);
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
    console.error('❌ Get approved estimates error:', error);
    res.json([]);
  }
});

// Real Firestore bids endpoints
// Bids reveal competitive sub pricing — restrict to staff on this project.
app.get('/api/bids/:projectId', requireBidsStaff, requireProjectAccess, async (req: any, res: any) => {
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
    console.error('❌ Get bids error:', error);
    res.json([]);
  }
});

// Real Firestore trades endpoints
app.get('/api/trades', async (req: any, res: any) => {
  try {
    const tradesSnapshot = await db.collection('trades').get();
    
    if (tradesSnapshot.empty) {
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
      const batch = db.batch();
      defaultTrades.forEach(trade => {
        const tradeRef = db.collection('trades').doc();
        batch.set(tradeRef, {
          ...trade,
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        });
      });
      await batch.commit();
      
      return res.json(defaultTrades);
    }
    
    const trades = tradesSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    }));
    
    console.log(`🔧 Retrieved ${trades.length} trades from Firestore`);
    res.json(trades);
  } catch (error) {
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
    
    const docRef = await db.collection('trades').add({
      ...tradeData,
      isActive: tradeData.isActive !== false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    
    const tradeDoc = await docRef.get();
    const trade = {
      id: tradeDoc.id,
      ...tradeDoc.data()
    };
    
    console.log(`✅ Created trade: ${trade.name}`);
    res.status(201).json(trade);
  } catch (error) {
    console.error('❌ Create trade error:', error);
    res.status(500).json({ error: 'Failed to create trade' });
  }
});

app.patch('/api/trades/:id', requireStaff, async (req: any, res: any) => {
  try {
    const tradeId = req.params.id;
    const tradeData = req.body;
    
    await db.collection('trades').doc(tradeId).update({
      ...tradeData,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    
    console.log(`✅ Updated trade: ${tradeId}`);
    res.json({ success: true, message: 'Trade updated successfully' });
  } catch (error) {
    console.error('❌ Update trade error:', error);
    res.status(500).json({ error: 'Failed to update trade' });
  }
});

// Deleting a trade cascades — gc-only.
app.delete('/api/trades/:id', requireGcOnly, async (req: any, res: any) => {
  try {
    const tradeId = req.params.id;
    
    await db.collection('trades').doc(tradeId).delete();
    
    console.log(`✅ Deleted trade: ${tradeId}`);
    res.json({ success: true, message: 'Trade deleted successfully' });
  } catch (error) {
    console.error('❌ Delete trade error:', error);
    res.status(500).json({ error: 'Failed to delete trade' });
  }
});

// Contacts endpoints with full CRUD — staff only (contacts are the sub/vendor CRM).
app.post('/api/contacts', requireStaff, async (req: any, res: any) => {
  try {
    console.log('🔍 Firebase Functions: Received contact creation request v2');
    console.log('📋 Request headers:', req.headers);
    console.log('📋 Request body type:', typeof req.body);
    console.log('📋 Request body:', JSON.stringify(req.body, null, 2));
    
    const contactData = req.body;
    
    // Validate that we received actual data
    if (!contactData || typeof contactData !== 'object') {
      console.error('❌ Invalid request body - not an object:', contactData);
      return res.status(400).json({ error: 'Invalid request body - expected JSON object' });
    }
    
    // Ensure we have required fields
    if (!contactData.name || typeof contactData.name !== 'string' || contactData.name.trim() === '') {
      console.error('❌ Missing or invalid name field:', contactData.name);
      return res.status(400).json({ error: 'Name is required and must be a non-empty string' });
    }
    
    // Ensure type field exists, map from role if needed
    if (!contactData.type && contactData.role) {
      contactData.type = contactData.role;
      console.log('🔄 Mapped role to type:', contactData.role, '→', contactData.type);
    }
    
    // Default type if none provided
    if (!contactData.type) {
      contactData.type = 'client';
      console.log('🔄 Set default type: client');
    }
    
    console.log('📋 Final contact data before save:', JSON.stringify(contactData, null, 2));
    
    // Add contact to Firestore
    const docRef = await db.collection('contacts').add({
      ...contactData,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    
    // Get the created contact
    const contactDoc = await docRef.get();
    const contact = {
      id: contactDoc.id,
      ...contactDoc.data()
    };
    
    console.log(`✅ Successfully created contact "${contact.name}" with ID: ${contact.id} and type: ${contact.type}`);
    res.status(201).json(contact);
  } catch (error) {
    console.error('❌ Firebase Functions create contact error:', error);
    console.error('❌ Error stack:', (error as Error).stack);
    res.status(500).json({ error: 'Failed to create contact', details: (error as Error).message });
  }
});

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

    await ref.update({
      ...updateData,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    
    console.log(`✅ Updated contact: ${contactId}`);
    res.json({ success: true, message: 'Contact updated successfully' });
  } catch (error) {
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
    console.error('❌ Delete contact error:', error);
    res.status(500).json({ error: 'Failed to delete contact' });
  }
});

// Real Firestore documents endpoints — staff only for the global view.
// P0-4: admin/gc read all; a PM reads only documents on assigned projects
// (documents read rule: isProjectScopedStaff(projectId)). Documents with no
// projectId are GC-only, as in the rules.
app.get('/api/documents', requireStaff, async (req: any, res: any) => {
  try {
    const scope = await accessibleProjectIds(db, req.user.uid, req.userProfile?.role);
    const documents = scope === 'all'
      ? (await db.collection('documents').get()).docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
      : await docsForProjects(db, 'documents', scope);

    console.log(`📄 Retrieved ${documents.length} documents from Firestore`);
    res.json(documents);
  } catch (error) {
    console.error('❌ Get documents error:', error);
    res.json([]);
  }
});

// Real Firestore tasks endpoints — global list is staff-only.
// P0-4: admin/gc read all; a PM reads only tasks on assigned projects
// (tasks read rule: isProjectScopedStaff(projectId)).
app.get('/api/tasks', requireStaff, async (req: any, res: any) => {
  try {
    const scope = await accessibleProjectIds(db, req.user.uid, req.userProfile?.role);
    const tasks = scope === 'all'
      ? (await db.collection('tasks').get()).docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
      : await docsForProjects(db, 'tasks', scope);

    console.log(`✅ Retrieved ${tasks.length} tasks from Firestore`);
    res.json(tasks);
  } catch (error) {
    console.error('❌ Get tasks error:', error);
    res.json([]);
  }
});

// P0-4: same scoping as GET /api/tasks. (projectId == + isActive == is an
// equality-only query, served by the single-field indexes — no composite.)
app.get('/api/tasks/all-active', requireStaff, async (req: any, res: any) => {
  try {
    const scope = await accessibleProjectIds(db, req.user.uid, req.userProfile?.role);
    const tasks = scope === 'all'
      ? (await db.collection('tasks').where('isActive', '==', true).get())
          .docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
      : await docsForProjects(db, 'tasks', scope, (q) => q.where('isActive', '==', true));

    console.log(`✅ Retrieved ${tasks.length} active tasks from Firestore`);
    res.json(tasks);
  } catch (error) {
    console.error('❌ Get active tasks error:', error);
    res.json([]);
  }
});

// Real Firestore search endpoint — staff-only cross-project search.
// P0-4: projects + tasks are scoped like GET /api/projects and /api/tasks
// (PM → assigned projects only). Contacts stay staff-wide, matching the
// contacts read rule (isGC()) — see GET /api/contacts.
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
    const projectRows: any[] = scope === 'all'
      ? (await db.collection('projects').get()).docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
      : await projectsByIds(db, scope);
    const projects = projectRows.map((p: any) => ({
      type: 'project',
      ...p,
    })).filter((item: any) =>
      item.name?.toLowerCase().includes(query) ||
      item.clientName?.toLowerCase().includes(query)
    );
    
    // Search contacts
    const contactsSnapshot = await db.collection('contacts').get();
    const contacts = contactsSnapshot.docs.map(doc => ({
      id: doc.id,
      type: 'contact',
      ...doc.data()
    })).filter(item => 
      item.name?.toLowerCase().includes(query) ||
      item.email?.toLowerCase().includes(query) ||
      item.company?.toLowerCase().includes(query)
    );
    
    // Search tasks
    const taskRows: any[] = scope === 'all'
      ? (await db.collection('tasks').get()).docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
      : await docsForProjects(db, 'tasks', scope);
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
    console.error('❌ Search error:', error);
    res.json([]);
  }
});

// Branding endpoint
app.get('/api/branding', (req: any, res: any) => {
  res.json({
    companyName: "Skyeline Homes",
    logo: "/assets/skyeline-logo.png",
    primaryColor: "#2563eb",
    secondaryColor: "#10b981",
    accentColor: "#f59e0b",
    theme: "light"
  });
});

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
    
    const docRef = await db.collection('projects').add({
      ...projectData,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    
    const projectDoc = await docRef.get();
    const project = {
      id: projectDoc.id,
      ...projectDoc.data()
    };
    
    console.log(`✅ Created project: ${project.name}`);
    res.status(201).json(project);
  } catch (error) {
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
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    
    console.log(`✅ Updated project: ${projectId}`);
    res.json({ success: true, message: 'Project updated successfully' });
  } catch (error) {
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
    
    const docRef = await db.collection('estimates').add({
      ...estimateData,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    
    const estimateDoc = await docRef.get();
    const estimate = {
      id: estimateDoc.id,
      ...estimateDoc.data()
    };
    
    console.log(`✅ Created estimate: ${estimate.name}`);
    res.status(201).json(estimate);
  } catch (error) {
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

    updateData.updatedAt = admin.firestore.FieldValue.serverTimestamp();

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

    const docRef = await db.collection('tasks').add({
      ...taskData,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    
    const taskDoc = await docRef.get();
    const task = {
      id: taskDoc.id,
      ...taskDoc.data()
    };
    
    console.log(`✅ Created task: ${task.title}`);
    res.status(201).json(task);
  } catch (error) {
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
    const projects: any[] = isGc
      ? (await db.collection('projects').get()).docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
      : await projectsByIds(db, scope);

    const activeProjects = projects.filter((p: any) => p.status === 'in_progress' || p.status === 'active');
    const completedProjects = projects.filter((p: any) => p.status === 'completed');

    // Calculate total revenue from completed projects (admin/gc only)
    const totalRevenue = isGc
      ? completedProjects.reduce((sum: number, project: any) => {
          return sum + (project.actualCost || project.estimatedBudget || 0);
        }, 0)
      : null;

    // Get task statistics
    const rawTasks: any[] = isGc
      ? (await db.collection('tasks').get()).docs.map((doc: any) => ({ id: doc.id, ...doc.data() }))
      : await docsForProjects(db, 'tasks', scope);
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
      recentProjects: projects.slice(0, 5),
      upcomingTasks: tasks.filter(t => t.status !== 'completed').slice(0, 5)
    };
    
    console.log(`📊 Dashboard data compiled: ${projects.length} projects, ${tasks.length} tasks`);
    res.json(dashboardData);
  } catch (error) {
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
app.get('/api/projects/:projectId/selections', requireProjectAccess, async (req: any, res: any) => {
  try {
    const { projectId } = req.params;
    const snap = await db.collection('projects').doc(projectId).collection('selections').orderBy('createdAt', 'asc').get();
    const rows = filterSelectionsForRole(
      req.projectRole,
      snap.docs.map((d: any) => ({ id: d.id, ...d.data() })),
    );
    res.json(rows.map((r: any) => ({ ...r, createdAt: r.createdAt?.toDate?.()?.toISOString() || null })));
  } catch (e) { res.status(500).json({ error: 'Failed to fetch selections' }); }
});

// Selection create — staff only (client picks via the /approve endpoint below).
app.post('/api/projects/:projectId/selections', requireStaff, requireProjectAccess, async (req: any, res: any) => {
  try {
    const { projectId } = req.params;
    const ref = await db.collection('projects').doc(projectId).collection('selections').add({
      ...req.body,
      options: req.body.options || [],
      selectedOptionId: null,
      approvedBy: null,
      approvedAt: null,
      changeOrderId: null,
      status: 'pending_selection',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    const doc = await ref.get();
    res.status(201).json({ id: doc.id, ...doc.data() });
  } catch (e) { res.status(500).json({ error: 'Failed to create selection' }); }
});

// Selection edit (option add/edit/allowance change) — staff only.
app.patch('/api/projects/:projectId/selections/:selectionId', requireStaff, requireProjectAccess, async (req: any, res: any) => {
  try {
    const { projectId, selectionId } = req.params;
    const ref = db.collection('projects').doc(projectId).collection('selections').doc(selectionId);
    await ref.update({ ...req.body, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    const doc = await ref.get();
    res.json({ id: doc.id, ...doc.data() });
  } catch (e) { res.status(500).json({ error: 'Failed to update selection' }); }
});

// Client approves a selection option — auto-creates change order if over allowance
// Any project member (client picks their own; staff can approve on the client's behalf for the offline flow).
app.post('/api/projects/:projectId/selections/:selectionId/approve', requireProjectAccess, async (req: any, res: any) => {
  try {
    const { projectId, selectionId } = req.params;
    const { optionId, approvedBy } = req.body;
    const selRef = db.collection('projects').doc(projectId).collection('selections').doc(selectionId);
    const selDoc = await selRef.get();
    if (!selDoc.exists) return res.status(404).json({ error: 'Selection not found' });
    const sel = selDoc.data() as any;
    const option = sel.options?.find((o: any) => o.id === optionId);
    if (!option) return res.status(404).json({ error: 'Option not found' });

    let changeOrderId: string | null = null;
    const overage = (option.totalCost || 0) - (sel.allowanceAmount || 0);

    if (overage > 0) {
      // SOURCE OF TRUTH: top-level `changeOrders/{coId}` keyed by projectId field.
      // Pre-migration this wrote to projects/{projectId}/changeOrders/ — the
      // subcollection nobody reads, so selection-overage COs created here were
      // silently invisible to the client portal. Mirrors T0-4 decision-route fix.
      const coRef = await db.collection('changeOrders').add({
        projectId,
        title: `${sel.category} Selection Overage`,
        description: `Approved selection "${option.name}" exceeds the $${sel.allowanceAmount?.toLocaleString()} allowance by $${overage.toLocaleString()}.`,
        amount: overage,
        status: 'pending',
        sourceSelectionId: selectionId,
        initiatedBy: approvedBy,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      changeOrderId = coRef.id;
    }

    await selRef.update({
      selectedOptionId: optionId,
      approvedBy,
      approvedAt: admin.firestore.FieldValue.serverTimestamp(),
      status: changeOrderId ? 'pending_change_order' : 'approved',
      changeOrderId,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    const updated = await selRef.get();
    res.json({ id: updated.id, ...updated.data(), changeOrderId });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to approve selection' }); }
});

// ── Change Orders ─────────────────────────────────────────────────────────────

// Change orders are read by clients (to decide) and staff (to manage).
// Isolation round (Dec 14 2026): subs and designers on the project are no
// longer admitted (CO amounts are financial; the Firestore changeOrders
// read rule admits only staff + the owning client). PM stays, scoped to
// assigned projects by requireProjectAccess.
app.get('/api/projects/:projectId/change-orders', requireRole('admin', 'gc', 'projectManager', 'client'), requireProjectAccess, async (req: any, res: any) => {
  try {
    const { projectId } = req.params;
    // SOURCE OF TRUTH: top-level `changeOrders/` filtered by projectId field
    // (audit Workflow 7 / Section 6.3). Pre-migration this read from the
    // subcollection — missing all top-level COs that client.tsx writes.
    const snap = await db.collection('changeOrders')
      .where('projectId', '==', projectId)
      .orderBy('createdAt', 'desc')
      .get();
    res.json(snap.docs.map(d => ({ id: d.id, ...d.data(), createdAt: d.data().createdAt?.toDate?.()?.toISOString() || null })));
  } catch (e) { res.status(500).json({ error: 'Failed to fetch change orders' }); }
});

// Change order create — GC/admin (requireFinance; isolation round: PM
// removed, matching the Firestore changeOrders create rule isGCOnly()).
app.post('/api/projects/:projectId/change-orders', requireFinance, requireProjectAccess, async (req: any, res: any) => {
  try {
    const { projectId } = req.params;
    // SOURCE OF TRUTH: top-level `changeOrders/` keyed by projectId field.
    // Pre-migration this wrote to projects/{projectId}/changeOrders/ —
    // the subcollection nobody reads. Mirrors T0-4 decision-route fix.
    // projectId stamped AFTER ...req.body so callers can't spoof it.
    const ref = await db.collection('changeOrders').add({
      ...req.body,
      projectId,
      status: 'pending',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    const doc = await ref.get();
    res.status(201).json({ id: doc.id, ...doc.data() });
  } catch (e) { res.status(500).json({ error: 'Failed to create change order' }); }
});

// Change-order approve/decline: the client legitimately owns this decision
// on their own project; GC/admin can mirror it. IDOR fix ensures they can't
// do this on someone else's project.
// Isolation round (Dec 14 2026): was "anyone on the project team" — an
// assigned sub or designer could approve a CO and bump the project's
// contractAmount. Now admin/gc/client only (Firestore: CO update is
// isGCOnly(); the client decision runs through this route).
app.patch('/api/projects/:projectId/change-orders/:coId/decision', requireRole('admin', 'gc', 'client'), requireProjectAccess, async (req: any, res: any) => {
  try {
    const { projectId, coId } = req.params;
    const { decision, decidedBy } = req.body; // decision: 'approved' | 'declined'
    if (!['approved', 'declined'].includes(decision)) return res.status(400).json({ error: 'Invalid decision' });

    // SOURCE OF TRUTH: top-level `changeOrders/{coId}` (audit Workflow 7 / Section 6.3).
    // The old code wrote to the subcollection `projects/{projectId}/changeOrders/{coId}`,
    // which nobody reads — so approvals silently no-op'd from the user's perspective.
    const coRef = db.collection('changeOrders').doc(coId);
    const projectRef = db.collection('projects').doc(projectId);

    // Run inside a transaction so two simultaneous approvals can't both add
    // the CO amount to contractAmount (causing double-counting). Firestore
    // requires ALL reads to happen before ANY writes inside a transaction,
    // so we read the CO + (conditionally) the project first, then issue
    // every tx.update at the end.
    const result = await db.runTransaction(async (tx) => {
      const coSnap = await tx.get(coRef);
      if (!coSnap.exists) throw new Error('CO_NOT_FOUND');
      const co = coSnap.data() as any;
      // Verify the CO actually belongs to the project in the URL — otherwise a
      // caller authorised on project A could mutate a CO on project B by id.
      // Isolation round: a CO with NO projectId used to skip this check (the
      // `co.projectId &&` guard), so it could be decided from any project the
      // caller can access. Missing projectId now fails closed too.
      if (co.projectId !== projectId) throw new Error('CO_PROJECT_MISMATCH');

      const shouldBumpContract = decision === 'approved' && co.status !== 'approved';
      // Read project doc up front (before any writes) so we satisfy the
      // Firestore read-before-write constraint.
      let projSnap: any = null;
      if (shouldBumpContract) {
        projSnap = await tx.get(projectRef);
      }

      // ── writes from here down ────────────────────────────────────────────
      tx.update(coRef, {
        status: decision,
        decidedBy,
        decidedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      // On approve, atomically bump the project's contractAmount so the
      // budget cards (ProjectFinancialsCard, ClientFinancials) reflect the
      // new contract value immediately. Idempotency note: if this route is
      // somehow called twice on an already-approved CO, the second call
      // sees status === 'approved' and skips the bump.
      if (shouldBumpContract && projSnap && projSnap.exists) {
        const proj = projSnap.data() as any;
        const base = Number(proj.contractAmount ?? proj.budget ?? 0) || 0;
        const delta = Number(co.totalAmount ?? co.amount ?? 0) || 0;
        tx.update(projectRef, {
          contractAmount: base + delta,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
      return { sourceSelectionId: co.sourceSelectionId || null };
    });

    // Selection bookkeeping happens outside the transaction (different doc tree).
    if (decision === 'approved' && result.sourceSelectionId) {
      await db.collection('projects').doc(projectId).collection('selections').doc(result.sourceSelectionId).update({
        status: 'approved',
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }
    res.json({ success: true, decision });
  } catch (e: any) {
    if (e?.message === 'CO_NOT_FOUND') return res.status(404).json({ error: 'Change order not found' });
    if (e?.message === 'CO_PROJECT_MISMATCH') return res.status(400).json({ error: 'Change order does not belong to this project' });
    console.error('CO decision failed', e);
    res.status(500).json({ error: 'Failed to process decision' });
  }
});

// ── AI Rendering ──────────────────────────────────────────────────────────────

app.post('/api/ai/render', async (req: any, res: any) => {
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

// List the signed-in user's matched contacts (linkedUserId or email match).
app.post('/api/contacts/list-mine', authMiddleware, async (req: any, res: any) => {
  try {
    const uid: string = req.user.uid;
    const email: string = ((req.user.email || '') as string).toLowerCase().trim();
    const out = new Map<string, any>();
    const byLink = await db.collection('contacts').where('linkedUserId', '==', uid).limit(50).get();
    byLink.docs.forEach((d: any) => out.set(d.id, { id: d.id, ...d.data() }));
    if (email) {
      const byEmail = await db.collection('contacts').where('email', '==', email).limit(50).get();
      byEmail.docs.forEach((d: any) => out.set(d.id, { id: d.id, ...d.data() }));
      try {
        const byExtra = await db.collection('contacts').where('additionalEmails', 'array-contains', email).limit(50).get();
        byExtra.docs.forEach((d: any) => out.set(d.id, { id: d.id, ...d.data() }));
      } catch { /* index may not exist — ignore */ }
    }
    res.json({ contacts: Array.from(out.values()) });
  } catch (e: any) {
    console.error('[contacts/list-mine]', e);
    res.status(500).json({ error: e.message || String(e) });
  }
});

// List every sub-type contact with no linkedUserId yet (claim candidates).
app.post('/api/contacts/list-unclaimed-subs', authMiddleware, async (_req: any, res: any) => {
  try {
    // Match any sub-like contact case-insensitively across both role and type
    // (the old exact where('role','==','subcontractor') queries missed
    // 'Subcontractor', 'vendor', and type-only records). Single-tenant, so a
    // full scan + in-memory filter is cheap and far more reliable.
    const SUB_ROLES = new Set(['sub', 'subcontractor', 'vendor']);
    const snap = await db.collection('contacts').limit(2000).get();
    const out: any[] = [];
    snap.docs.forEach((d: any) => {
      const data = d.data();
      if (data.linkedUserId) return; // already claimed/linked
      const role = String(data.role || '').toLowerCase().trim();
      const type = String(data.type || '').toLowerCase().trim();
      if (SUB_ROLES.has(role) || SUB_ROLES.has(type)) out.push({ id: d.id, ...data });
    });
    res.json({ contacts: out });
  } catch (e: any) {
    console.error('[contacts/list-unclaimed-subs]', e);
    res.status(500).json({ error: e.message || String(e) });
  }
});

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
        linkedAt: admin.firestore.FieldValue.serverTimestamp(),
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
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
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
    const { projectId, projectName, clientName, designerId, designerName, designerEmail } = req.body;
    if (!projectId) return res.status(400).json({ error: 'projectId required' });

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
      requestedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    res.status(201).json({ id: docRef.id });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

app.get('/api/designer/access-requests', authMiddleware, async (req: any, res: any) => {
  try {
    // Admin/gc can see all; designer sees only their own
    const role = req.user.role;
    let q;
    if (role === 'admin' || role === 'gc') {
      q = db.collection('accessRequests').orderBy('requestedAt', 'desc');
    } else {
      q = db.collection('accessRequests')
        .where('designerId', '==', req.user.uid)
        .orderBy('requestedAt', 'desc');
    }
    const snap = await q.get();
    res.json(snap.docs.map(d => ({ id: d.id, ...d.data() })));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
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
    if (!isGc && !(await callerCanAccessProjectP0(db, req.user.uid, role, projSnap.data() || {}))) {
      return res.status(403).json({ error: 'Not assigned to this project' });
    }

    await db.collection('accessRequests').doc(req.params.reqId).update({
      status,
      resolvedBy: req.user.uid,
      resolvedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // If approved, assign designer to the project
    if (status === 'approved') {
      await db.collection('projects').doc(targetProjectId).update({
        assignedDesignerId: data.designerId,
        assignedDesignerName: data.designerName,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }

    res.json({ success: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ── Selections Catalog ────────────────────────────────────────────────────────

app.get('/api/catalog', authMiddleware, async (req: any, res: any) => {
  try {
    const snap = await db.collection('selectionsCatalog')
      .orderBy('usedCount', 'desc')
      .get();
    res.json(snap.docs.map(d => ({ id: d.id, ...d.data() })));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

app.post('/api/catalog', authMiddleware, async (req: any, res: any) => {
  try {
    const { item } = req.body;
    if (!item) return res.status(400).json({ error: 'item required' });
    const docRef = await db.collection('selectionsCatalog').add({
      ...item,
      savedBy: req.user.uid,
      savedAt: admin.firestore.FieldValue.serverTimestamp(),
      usedCount: item.usedCount ?? 1,
      projectNames: item.projectNames ?? [],
      tags: item.tags ?? [],
    });
    res.status(201).json({ id: docRef.id });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/catalog/:itemId', authMiddleware, async (req: any, res: any) => {
  try {
    await db.collection('selectionsCatalog').doc(req.params.itemId).delete();
    res.json({ success: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ── Instagram Graph API ───────────────────────────────────────────────────────
// Posts to @skyelinehomes via Meta Graph API v25.0. Uses non-expiring Page Access
// Token + IG Business Account ID from Secret Manager. Storage objects are exposed
// to IG via short-lived signed URLs (1h) so Graph API can fetch them.

const FB_GRAPH = 'https://graph.facebook.com/v25.0';

async function igCreds() {
  // .trim() — Secret Manager values set via stdin can have trailing newlines that
  // corrupt URLs (Graph API returns "string did not match the expected pattern").
  const igUserId = (process.env.META_IG_BUSINESS_ID || '').trim();
  const accessToken = (process.env.META_PAGE_ACCESS_TOKEN || '').trim();
  if (!igUserId || !accessToken) throw new Error('Meta credentials not configured');
  return { igUserId, accessToken };
}

async function signedUrlFor(storagePath: string): Promise<string> {
  const file = admin.storage().bucket().file(storagePath);
  const [exists] = await file.exists();
  if (!exists) throw new Error(`File not found at ${storagePath}`);
  const [url] = await file.getSignedUrl({
    action: 'read',
    expires: Date.now() + 60 * 60 * 1000, // 1h — IG fetches within seconds
    version: 'v4',
  });
  return url;
}

// Poll a Reel/video container until status_code === FINISHED (or fail/timeout)
async function waitForContainer(containerId: string, accessToken: string, timeoutMs = 5 * 60 * 1000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await fetch(`${FB_GRAPH}/${containerId}?fields=status_code,status&access_token=${accessToken}`);
    const j: any = await r.json();
    if (j.status_code === 'FINISHED') return;
    if (j.status_code === 'ERROR' || j.status_code === 'EXPIRED') {
      throw new Error(`Container ${containerId} failed: ${j.status || j.status_code}`);
    }
    await new Promise(rs => setTimeout(rs, 3000));
  }
  throw new Error(`Container ${containerId} timed out`);
}

// GET account info — confirms Meta wiring works, surfaces follower count
app.get('/api/instagram/account', authMiddleware, async (_req: any, res: any) => {
  try {
    const { igUserId, accessToken } = await igCreds();
    const r = await fetch(`${FB_GRAPH}/${igUserId}?fields=username,name,followers_count,media_count,profile_picture_url,biography&access_token=${accessToken}`);
    const data: any = await r.json();
    if (!r.ok) return res.status(500).json({ error: data.error?.message || 'Graph API error' });
    res.json(data);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Publish a single-image post
app.post('/api/instagram/publish-photo', authMiddleware, async (req: any, res: any) => {
  try {
    const { storagePath, caption } = req.body || {};
    if (!storagePath) return res.status(400).json({ error: 'storagePath required' });
    const { igUserId, accessToken } = await igCreds();
    const imageUrl = await signedUrlFor(storagePath);

    const createParams = new URLSearchParams({ image_url: imageUrl, access_token: accessToken });
    if (caption) createParams.set('caption', caption);
    const createRes = await fetch(`${FB_GRAPH}/${igUserId}/media`, { method: 'POST', body: createParams });
    const createJson: any = await createRes.json();
    if (!createRes.ok) return res.status(500).json({ error: createJson.error?.message || 'IG create failed', details: createJson });

    const publishRes = await fetch(`${FB_GRAPH}/${igUserId}/media_publish`, {
      method: 'POST',
      body: new URLSearchParams({ creation_id: createJson.id, access_token: accessToken }),
    });
    const publishJson: any = await publishRes.json();
    if (!publishRes.ok) return res.status(500).json({ error: publishJson.error?.message || 'IG publish failed', details: publishJson });

    res.json({ mediaId: publishJson.id, permalink: `https://www.instagram.com/p/${publishJson.id}` });
  } catch (e: any) {
    console.error('[ig publish-photo] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Publish a Reel (video). Polls container until FINISHED before publishing.
app.post('/api/instagram/publish-reel', authMiddleware, async (req: any, res: any) => {
  try {
    const { storagePath, caption, shareToFeed } = req.body || {};
    if (!storagePath) return res.status(400).json({ error: 'storagePath required' });
    const { igUserId, accessToken } = await igCreds();
    const videoUrl = await signedUrlFor(storagePath);

    const createParams = new URLSearchParams({
      media_type: 'REELS',
      video_url: videoUrl,
      access_token: accessToken,
      share_to_feed: shareToFeed === false ? 'false' : 'true',
    });
    if (caption) createParams.set('caption', caption);

    const createRes = await fetch(`${FB_GRAPH}/${igUserId}/media`, { method: 'POST', body: createParams });
    const createJson: any = await createRes.json();
    if (!createRes.ok) return res.status(500).json({ error: createJson.error?.message || 'IG reel create failed', details: createJson });

    await waitForContainer(createJson.id, accessToken);

    const publishRes = await fetch(`${FB_GRAPH}/${igUserId}/media_publish`, {
      method: 'POST',
      body: new URLSearchParams({ creation_id: createJson.id, access_token: accessToken }),
    });
    const publishJson: any = await publishRes.json();
    if (!publishRes.ok) return res.status(500).json({ error: publishJson.error?.message || 'IG reel publish failed', details: publishJson });

    res.json({ mediaId: publishJson.id });
  } catch (e: any) {
    console.error('[ig publish-reel] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Publish a carousel (2-10 images)
app.post('/api/instagram/publish-carousel', authMiddleware, async (req: any, res: any) => {
  try {
    const { storagePaths, caption } = req.body || {};
    if (!Array.isArray(storagePaths) || storagePaths.length < 2 || storagePaths.length > 10) {
      return res.status(400).json({ error: 'storagePaths must be array of 2-10 images' });
    }
    const { igUserId, accessToken } = await igCreds();

    // Step 1: create child containers
    const childIds: string[] = [];
    for (const path of storagePaths) {
      const imageUrl = await signedUrlFor(path);
      const r = await fetch(`${FB_GRAPH}/${igUserId}/media`, {
        method: 'POST',
        body: new URLSearchParams({ image_url: imageUrl, is_carousel_item: 'true', access_token: accessToken }),
      });
      const j: any = await r.json();
      if (!r.ok) return res.status(500).json({ error: j.error?.message || 'Carousel child failed', details: j });
      childIds.push(j.id);
    }

    // Step 2: create carousel container
    const carouselParams = new URLSearchParams({
      media_type: 'CAROUSEL',
      children: childIds.join(','),
      access_token: accessToken,
    });
    if (caption) carouselParams.set('caption', caption);
    const carouselRes = await fetch(`${FB_GRAPH}/${igUserId}/media`, { method: 'POST', body: carouselParams });
    const carouselJson: any = await carouselRes.json();
    if (!carouselRes.ok) return res.status(500).json({ error: carouselJson.error?.message || 'Carousel create failed', details: carouselJson });

    // Step 3: publish
    const publishRes = await fetch(`${FB_GRAPH}/${igUserId}/media_publish`, {
      method: 'POST',
      body: new URLSearchParams({ creation_id: carouselJson.id, access_token: accessToken }),
    });
    const publishJson: any = await publishRes.json();
    if (!publishRes.ok) return res.status(500).json({ error: publishJson.error?.message || 'Carousel publish failed', details: publishJson });

    res.json({ mediaId: publishJson.id });
  } catch (e: any) {
    console.error('[ig publish-carousel] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// List recent IG media (for Reels analyzer + history view)
app.get('/api/instagram/recent-media', authMiddleware, async (req: any, res: any) => {
  try {
    const { igUserId, accessToken } = await igCreds();
    const limit = req.query.limit || 25;
    const fields = 'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count';
    const r = await fetch(`${FB_GRAPH}/${igUserId}/media?fields=${fields}&limit=${limit}&access_token=${accessToken}`);
    const data: any = await r.json();
    if (!r.ok) return res.status(500).json({ error: data.error?.message || 'Graph API error' });
    res.json(data);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Per-post insights (impressions, reach, etc.)
app.get('/api/instagram/insights/:mediaId', authMiddleware, async (req: any, res: any) => {
  try {
    const { accessToken } = await igCreds();
    // Different metrics for Reels vs feed posts; request superset, IG drops what doesn't apply
    const metrics = 'reach,likes,comments,shares,saved,plays,total_interactions';
    const r = await fetch(`${FB_GRAPH}/${req.params.mediaId}/insights?metric=${metrics}&access_token=${accessToken}`);
    const data: any = await r.json();
    if (!r.ok) return res.status(500).json({ error: data.error?.message || 'Graph API error' });
    res.json(data);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ─── QuickBooks Online OAuth routes (folded into api function) ──────────────
// Org IAM blocks new public Cloud Functions, so the OAuth flow piggybacks on
// the already-public `api` function. Hosting rewrites `/qbo/oauth/**` here,
// so Intuit's redirect URI is the clean `https://skyelineos.web.app/qbo/oauth/callback`.
const QBO_REDIRECT_URI = 'https://skyelineos.web.app/qbo/oauth/callback';
const QBO_APP_BASE     = 'https://skyelineos.web.app';

app.get('/qbo/oauth/start', async (req: any, res: any) => {
  try {
    const state = Math.random().toString(36).slice(2) + Date.now().toString(36);
    await db.collection('qboOAuthStates').doc(state).set({
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    // .trim() — Secret Manager values often have a trailing \n that breaks
    // both the authorize URL and the token exchange Basic auth header.
    const params = new URLSearchParams({
      client_id: (process.env.QBO_CLIENT_ID || '').trim(),
      response_type: 'code',
      scope: 'com.intuit.quickbooks.accounting',
      redirect_uri: QBO_REDIRECT_URI,
      state,
    });
    res.redirect(`https://appcenter.intuit.com/connect/oauth2?${params.toString()}`);
  } catch (e: any) {
    console.error('[qbo/oauth/start] failed:', e);
    res.status(500).send(`Start failed: ${e?.message || 'unknown'}`);
  }
});

app.get('/qbo/oauth/callback', async (req: any, res: any) => {
  const { code, state, realmId, error: oauthError, error_description } = req.query;
  if (oauthError) {
    return res.status(400).send(`<h2>Connection cancelled</h2><p>${oauthError}: ${error_description || ''}</p><p><a href="${QBO_APP_BASE}/financials">Back to Skyeline OS</a></p>`);
  }
  if (!code || !state || !realmId) {
    return res.status(400).send('Missing code / state / realmId');
  }
  try {
    const stateDoc = await db.collection('qboOAuthStates').doc(String(state)).get();
    if (!stateDoc.exists) {
      return res.status(400).send('Invalid state token. Restart the connection from Skyeline OS.');
    }
    await stateDoc.ref.delete();

    const rawCid = process.env.QBO_CLIENT_ID || '';
    const rawSec = process.env.QBO_CLIENT_SECRET || '';
    const qboClientId = rawCid.trim();
    const qboClientSecret = rawSec.trim();
    // Diagnostic: log lengths + edge chars so we can verify the function is
    // reading the right bytes (without leaking the full secret).
    console.log('[qbo/oauth/callback] cid raw len:', rawCid.length, 'trim len:', qboClientId.length, 'first5:', qboClientId.slice(0, 5), 'last5:', qboClientId.slice(-5));
    console.log('[qbo/oauth/callback] sec raw len:', rawSec.length, 'trim len:', qboClientSecret.length, 'first3:', qboClientSecret.slice(0, 3), 'last3:', qboClientSecret.slice(-3));
    const basic = Buffer.from(`${qboClientId}:${qboClientSecret}`).toString('base64');
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: String(code),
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
      return res.status(500).send(`Token exchange failed: ${tokenRes.status} ${text}`);
    }
    const tokens: any = await tokenRes.json();

    await db.collection('qboConnections').doc('global').set({
      realmId: String(realmId),
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      accessTokenExpiresAt: Date.now() + (tokens.expires_in * 1000),
      refreshTokenExpiresAt: Date.now() + (tokens.x_refresh_token_expires_in * 1000),
      tokenType: tokens.token_type,
      env: process.env.QBO_ENV || 'sandbox',
      scope: 'com.intuit.quickbooks.accounting',
      connectedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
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
        <p>Skyeline OS is linked to your QuickBooks <strong>${process.env.QBO_ENV || 'sandbox'}</strong> company (realm <code>${realmId}</code>).</p>
        <a href="${QBO_APP_BASE}/financials">Back to Skyeline OS</a>
      </body></html>
    `);
  } catch (e: any) {
    console.error('[qbo/oauth/callback] failed:', e);
    res.status(500).send(`Callback failed: ${e?.message || 'unknown'}`);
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

// ── Financial API routes (P1 stubs — return Firestore data or empty arrays) ─
// These routes are called by CompanyFinancialDashboard, CashFlowForecastTab,
// SubcontractorPaymentsTab, PerProjectAccountingTab, EnhancedFinancialDashboard, etc.
// Full implementations can be layered in later; stubs stop the 404 cascade.

app.get('/api/financial/enhanced-summary', requireFinance, async (req: any, res: any) => {
  try {
    const [projectsSnap, estimatesSnap, expensesSnap, purchaseOrdersSnap] = await Promise.all([
      db.collection('projects').get(),
      db.collection('estimates').get(),
      // expenses live as subcollections: projects/{projectId}/expenses/{id}
      db.collectionGroup('expenses').get(),
      db.collection('purchaseOrders').get(),
    ]);

    const projects = projectsSnap.docs.map(d => d.data());
    const estimates = estimatesSnap.docs.map(d => d.data());

    // Revenue = sum of project contract values (actualCost takes precedence over estimate)
    const totalRevenue = projects.reduce((s: number, p: any) => s + (p.contractValue || p.actualCost || p.estimatedBudget || 0), 0);

    // Costs = sum of actual recorded expenses + approved purchase orders
    const totalExpenses = expensesSnap.docs.reduce((s: number, d: any) => {
      const data = d.data();
      return s + (typeof data.amount === 'number' ? data.amount : 0);
    }, 0);

    const totalPOs = purchaseOrdersSnap.docs.reduce((s: number, d: any) => {
      const data = d.data();
      // Only count approved/issued POs as committed costs
      if (!['approved', 'issued', 'received', 'paid'].includes(data.status)) return s;
      return s + (typeof data.totalAmount === 'number' ? data.totalAmount :
                  typeof data.amount === 'number' ? data.amount : 0);
    }, 0);

    const totalCosts = totalExpenses + totalPOs;
    // True only if at least one expense or PO record was found
    const hasCostData = expensesSnap.size > 0 || purchaseOrdersSnap.size > 0;

    // Derived metrics — only meaningful when we have cost data
    const grossProfit = hasCostData ? totalRevenue - totalCosts : null;
    const profitMargin = (hasCostData && totalRevenue > 0)
      ? ((totalRevenue - totalCosts) / totalRevenue)
      : null;
    // Cash flow: revenue collected minus costs paid out (best approximation without a proper A/R ledger)
    const cashFlow = hasCostData ? grossProfit : null;

    res.json({
      totalRevenue,
      totalCosts,
      grossProfit,
      profitMargin,       // decimal (e.g. 0.22 = 22%) or null when no cost data
      cashFlow,           // null when no cost data
      hasCostData,        // boolean — frontend uses this to show "No cost data" vs a computed value
      activeProjects: projects.filter((p: any) => p.status === 'active' || p.status === 'in_progress').length,
      completedProjects: projects.filter((p: any) => p.status === 'completed').length,
      totalEstimatesValue: estimates.reduce((s: number, e: any) => s + (e.totalCost || e.totalAmount || 0), 0),
      cashPosition: 0,  // reserved for future bank-balance integration
    });
  } catch (e) { res.json({}); }
});

app.get('/api/financial/budget-variances', requireFinance, async (req: any, res: any) => {
  try {
    const snap = await db.collection('projects').get();
    const variances = snap.docs.map(d => {
      const p = d.data();
      return {
        projectId: d.id,
        projectName: p.name || 'Unknown',
        budgeted: p.estimatedBudget || 0,
        actual: p.actualCost || 0,
        variance: (p.estimatedBudget || 0) - (p.actualCost || 0),
      };
    });
    res.json(variances);
  } catch (e) { res.json([]); }
});

app.get('/api/financial/profitability-trends', requireFinance, async (_req: any, res: any) => {
  // Return empty array — frontend expects an array and calls .map() on this response
  res.json([]);
});

app.get('/api/financial/cash-flow-analysis/:projectId', requireFinance, async (req: any, res: any) => {
  res.json({ inflows: [], outflows: [], netCashFlow: 0, projectId: req.params.projectId });
});

app.get('/api/financial/cash-flow-analysis', requireFinance, async (_req: any, res: any) => {
  // Return empty array — frontend expects an array and calls .map() on this response
  res.json([]);
});

app.post('/api/financial/cash-flow-forecasts', requireFinance, async (_req: any, res: any) => {
  res.status(201).json({ id: 'stub', message: 'Cash flow forecast saved' });
});

app.get('/api/financial/cash-flow-forecasts/:projectId', requireFinance, async (req: any, res: any) => {
  res.json([]);
});

app.get('/api/financial/company-summary', requireFinance, async (_req: any, res: any) => {
  try {
    const snap = await db.collection('projects').get();
    const projects = snap.docs.map(d => d.data());
    res.json({
      totalRevenue: projects.reduce((s: number, p: any) => s + (p.actualCost || p.estimatedBudget || 0), 0),
      activeProjects: projects.filter((p: any) => p.status === 'active' || p.status === 'in_progress').length,
      pendingPayments: 0,
      overdueInvoices: 0,
    });
  } catch (e) { res.json({}); }
});

// ── Invoices (sub-contractor invoice stub) ───────────────────────────────────
// The sub-invoice flow uses /financials in Firestore; these stubs satisfy the
// frontend queries until a dedicated invoice collection is implemented.

app.get('/api/invoices', requireFinance, async (_req: any, res: any) => {
  try {
    const snap = await db.collection('financials')
      .where('type', '==', 'invoice')
      .orderBy('createdAt', 'desc')
      .get();
    const invoices = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    res.json(invoices);
  } catch (e) { res.json([]); }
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
      .orderBy('createdAt', 'desc')
      .get();
    res.json(snap.docs.map(d => ({ id: d.id, ...d.data() })));
  } catch (e) { res.json([]); }
});

app.post('/api/invoices/:id/payments', requireFinance, async (req: any, res: any) => {
  try {
    const invoiceRef = db.collection('financials').doc(req.params.id);
    const invoiceSnap = await invoiceRef.get();
    if (!invoiceSnap.exists) return res.status(404).json({ error: 'Invoice not found' });
    const payment = { ...req.body, recordedAt: admin.firestore.FieldValue.serverTimestamp() };
    await invoiceRef.update({
      payments: admin.firestore.FieldValue.arrayUnion(payment),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    res.status(201).json({ success: true, payment });
  } catch (e) { res.status(500).json({ error: 'Failed to record payment' }); }
});

app.post('/api/invoices/:id/link-po/:poId', requireFinance, async (req: any, res: any) => {
  try {
    await db.collection('financials').doc(req.params.id).update({
      linkedPoId: req.params.poId,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Failed to link PO' }); }
});

// ── Purchase Orders ──────────────────────────────────────────────────────────

app.get('/api/purchase-orders', requireStaff, async (_req: any, res: any) => {
  try {
    const snap = await db.collection('purchaseOrders').orderBy('createdAt', 'desc').get();
    res.json(snap.docs.map(d => ({ id: d.id, ...d.data() })));
  } catch (e) { res.json([]); }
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
  } catch (e) { res.json([]); }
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
  } catch (e) { res.json([]); }
});

app.get('/api/purchase-orders/subcontractor/:subId', requireStaff, async (req: any, res: any) => {
  try {
    const snap = await db.collection('purchaseOrders')
      .where('subId', '==', req.params.subId)
      .orderBy('createdAt', 'desc')
      .get();
    res.json(snap.docs.map(d => ({ id: d.id, ...d.data() })));
  } catch (e) { res.json([]); }
});

app.post('/api/purchase-orders/:poId/send', requireStaff, async (req: any, res: any) => {
  try {
    await db.collection('purchaseOrders').doc(req.params.poId).update({
      status: 'sent',
      sentAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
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
      signedAt: admin.firestore.FieldValue.serverTimestamp(),
      signedBy: uid,
      signedOnBehalf: onBehalf,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Failed to sign PO' }); }
});

// ── Client Payments ──────────────────────────────────────────────────────────

app.get('/api/client-payments', requireFinance, async (_req: any, res: any) => {
  try {
    const snap = await db.collection('financials')
      .where('type', '==', 'client-payment')
      .orderBy('createdAt', 'desc')
      .get();
    res.json(snap.docs.map(d => ({ id: d.id, ...d.data() })));
  } catch (e) { res.json([]); }
});

app.post('/api/client-payments', requireFinance, async (req: any, res: any) => {
  try {
    const ref = await db.collection('financials').add({
      ...req.body,
      type: 'client-payment',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    const doc = await ref.get();
    res.status(201).json({ id: doc.id, ...doc.data() });
  } catch (e) { res.status(500).json({ error: 'Failed to create payment' }); }
});

app.put('/api/client-payments/:id', requireFinance, async (req: any, res: any) => {
  try {
    await db.collection('financials').doc(req.params.id).update({
      ...req.body,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Failed to update payment' }); }
});

app.delete('/api/client-payments/:id', requireFinance, async (req: any, res: any) => {
  try {
    await db.collection('financials').doc(req.params.id).delete();
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Failed to delete payment' }); }
});

// ── Estimates: approved (top-level, not project-scoped) ──────────────────────

app.get('/api/estimates/approved', requireStaff, async (_req: any, res: any) => {
  try {
    const snap = await db.collection('estimates')
      .where('status', '==', 'approved')
      .orderBy('updatedAt', 'desc')
      .get();
    res.json(snap.docs.map(d => ({ id: d.id, ...d.data() })));
  } catch (e) { res.json([]); }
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
      // Feedback system — immediate Telegram pings to Tyler on new submissions.
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_CHAT_ID',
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

// ── AP Invoice Scanner: scheduled every 30 minutes ────────────────────────────
// Scans Gmail for invoice emails, classifies with Claude Haiku, stores in
// ap_invoices Firestore collection, and sends Telegram review prompts.
// scheduledApScan removed — OpenClaw cron handles the 30-min trigger instead (no IAM issues)


// (qboOAuth standalone removed — routes folded into the api Express app
//  to avoid the org-IAM block on new public Cloud Functions.)

// (analyzeBill standalone function removed — moved into api Express app at /api/analyze-bill
//  to avoid org policy blocking allUsers IAM on a separate Cloud Run service)