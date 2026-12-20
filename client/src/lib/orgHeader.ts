/**
 * Wave17 shared X-Org-Id header builder. AuthContext owns org selection
 * and publishes it here; fetchers only read. The header is sent ONLY
 * when orgStatus is 'active' (a validated membership selection) —
 * legacy/needs-selection/deny/unknown send nothing, so the server's
 * legacy mode / 403 selection flow stays authoritative.
 */
let current: { uid: string | null; orgId: string | null; status: string } = {
  uid: null, orgId: null, status: 'unknown',
};

export function setActiveOrgSelection(
  uid: string | null, orgId: string | null, status: string,
): void {
  current = { uid, orgId, status };
}

export function clearActiveOrgSelection(): void {
  current = { uid: null, orgId: null, status: 'unknown' };
}

/** Header value to send, or null. Pure for tests. */
export function orgHeaderValue(
  sel: { orgId: string | null; status: string } = current,
): string | null {
  return sel.status === 'active' && sel.orgId ? sel.orgId : null;
}

export function orgHeaders(): Record<string, string> {
  const orgId = orgHeaderValue();
  return orgId ? { 'X-Org-Id': orgId } : {};
}

export function applyOrgHeader(headers: Headers): Headers {
  const orgId = orgHeaderValue();
  if (orgId) headers.set('X-Org-Id', orgId);
  else headers.delete('X-Org-Id');
  return headers;
}
