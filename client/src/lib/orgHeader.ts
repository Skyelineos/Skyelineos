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

/**
 * Wave18 raw-fetch closure: dozens of call sites use raw fetch('/api/...')
 * with a hand-built Authorization header and bypassed authFetch, so they
 * never sent X-Org-Id (and could send a stale one). Rather than touching
 * every call site, main.tsx installs this wrapper once: same-origin /api
 * requests that already carry Authorization get the current org header
 * applied (set when active, deleted otherwise). Public/token endpoints
 * without Authorization, and non-/api or cross-origin requests, pass
 * through untouched. Authorization itself is never added here.
 */
export function withOrgHeader(
  input: RequestInfo | URL,
  init?: RequestInit,
  origin: string = typeof window !== 'undefined' ? window.location.origin : 'http://localhost',
): [RequestInfo | URL, RequestInit | undefined] {
  let url: URL;
  try {
    const raw = typeof input === 'string' || input instanceof URL
      ? String(input)
      : (input as Request).url;
    url = new URL(raw, origin);
  } catch {
    return [input, init];
  }
  if (url.origin !== new URL(origin).origin) return [input, init];
  if (url.pathname !== '/api' && !url.pathname.startsWith('/api/')) return [input, init];
  const headers = new Headers(
    init?.headers ?? (typeof input !== 'string' && !(input instanceof URL)
      ? (input as Request).headers : undefined),
  );
  if (!headers.has('Authorization')) return [input, init];
  // An explicitly-set X-Org-Id (org switch / invite accept) wins.
  if (headers.has('X-Org-Id')) return [input, init];
  applyOrgHeader(headers);
  if (typeof input !== 'string' && !(input instanceof URL) && !init) {
    return [new Request(input as Request, { headers }), undefined];
  }
  return [input, { ...(init || {}), headers }];
}

const INSTALLED = Symbol.for('skyelineos.apiOrgFetchInstalled');

export function installApiOrgFetch(): void {
  if (typeof window === 'undefined') return;
  const w = window as any;
  if (w[INSTALLED]) return;
  w[INSTALLED] = true;
  const nativeFetch = window.fetch.bind(window);
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const [nextInput, nextInit] = withOrgHeader(input, init);
    return nativeFetch(nextInput as any, nextInit);
  }) as typeof window.fetch;
}
