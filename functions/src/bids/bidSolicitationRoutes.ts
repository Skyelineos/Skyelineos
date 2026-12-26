// bidSolicitationRoutes.ts
// -----------------------------------------------------------------------------
// Express routes for the Automated Bid Solicitation System. Wires the engine
// in bidSolicitation.ts to /api/bids/... endpoints. All routes sit behind the
// /api auth gate registered in index.ts (Firebase ID token required).
//
// Authorization (SKY-003 round 14 follow-up sweep): these routes
// previously had NO role gate of their own — the global /api gate
// only authenticates — so ANY signed-in user, including a client or
// subcontractor, could queue solicitations, email contractors, and
// delete queue rows on any project, and a projectManager could act
// on projects they are not assigned to. Same defect class as the
// send hole closed in round 14 Fix 5. Every project-scoped endpoint
// now enforces staffProjectAccess (admin/gc anywhere;
// projectManager only when assigned; everyone else refused). The
// Gardanier preload utility carries no project context, so it is
// admin/gc only. GET /api/bids/trades is a static catalog with no
// project data and stays auth-only.
//
// Endpoints:
//   POST   /api/bids/solicit                    Queue solicitations for a project
//   GET    /api/bids/solicitations/:projectId   List solicitations for a project
//   POST   /api/bids/solicitations/:id/send     Send/resend one email
//   POST   /api/bids/solicitations/:id/remind   Send a reminder
//   DELETE /api/bids/solicitations/:id          Remove from the queue
//   POST   /api/bids/solicit/gardanier          Preload Gardanier project (utility)
//   GET    /api/bids/trades                     Canonical trade list (for UI)

import type { Express, Request, Response } from 'express';
import { requestedOrgIdFromReq } from '../lib/tenantAuth';
import * as admin from 'firebase-admin';
import {
  queueSolicitationsForProject,
  listSolicitationsForProject,
  sendSolicitationEmail,
  sendAllQueuedForProject,
  deleteSolicitation,
  preloadGardanierSolicitations,
  TRADES,
  type SolicitationSeed,
} from './bidSolicitation';
import { staffProjectAccess } from './pmAssignment';

function bearerUid(req: Request): string | undefined {
  // The /api auth middleware in index.ts populates req.user.uid. Fall back to
  // undefined if we're behind a test harness that skipped the gate.
  return (req as any)?.user?.uid;
}

/**
 * Staff-on-project gate for the solicitation endpoints. Writes the
 * 401/403 response and returns false when the caller may not act on
 * this project; returns true when the handler may proceed.
 */
async function requireProjectStaff(
  db: admin.firestore.Firestore,
  req: Request,
  res: Response,
  projectId: string,
): Promise<boolean> {
  const uid = bearerUid(req);
  if (!uid) {
    res.status(401).json({ error: 'Sign in required' });
    return false;
  }
  const access = await staffProjectAccess(db, uid, projectId, { requestedOrgId: requestedOrgIdFromReq(req) });
  if (!access.allowed) {
    res.status(403).json({ error: 'Only staff assigned to this project can manage bid solicitations' });
    return false;
  }
  return true;
}

/**
 * Gate for the by-id endpoints (send / remind / delete): the
 * solicitation doc carries the projectId the assignment check
 * needs. Non-staff callers are refused before the doc is loaded, so
 * they cannot probe solicitation existence; a projectManager is
 * then checked against the doc's project. A missing doc is a 404
 * (preserving the previous not-found semantics for staff callers).
 */
async function requireSolicitationStaff(
  db: admin.firestore.Firestore,
  req: Request,
  res: Response,
  solicitationId: string,
): Promise<boolean> {
  const uid = bearerUid(req);
  if (!uid) {
    res.status(401).json({ error: 'Sign in required' });
    return false;
  }
  // Empty projectId: only admin/gc pass outright; the returned role
  // tells us whether a PM assignment check is worth running.
  const preCheck = await staffProjectAccess(db, uid, '');
  if (preCheck.allowed) return true;
  if (preCheck.role !== 'projectManager') {
    res.status(403).json({ error: 'Only staff assigned to this project can manage bid solicitations' });
    return false;
  }
  const snap = await db.collection('bid_solicitations').doc(solicitationId).get();
  if (!snap.exists) {
    res.status(404).json({ error: 'Solicitation not found' });
    return false;
  }
  return requireProjectStaff(db, req, res, String((snap.data() as any).projectId || ''));
}

export function registerBidSolicitationRoutes(
  app: Express,
  db: admin.firestore.Firestore,
) {
  // ── Kick off a solicitation batch for a project ────────────────────────────
  //
  // Body:
  //   {
  //     projectId: string,
  //     trades: string[],                                // trade slugs
  //     contractorsByTrade?: Record<slug, Seed[]>,       // optional overrides
  //     sendImmediately?: boolean                        // fire the queued emails right away
  //   }
  app.post('/api/bids/solicit', async (req: Request, res: Response) => {
    try {
      const {
        projectId,
        trades,
        contractorsByTrade,
        sendImmediately,
      }: {
        projectId?: string;
        trades?: string[];
        contractorsByTrade?: Record<string, SolicitationSeed[]>;
        sendImmediately?: boolean;
      } = req.body || {};

      if (!projectId || typeof projectId !== 'string') {
        return res.status(400).json({ error: 'projectId (string) is required' });
      }
      if (!Array.isArray(trades) || trades.length === 0) {
        return res.status(400).json({ error: 'trades (non-empty string[]) is required' });
      }
      if (!(await requireProjectStaff(db, req, res, projectId))) return res;

      const queued = await queueSolicitationsForProject(db, {
        projectId,
        trades,
        contractorsByTrade,
        createdBy: bearerUid(req),
      });

      let sendResults: any[] | undefined;
      if (sendImmediately) {
        sendResults = await sendAllQueuedForProject(db, projectId);
      }

      return res.json({
        ok: true,
        projectId,
        created: queued.created.length,
        skippedDuplicates: queued.skippedDuplicates,
        tradesProcessed: queued.tradesProcessed,
        solicitations: queued.created,
        sendResults,
      });
    } catch (err: any) {
      console.error('[bidSolicitation] POST /api/bids/solicit error:', err);
      return res.status(500).json({ error: err?.message || 'Failed to queue solicitations' });
    }
  });

  // Convenience: send every queued row for a project in one call.
  app.post('/api/bids/solicit/:projectId/send-all', async (req: Request, res: Response) => {
    try {
      const { projectId } = req.params;
      if (!projectId) return res.status(400).json({ error: 'projectId required' });
      if (!(await requireProjectStaff(db, req, res, projectId))) return res;
      const results = await sendAllQueuedForProject(db, projectId);
      return res.json({ ok: true, projectId, results });
    } catch (err: any) {
      console.error('[bidSolicitation] send-all error:', err);
      return res.status(500).json({ error: err?.message || 'Failed to send queued solicitations' });
    }
  });

  // Preload the Gardanier project (703 W 930 N, American Fork, UT 84003).
  // Handy for demos / initial seeding — walks every canonical trade.
  // Admin/gc only: the request carries no project context, so a PM
  // assignment can never be proven (empty projectId fails closed).
  app.post('/api/bids/solicit/gardanier', async (req: Request, res: Response) => {
    try {
      if (!(await requireProjectStaff(db, req, res, ''))) return res;
      const result = await preloadGardanierSolicitations(db);
      return res.json({ ok: true, ...result, created: result.created.length });
    } catch (err: any) {
      console.error('[bidSolicitation] preload gardanier error:', err);
      return res.status(500).json({ error: err?.message || 'Failed to preload Gardanier solicitations' });
    }
  });

  // ── List solicitations for a project ───────────────────────────────────────
  app.get('/api/bids/solicitations/:projectId', async (req: Request, res: Response) => {
    try {
      const { projectId } = req.params;
      if (!projectId) return res.status(400).json({ error: 'projectId required' });
      if (!(await requireProjectStaff(db, req, res, projectId))) return res;
      const rows = await listSolicitationsForProject(db, projectId);
      return res.json({ ok: true, projectId, count: rows.length, solicitations: rows });
    } catch (err: any) {
      console.error('[bidSolicitation] list error:', err);
      return res.status(500).json({ error: err?.message || 'Failed to list solicitations' });
    }
  });

  // ── Send or resend a single email ──────────────────────────────────────────
  app.post('/api/bids/solicitations/:id/send', async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      if (!(await requireSolicitationStaff(db, req, res, id))) return res;
      const { customIntro } = (req.body || {}) as { customIntro?: string };
      const result = await sendSolicitationEmail(db, id, { customIntro });
      const status = result.sent ? 200 : 500;
      return res.status(status).json({ ok: result.sent, ...result });
    } catch (err: any) {
      console.error('[bidSolicitation] send one error:', err);
      return res.status(500).json({ error: err?.message || 'Failed to send solicitation' });
    }
  });

  // ── Send a reminder ────────────────────────────────────────────────────────
  app.post('/api/bids/solicitations/:id/remind', async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      if (!(await requireSolicitationStaff(db, req, res, id))) return res;
      const { customIntro } = (req.body || {}) as { customIntro?: string };
      const result = await sendSolicitationEmail(db, id, { isReminder: true, customIntro });
      const status = result.sent ? 200 : 500;
      return res.status(status).json({ ok: result.sent, ...result });
    } catch (err: any) {
      console.error('[bidSolicitation] remind error:', err);
      return res.status(500).json({ error: err?.message || 'Failed to send reminder' });
    }
  });

  // ── Delete a solicitation ──────────────────────────────────────────────────
  app.delete('/api/bids/solicitations/:id', async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      if (!(await requireSolicitationStaff(db, req, res, id))) return res;
      const result = await deleteSolicitation(db, id);
      if (!result.deleted) return res.status(404).json({ error: 'Solicitation not found' });
      return res.json({ ok: true, ...result });
    } catch (err: any) {
      console.error('[bidSolicitation] delete error:', err);
      return res.status(500).json({ error: err?.message || 'Failed to delete solicitation' });
    }
  });

  // ── Canonical trade catalog (for the UI checklist) ─────────────────────────
  app.get('/api/bids/trades', (_req: Request, res: Response) => {
    return res.json({ ok: true, trades: TRADES });
  });
}
