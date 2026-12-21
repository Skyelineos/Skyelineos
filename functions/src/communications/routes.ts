// Communication Center AI routes (staff-only, manual trigger). Registered onto
// the shared `api` Express app — org IAM blocks new Cloud Run services, so these
// fold in like every other route. ANTHROPIC_API_KEY is already bound to `api`.
//
//   POST /api/communications/threads/:threadId/analyze    → extract suggestions
//   POST /api/communications/threads/:threadId/summarize  → summarize thread
//   POST /api/communications/summarize-project            → { projectId }
//
// Extraction writes suggestions into communications/{threadId}/extractions with
// status 'open' (the review queue). Nothing becomes a real action item/decision
// until a human confirms it in the UI — that's the Phase-3 gating decision.

import type { Express, Response } from 'express';
import type { firestore as adminFirestore } from 'firebase-admin';
import { staffOnly } from './staffAuth';
import { requireProjectAccess } from '../middleware/requireProjectAccess';
import { analyzeThread, summarizeThread, summarizeProject, BudgetExceededError } from './aiBrain';
import { callerStaffOrgOk, requestedOrgIdFromReq, TenantAuthError } from '../lib/tenantAuth';

export function registerCommunicationAiRoutes(app: Express, db: adminFirestore.Firestore): void {
  const threadScope = async (req: any, res: Response, next: any) => {
    try {
    const snap = await db.collection('communications').doc(String(req.params.threadId||'')).get();
    if (!snap.exists) return res.status(404).json({error:'Thread not found'});
    const t:any=snap.data()||{};
    // Builder2: staff thread access is org-bound (thread stamp, else
    // its project's org). PM assignment check below still applies.
    let threadOrgId = t.orgId;
    const pidForOrg = typeof t.projectId==='string'&&t.projectId ? t.projectId : (t.subjectRef?.type==='project'?String(t.subjectRef.id||''):'');
    if (!threadOrgId && pidForOrg) {
      const p = await db.collection('projects').doc(pidForOrg).get();
      threadOrgId = p.data()?.orgId;
    }
    const orgOk = await callerStaffOrgOk(db as any, req.user.uid, threadOrgId, {
      requestedOrgId: requestedOrgIdFromReq(req),
      denyLegacyCallerStampedOther: req.userRole === 'admin' || req.userRole === 'gc',
    });
    if (!orgOk) return res.status(403).json({error:'No access to this thread'});
    if (req.userRole !== 'projectManager') return next();
    const pid = typeof t.projectId==='string'&&t.projectId ? t.projectId : (t.subjectRef?.type==='project'?String(t.subjectRef.id||''):'');
    if (!pid) return res.status(403).json({error:'No access to this thread'});
    const proj=await db.collection('projects').doc(pid).get();
    const assigned=Array.isArray(proj.data()?.assignedUserIds)?proj.data()!.assignedUserIds.map(String):[];
    if (!assigned.includes(req.user.uid)) return res.status(403).json({error:'No access to this thread'});
    return next();
    } catch (e:any) { if (e instanceof TenantAuthError) return res.status(403).json({error:e.message}); return res.status(500).json({error:'Failed to verify thread access'}); }
  };
  app.post('/api/communications/threads/:threadId/analyze', staffOnly, threadScope, async (req: any, res: Response) => {
    try {
      const result = await analyzeThread(db, req.params.threadId, req.user.uid);
      return res.json({ ok: true, ...result });
    } catch (e: any) {
      if (e instanceof BudgetExceededError) {
        return res.status(429).json({ error: 'Daily AI budget reached', spendTodayUsd: e.spendTodayUsd, dailyBudgetUsd: e.dailyBudgetUsd });
      }
      console.error('[communications/analyze] failed:', e?.message);
      return res.status(500).json({ error: e?.message || 'analyze_failed' });
    }
  });

  app.post('/api/communications/threads/:threadId/summarize', staffOnly, threadScope, async (req: any, res: Response) => {
    try {
      const summary = await summarizeThread(db, req.params.threadId);
      return res.json({ ok: true, summary });
    } catch (e: any) {
      if (e instanceof BudgetExceededError) {
        return res.status(429).json({ error: 'Daily AI budget reached', spendTodayUsd: e.spendTodayUsd, dailyBudgetUsd: e.dailyBudgetUsd });
      }
      console.error('[communications/summarize] failed:', e?.message);
      return res.status(500).json({ error: e?.message || 'summarize_failed' });
    }
  });

  app.post('/api/communications/summarize-project', staffOnly, requireProjectAccess, async (req: any, res: Response) => {
    try {
      const projectId = String(req.body?.projectId || '');
      if (!projectId) return res.status(400).json({ error: 'projectId required' });
      const summary = await summarizeProject(db, projectId);
      return res.json({ ok: true, summary });
    } catch (e: any) {
      if (e instanceof BudgetExceededError) {
        return res.status(429).json({ error: 'Daily AI budget reached', spendTodayUsd: e.spendTodayUsd, dailyBudgetUsd: e.dailyBudgetUsd });
      }
      console.error('[communications/summarize-project] failed:', e?.message);
      return res.status(500).json({ error: e?.message || 'summarize_failed' });
    }
  });
}
