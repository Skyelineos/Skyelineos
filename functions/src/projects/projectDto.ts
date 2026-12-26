// P0 round 3 (Blocker 1): field-restricted project reads for project managers.
//
// firestore.rules cannot field-restrict a read, so a PM no longer reads the
// projects/{id} root doc directly (the projects read rule dropped
// pmInList()). A PM gets project data ONLY through the API, and every API
// path that returns a project object to a PM (GET /api/projects, GET
// /api/projects/:id, /api/dashboard recentProjects, /api/search) passes it
// through sanitizeProjectForRole().
//
// ALLOWLIST, never a denylist: a field added to the project doc later is
// hidden from PMs until someone adds it here on purpose.
//
// Deliberately EXCLUDED for PMs (GC/admin only):
//   financial   — estimatedBudget, actualCost, budget, contractAmount,
//                 contractValue, allowances, milestones, budgetMode,
//                 finishTier, fees, margins, anything priced
//   client info — clientEmail, clientPhone, clientId(s), clientUid,
//                 clientUserId, clientContactId, salesClientId
//   ownership / membership / designer internals — createdBy,
//                 assignedUserIds, team, assignedProjectManager,
//                 projectManagerId/Name, assignedDesignerId/Name,
//                 designerChoice, designerContactId/Name/Email/Company
//
// admin/gc: the full doc, unchanged. client/designer/sub: unchanged too —
// they already read their own project root doc under the Firestore rules,
// so the API is not wider than the rules for them (not touched this round).

import { normalizeRole } from '../middleware/rbac';
import { PM_PROJECT_UPDATE_FIELDS } from '../middleware/projectScope';

/**
 * Operational fields a PM may READ. Superset of PM_PROJECT_UPDATE_FIELDS
 * (everything a PM may write it may also read back) plus read-only
 * operational fields the PM screens display.
 */
export const PM_PROJECT_READ_FIELDS: readonly string[] = Array.from(new Set([
  'id',
  ...PM_PROJECT_UPDATE_FIELDS,
  // read-only operational / display fields
  'clientName', // the homeowner's display name (no contact details)
  'phase',
  'type',
  'subdivision',
  'lotNumber',
  'county',
  'bedrooms',
  'bathrooms',
  'stories',
  'garage',
  'coverPhotoUrl',
  'imageUrl',
  'thumbnailUrl',
  'estimatedCompletion',
  'completionDate',
  'actualCompletion',
  'moveInDate',
  'archived',
  'isArchived',
  'createdAt',
]));

const PM_READ_SET = new Set(PM_PROJECT_READ_FIELDS);

/** Allowlisted copy of a project for a PM. Never mutates the input. */
export function pmProjectSummary(project: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  if (!project || typeof project !== 'object') return out;
  for (const k of Object.keys(project)) {
    if (PM_READ_SET.has(k)) out[k] = project[k];
  }
  return out;
}

/**
 * The project object a caller with `rawRole` may receive from the API.
 * projectManager → allowlisted summary; everyone else → unchanged (their
 * access was already decided by requireProjectAccess / accessibleProjectIds).
 */
export function sanitizeProjectForRole<T extends Record<string, any>>(
  rawRole: unknown,
  project: T,
): Record<string, any> {
  if (normalizeRole(rawRole) === 'projectManager') return pmProjectSummary(project);
  return project;
}
