// Ingestion Lab — Gmail + Drive OAuth flows.
//
// Routes register onto the shared Express app (the api Cloud Function) via
// registerIngestionLabOAuth(app, db). They do NOT export their own onRequest
// function — new standalone Cloud Run services are blocked by org IAM policy.
//
// Flow:
//   1. Client POSTs to /api/ingestionLab/oauth/{provider}/start with an admin
//      Firebase ID token. Server mints a state nonce, persists it under
//      ingestion_lab/data/oauth_states/{state}, returns the Google authorize
//      URL. Client navigates to it.
//   2. Google redirects to /api/ingestionLab/oauth/{provider}/callback with
//      a code + state. Server verifies + consumes the state, exchanges code
//      for tokens, resolves the connected account email via userinfo, and
//      writes the connection record to ingestion_lab/config under the
//      provider key (gmail or drive).
//
// Secrets required (Secret Manager): GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET.
// Add the matching redirect URIs to the Google Cloud OAuth client:
//   https://skyelineos.web.app/api/ingestionLab/oauth/gmail/callback
//   https://skyelineos.web.app/api/ingestionLab/oauth/drive/callback
//   https://skyelineos.web.app/api/ingestionLab/oauth/calendar/callback

import * as admin from 'firebase-admin';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import type { Express } from 'express';
import { adminOnly } from './adminAuth';
import { providerConnectionStatus } from '../lib/connectionStatus';
import { hashBearerToken } from '../lib/tokenHash';

const APP_BASE = 'https://skyelineos.web.app';

type Provider = 'gmail' | 'drive' | 'calendar';

// openid + email are included so we can resolve the connected account email
// via the userinfo endpoint after token exchange — without surfacing email
// on the connection card the UI can't say which account is linked.
const SCOPES: Record<Provider, string> = {
  gmail: 'https://www.googleapis.com/auth/gmail.readonly openid email',
  drive: 'https://www.googleapis.com/auth/drive.readonly openid email',
  calendar: 'https://www.googleapis.com/auth/calendar openid email',
};

function redirectUri(provider: Provider): string {
  return `${APP_BASE}/api/ingestionLab/oauth/${provider}/callback`;
}

// .trim() the Secret Manager values — they often carry a trailing newline
// that breaks both authorize URL params and token exchange form bodies.
// Same lesson learned in the QBO OAuth flow (index.ts:1922 comment).
function googleClientId(): string {
  return (process.env.GOOGLE_CLIENT_ID || '').trim();
}
function googleClientSecret(): string {
  return (process.env.GOOGLE_CLIENT_SECRET || '').trim();
}

function statesRef(db: FirebaseFirestore.Firestore) {
  return db.collection('ingestion_lab').doc('data').collection('oauth_states');
}
function configRef(db: FirebaseFirestore.Firestore) {
  return db.collection('ingestion_lab').doc('config');
}

// Public registration entry — called from index.ts after the Express app is
// constructed. Wires up start + callback pairs for both providers.
export function registerIngestionLabOAuth(app: Express, db: FirebaseFirestore.Firestore): void {
  for (const provider of ['gmail', 'drive', 'calendar'] as Provider[]) {
    registerProviderRoutes(app, db, provider);
  }
}

function registerProviderRoutes(
  app: Express,
  db: FirebaseFirestore.Firestore,
  provider: Provider,
): void {
  // GET /api/ingestionLab/oauth/{provider}/status — admin-only, token-safe.
  // Wave32: the Calendar card used to read ingestion_lab/config directly,
  // shipping Google tokens to the admin browser. Status fields only here.
  app.get(`/api/ingestionLab/oauth/${provider}/status`, adminOnly, async (_req: any, res: any) => {
    try {
      const snap = await configRef(db).get();
      res.json(providerConnectionStatus(snap.exists ? snap.data()?.[provider] : null));
    } catch (e: any) {
      console.error(`[ingestionLab/oauth/${provider}/status] failed:`, e);
      res.status(500).json({ error: 'Failed to read connection status' });
    }
  });

  // POST /api/ingestionLab/oauth/{provider}/start — admin-only.
  // Returns { url } — the client does window.location.href = url to navigate.
  // We deliberately use POST (not a redirect from /start itself) so we can
  // require a Bearer token; a browser top-level GET navigation cannot carry
  // custom headers.
  app.post(`/api/ingestionLab/oauth/${provider}/start`, adminOnly, async (req: any, res: any) => {
    try {
      const state = randomState();
      // Hash-at-rest: doc id is sha256(state), plaintext never stored
      // (a Firestore leak must not yield a redeemable state).
      await statesRef(db).doc(hashBearerToken(state)).set({
        stateHash: hashBearerToken(state),
        provider,
        adminUid: req.user.uid,
        createdAt: FieldValue.serverTimestamp(),
        expiresAtMs: Date.now() + 10 * 60 * 1000,
      });
      const params = new URLSearchParams({
        client_id: googleClientId(),
        response_type: 'code',
        scope: SCOPES[provider],
        redirect_uri: redirectUri(provider),
        access_type: 'offline',       // ask for a refresh token
        include_granted_scopes: 'true',
        prompt: 'consent',            // force consent so we always get refresh_token
        state,
      });
      res.json({ url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}` });
    } catch (e: any) {
      console.error(`[ingestionLab/oauth/${provider}/start] failed:`, e);
      res.status(500).json({ error: e?.message || 'unknown' });
    }
  });

  // GET /api/ingestionLab/oauth/{provider}/callback — Google redirects here.
  // No Bearer auth possible (top-level browser nav). The state nonce, which
  // was minted by an admin-authed POST /start, is the gate.
  app.get(`/api/ingestionLab/oauth/${provider}/callback`, async (req: any, res: any) => {
    const { code, state, error: oauthError, error_description } = req.query;
    if (oauthError) {
      res.status(400).send(errorPage(`${oauthError}: ${error_description || ''}`));
      return;
    }
    if (!code || !state) {
      res.status(400).send(errorPage('Missing code or state'));
      return;
    }
    try {
      const stateDocRef = statesRef(db).doc(hashBearerToken(String(state)));
      // Wave35: atomic consume (see QBO callback).
      const stateData: any = await db.runTransaction(async (tx: any) => {
        const snap = await tx.get(stateDocRef);
        if (!snap.exists) return null;
        tx.delete(stateDocRef);
        return snap.data() || {};
      });
      if (!stateData) {
        res.status(400).send(errorPage('Invalid or expired state. Restart the connection.'));
        return;
      }
      if (stateData.provider !== provider) {
        res.status(400).send(errorPage('State / provider mismatch.'));
        return;
      }
      if (!stateData.adminUid || typeof stateData.expiresAtMs !== 'number' || stateData.expiresAtMs < Date.now()) {
        res.status(400).send(errorPage('Expired state. Restart the connection.'));
        return;
      }

      // Exchange code for tokens.
      const tokenBody = new URLSearchParams({
        code: String(code),
        client_id: googleClientId(),
        client_secret: googleClientSecret(),
        redirect_uri: redirectUri(provider),
        grant_type: 'authorization_code',
      });
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: tokenBody.toString(),
      });
      if (!tokenRes.ok) {
        const text = await tokenRes.text();
        console.error(
          `[ingestionLab/oauth/${provider}/callback] token exchange failed:`,
          tokenRes.status,
          text,
        );
        res.status(500).send(errorPage(`Token exchange failed: ${tokenRes.status}`));
        return;
      }
      const tokens: any = await tokenRes.json();
      // tokens shape: { access_token, refresh_token, scope, expires_in, token_type, id_token? }

      // Resolve the connected Google account email so the UI can show
      // which inbox / drive the lab is now reading from.
      let connectedEmail = 'unknown';
      try {
        const ui = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
          headers: { Authorization: `Bearer ${tokens.access_token}` },
        });
        if (ui.ok) {
          const profile: any = await ui.json();
          if (profile && profile.email) connectedEmail = profile.email;
        }
      } catch (_) {
        // Non-fatal — connection still works without an email label.
      }

      const expiresAtMs = Date.now() + ((tokens.expires_in ?? 3600) * 1000);
      let refreshToken: string | null = tokens.refresh_token ?? null;

      // Preserve the existing refresh token if Google didn't return one
      // (shouldn't happen given prompt=consent, but losing it would orphan
      // background access). Mirror the qboConnections preservation logic.
      if (!refreshToken) {
        const existing = await configRef(db).get();
        const prev = existing.data()?.[provider]?.refreshToken;
        if (prev) refreshToken = prev;
      }

      await configRef(db).set(
        {
          [provider]: {
            refreshToken,
            accessToken: tokens.access_token,
            expiresAt: Timestamp.fromMillis(expiresAtMs),
            email: connectedEmail,
            scope: tokens.scope || SCOPES[provider],
            connectedAt: FieldValue.serverTimestamp(),
            connectedByUid: stateData.adminUid || null,
          },
        },
        { merge: true },
      );

      res.send(successPage(provider, connectedEmail));
    } catch (e: any) {
      console.error(`[ingestionLab/oauth/${provider}/callback] failed:`, e);
      res.status(500).send(errorPage(e?.message || 'unknown'));
    }
  });
}

function randomState(): string {
  // Wave33: crypto-random (was Math.random).
  return require('crypto').randomBytes(32).toString('hex');
}

function successPage(provider: Provider, email: string): string {
  const title = provider === 'gmail' ? 'Gmail connected' : provider === 'calendar' ? 'Calendar connected' : 'Drive connected';
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>
  body { font-family: -apple-system, sans-serif; max-width: 480px; margin: 80px auto; text-align: center; }
  .check { font-size: 64px; color: #22c55e; }
  a { display: inline-block; margin-top: 24px; padding: 12px 24px; background: #C9A96E; color: #141414; text-decoration: none; border-radius: 6px; font-weight: 600; }
  code { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; }
</style></head><body>
  <div class="check">${'✓'}</div>
  <h2>${title}</h2>
  <p>Ingestion Lab is now linked to <code>${escapeHtml(email)}</code>.</p>
  <a href="${APP_BASE}/admin/ingestion-lab">Back to the Lab</a>
</body></html>`;
}

function errorPage(msg: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Connection failed</title>
<style>
  body { font-family: -apple-system, sans-serif; max-width: 480px; margin: 80px auto; text-align: center; }
  .x { font-size: 64px; color: #ef4444; }
  a { display: inline-block; margin-top: 24px; padding: 12px 24px; background: #C9A96E; color: #141414; text-decoration: none; border-radius: 6px; font-weight: 600; }
</style></head><body>
  <div class="x">${'✗'}</div>
  <h2>Connection failed</h2>
  <p>${escapeHtml(msg)}</p>
  <a href="${APP_BASE}/admin/ingestion-lab">Back to the Lab</a>
</body></html>`;
}

function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return c;
    }
  });
}
