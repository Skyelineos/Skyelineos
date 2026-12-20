// AP invoice → project attribution (wave 3B, Dec 17, 2026).
//
// AP invoices historically carried only a jobName string, so the cost
// ledger and cash/WIP joined them to projects by name — a rename, a
// duplicate project name, or a typo silently moved money to the
// unassigned bucket (or, in the AP-paid flow, onto whichever duplicate
// Firestore returned first). Invoices now also carry a stamped
// projectId:
//
//   - Explicit selection (UI/API projectId) always wins and is validated
//     against a real project doc by the caller.
//   - A jobName stamps only when it matches EXACTLY ONE project
//     (trimmed, case-insensitive — the ledger's join). No match or a
//     name shared by two projects stamps null: ambiguous stays
//     unassigned, never guessed.
//   - Readers (costLedger, cashWip, AP summary) prefer a stamped
//     projectId over jobName. A stamp pointing at a project that no
//     longer exists does NOT fall back to the (possibly stale) name —
//     it lands in unassigned where a human can see it.
//
// Backfill-safe: nothing here writes. Legacy invoices without a stamp
// keep joining by unambiguous name exactly as before, and get stamped
// opportunistically the next time they are created/updated through a
// path that resolves attribution. No prod backfill is run by this code.

export interface ProjectRef {
  id: string;
  name: string;
}

export type ProjectIdSource = 'explicit' | 'name_match';

export interface Attribution {
  projectId: string | null;
  /** Canonical project name when resolved; the raw jobName otherwise. */
  jobName: string | null;
  source: ProjectIdSource | null;
  /** True when jobName matched 2+ projects — deliberately unassigned. */
  ambiguous: boolean;
}

const norm = (v: unknown): string => String(v ?? '').trim().toLowerCase();

/** Projects whose name matches jobName (trimmed, case-insensitive). */
export function projectsMatchingName(
  jobName: unknown,
  projects: ProjectRef[],
): ProjectRef[] {
  const key = norm(jobName);
  if (!key) return [];
  return (projects || []).filter((p) => p?.id && norm(p.name) === key);
}

/**
 * Resolve attribution from a jobName alone. Stamps only on an
 * unambiguous match; ambiguous / unmatched / empty → projectId null.
 * The raw jobName is preserved either way (it is what the vendor bill
 * said, and the unassigned bucket displays it).
 */
export function attributeByJobName(
  jobName: unknown,
  projects: ProjectRef[],
): Attribution {
  const raw = typeof jobName === 'string' && jobName.trim() ? jobName.trim() : null;
  if (!raw) return { projectId: null, jobName: null, source: null, ambiguous: false };
  const matches = projectsMatchingName(raw, projects);
  if (matches.length === 1) {
    return {
      projectId: matches[0].id,
      jobName: matches[0].name,
      source: 'name_match',
      ambiguous: false,
    };
  }
  return { projectId: null, jobName: raw, source: null, ambiguous: matches.length > 1 };
}

/**
 * Reader-side resolution: which project bucket does this AP invoice
 * belong to? Stamped projectId wins over jobName; a dangling stamp
 * (project deleted) is unassigned, never a name fallback. Without a
 * stamp, the legacy unambiguous-name join applies.
 * Returns the project id, or null for unassigned.
 */
export function resolveApProjectId(
  inv: { projectId?: unknown; jobName?: unknown },
  projects: ProjectRef[],
): string | null {
  const stamped = typeof inv?.projectId === 'string' ? inv.projectId.trim() : '';
  if (stamped) {
    return (projects || []).some((p) => p?.id === stamped) ? stamped : null;
  }
  return attributeByJobName(inv?.jobName, projects).projectId;
}

/** True when the invoice carries a stamp that no longer resolves. */
export function hasDanglingProjectId(
  inv: { projectId?: unknown },
  projects: ProjectRef[],
): boolean {
  const stamped = typeof inv?.projectId === 'string' ? inv.projectId.trim() : '';
  return !!stamped && !(projects || []).some((p) => p?.id === stamped);
}
