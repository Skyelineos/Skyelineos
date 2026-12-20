// Wave38: OAuth callback validation. Token responses were written
// unchecked — a malformed/narrower/mixed-account response could
// overwrite a good connection with unusable tokens and still report
// "connected". Pure validators, called BEFORE any config write.

export function isSingleString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

// Browser binding: state alone proves an admin STARTED a flow, not
// that the browser completing it is theirs — anyone holding the
// authorize URL could connect their own account. Start sets an
// httpOnly nonce cookie (hash stored in the state doc); callback
// requires the matching cookie. SameSite=Lax survives the provider's
// top-level redirect back to skyelineos.web.app.
export const OAUTH_COOKIE = 'skyeline_oauth_bind';

export function oauthBindCookie(nonce: string): string {
  return `${OAUTH_COOKIE}=${nonce}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`;
}

export function oauthBindClearCookie(): string {
  return `${OAUTH_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

export function readOauthBindCookie(cookieHeader: unknown): string | null {
  if (typeof cookieHeader !== 'string') return null;
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === OAUTH_COOKIE) {
      const value = rest.join('=').trim();
      return value || null;
    }
  }
  return null;
}

function positiveFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

export interface QboTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  refreshExpiresIn: number;
  tokenType: string;
}

export function validateQboCallback(
  query: Record<string, unknown>,
  tokens: any,
): { ok: true; realmId: string; tokens: QboTokens } | { ok: false; error: string } {
  if (!isSingleString(query.code) || !isSingleString(query.state)
    || !isSingleString(query.realmId)) {
    return { ok: false, error: 'Missing code / state / realmId' };
  }
  // realmId is interpolated into Intuit API URLs; digits only.
  if (!/^\d{1,32}$/.test(query.realmId)) {
    return { ok: false, error: 'Invalid realmId' };
  }
  if (!tokens || typeof tokens !== 'object'
    || !isSingleString(tokens.access_token)
    || !isSingleString(tokens.refresh_token)
    || !positiveFinite(tokens.expires_in)
    || !positiveFinite(tokens.x_refresh_token_expires_in)
    || typeof tokens.token_type !== 'string'
    || tokens.token_type.toLowerCase() !== 'bearer') {
    return { ok: false, error: 'Invalid token response from QuickBooks' };
  }
  return {
    ok: true,
    realmId: query.realmId,
    tokens: {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresIn: tokens.expires_in,
      refreshExpiresIn: tokens.x_refresh_token_expires_in,
      tokenType: tokens.token_type,
    },
  };
}

export interface GoogleTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
  scope: string;
}

/**
 * Google: access token + expiry shape, granted scope must cover the
 * required provider scope (granular consent can grant less), and a
 * preserved refresh token is only reused when the connected account
 * is the SAME account that refresh token belongs to (never pair
 * access(B) with refresh(A)).
 */
export function validateGoogleTokens(
  tokens: any,
  requiredScope: string,
  connectedEmail: unknown,
  emailVerified: unknown,
  existing: { email?: unknown; refreshToken?: unknown } | null,
): { ok: true; tokens: GoogleTokens } | { ok: false; error: string } {
  if (!tokens || typeof tokens !== 'object'
    || !isSingleString(tokens.access_token)
    || !positiveFinite(tokens.expires_in)) {
    return { ok: false, error: 'Invalid token response from Google' };
  }
  const granted = typeof tokens.scope === 'string'
    ? tokens.scope.split(/\s+/).filter(Boolean) : [];
  if (!granted.includes(requiredScope)) {
    return { ok: false, error: 'Google did not grant the required access. Reconnect and allow all requested access.' };
  }
  if (!isSingleString(connectedEmail) || emailVerified === false) {
    return { ok: false, error: 'Could not verify the connected Google account' };
  }
  let refreshToken: string | null = isSingleString(tokens.refresh_token)
    ? tokens.refresh_token : null;
  if (!refreshToken) {
    const prevRefresh = existing && isSingleString(existing.refreshToken)
      ? existing.refreshToken : null;
    const prevEmail = existing && typeof existing.email === 'string'
      ? existing.email : null;
    if (prevRefresh && prevEmail
      && prevEmail.toLowerCase() === connectedEmail.toLowerCase()) {
      refreshToken = prevRefresh;
    } else {
      return { ok: false, error: 'Google did not return a refresh token. Reconnect and allow offline access.' };
    }
  }
  return {
    ok: true,
    tokens: {
      accessToken: tokens.access_token,
      refreshToken,
      expiresIn: tokens.expires_in,
      scope: granted.join(' '),
    },
  };
}
