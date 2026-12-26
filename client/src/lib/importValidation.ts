/**
 * importValidation — required-column gate for the Import Center (wave30).
 *
 * Before this, `required: true` columns were only a red label in the
 * "Expected columns" list: a CSV missing the name column imported
 * blank-named records silently. Now the preview is validated and the
 * import button is blocked until:
 *  - every required column has a matching header (any alias, same
 *    fuzzy matching as `col()` in importCsv), and
 *  - every row has a non-blank value in each required column.
 */

export interface ImportColumnSpec {
  name: string;
  aliases: string[];
  required: boolean;
}

export interface ImportValidation {
  ok: boolean;
  /** Required columns with no matching header in the file. */
  missingColumns: string[];
  /** 1-based data-row numbers (header excluded) missing a required value. */
  rowsMissingRequired: { row: number; columns: string[] }[];
}

const normalize = (s: string) => s.toLowerCase().replace(/[\s_-]/g, '');

/** Header in `headers` matching any alias of `column`, or null. */
export function matchedHeader(headers: string[], column: ImportColumnSpec): string | null {
  const targets = new Set(column.aliases.map(normalize));
  return headers.find(h => targets.has(normalize(h))) ?? null;
}

export function validateImport(
  columns: ImportColumnSpec[],
  headers: string[],
  rows: Record<string, string>[],
): ImportValidation {
  const required = columns.filter(c => c.required);
  const missingColumns: string[] = [];
  const present: { column: ImportColumnSpec; header: string }[] = [];
  for (const column of required) {
    const header = matchedHeader(headers, column);
    if (!header) missingColumns.push(column.name);
    else present.push({ column, header });
  }
  const rowsMissingRequired: { row: number; columns: string[] }[] = [];
  rows.forEach((row, i) => {
    const missing = present
      .filter(({ header }) => !(row[header] ?? '').trim())
      .map(({ column }) => column.name);
    if (missing.length > 0) rowsMissingRequired.push({ row: i + 1, columns: missing });
  });
  return {
    ok: missingColumns.length === 0 && rowsMissingRequired.length === 0,
    missingColumns,
    rowsMissingRequired,
  };
}

/**
 * orgStampForImport — the Templates.tsx pattern: stamp orgId only when
 * the caller has an active non-legacy org selection. Legacy mode
 * (orgStatus not 'active', or the legacy 'skyeline' org) writes no
 * orgId, matching dual-read. Rules (orgIdCreateOk) verify the stamp
 * against the caller's active membership, so a forged value fails.
 */
export function orgStampForImport(
  orgStatus: string,
  activeOrgId: string | null,
): { orgId: string } | Record<string, never> {
  return orgStatus === 'active' && activeOrgId && activeOrgId !== 'skyeline'
    ? { orgId: activeOrgId }
    : {};
}

/**
 * resolveProjectIdByName — budgetItems/draws live under
 * projects/{id}/… (there is no root collection; root writes were
 * permission-denied by rules). Match the CSV projectName against
 * project name/clientName, case-insensitive exact. Returns the id,
 * or null when zero or multiple projects match (ambiguous = refuse,
 * never guess which job money lands on).
 */
export function resolveProjectIdByName(
  projects: { id: string; name?: string; clientName?: string }[],
  projectName: string,
): string | null {
  const target = projectName.trim().toLowerCase();
  if (!target) return null;
  const matches = projects.filter(p =>
    (p.name ?? '').trim().toLowerCase() === target ||
    (p.clientName ?? '').trim().toLowerCase() === target);
  return matches.length === 1 ? matches[0].id : null;
}
