// Wave32: token-safe connection status shapes for Settings cards.
//
// The QBO and Google (ingestionLab) connection docs hold live OAuth
// access/refresh tokens. Settings cards used to read those docs directly
// from the browser (admin-read rules), shipping tokens to the client, and
// the QBO Disconnect button wrote the doc directly even though rules say
// write:false — so disconnect always failed. These pure helpers shape the
// admin-only status endpoints' responses: status fields only, never tokens.

function toMillis(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const ts = value as { toMillis?: unknown } | null;
  if (ts && typeof ts.toMillis === 'function') {
    const ms = (ts.toMillis as () => unknown).call(ts);
    return typeof ms === 'number' && Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export interface QboAdminStatus {
  connected: boolean;
  realmId: string | null;
  env: string;
  scope: string | null;
  refreshTokenExpiresAt: number | null;
  disconnectedAt: number | null;
}

export function qboAdminStatus(data: Record<string, unknown> | null | undefined): QboAdminStatus {
  const d = data ?? {};
  const disconnectedAt = toMillis(d.disconnectedAt);
  return {
    connected: !!(str(d.accessToken) && str(d.refreshToken) && !disconnectedAt),
    realmId: str(d.realmId),
    env: str(d.env) ?? 'sandbox',
    scope: str(d.scope),
    refreshTokenExpiresAt: toMillis(d.refreshTokenExpiresAt),
    disconnectedAt,
  };
}

export interface ProviderConnectionStatus {
  connected: boolean;
  email: string | null;
  expiresAt: number | null;
  connectedAt: number | null;
}

export function providerConnectionStatus(
  record: Record<string, unknown> | null | undefined,
): ProviderConnectionStatus {
  const r = record ?? {};
  return {
    connected: !!(str(r.refreshToken) && str(r.accessToken)),
    email: str(r.email),
    expiresAt: toMillis(r.expiresAt),
    connectedAt: toMillis(r.connectedAt),
  };
}
