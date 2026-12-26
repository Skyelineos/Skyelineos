// Wave38 residuals: documents 500, bids overwrite, OAuth validation,
// Twilio replay, settings allowlist. Unit + source-coverage tests;
// rules/storage behavior is emulator/CI proof (no Java locally).
import * as fs from 'fs';
import * as path from 'path';
import twilio from 'twilio';
import {
  validateQboCallback, validateGoogleTokens,
  oauthBindCookie, readOauthBindCookie,
} from '../lib/oauthValidation';
import { qboAdminStatus, providerConnectionStatus } from '../lib/connectionStatus';
import {
  claimTwilioEvent, completeTwilioEvent, releaseTwilioEvent,
} from '../sms/twilioClaim';
import { verifyTwilioSignature } from '../sms/smsService';
import { assertBidRequestOpen, planSupersedePriorBid } from '../bids/vendorTx';

const root = path.join(__dirname, '..', '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

describe('OAuth validation', () => {
  const qboQuery = { code: 'c', state: 's', realmId: '1234567890' };
  const qboTokens = {
    access_token: 'a', refresh_token: 'r', expires_in: 3600,
    x_refresh_token_expires_in: 8640000, token_type: 'bearer',
  };
  test('QBO valid callback passes; crafted realm / bad tokens fail', () => {
    expect(validateQboCallback(qboQuery, qboTokens).ok).toBe(true);
    expect(validateQboCallback({ ...qboQuery, realmId: '123/../../x' }, qboTokens).ok).toBe(false);
    expect(validateQboCallback({ ...qboQuery, realmId: ['1', '2'] }, qboTokens).ok).toBe(false);
    expect(validateQboCallback(qboQuery, { ...qboTokens, expires_in: NaN }).ok).toBe(false);
    expect(validateQboCallback(qboQuery, { ...qboTokens, refresh_token: '' }).ok).toBe(false);
    expect(validateQboCallback(qboQuery, { ...qboTokens, token_type: 'mac' }).ok).toBe(false);
  });

  const scope = 'https://www.googleapis.com/auth/gmail.readonly';
  const gTokens = { access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: `${scope} openid email` };
  test('Google: narrow scope, unverified email, mixed-account refresh all fail', () => {
    expect(validateGoogleTokens(gTokens, scope, 'a@b.com', true, null).ok).toBe(true);
    expect(validateGoogleTokens({ ...gTokens, scope: 'openid email' }, scope, 'a@b.com', true, null).ok).toBe(false);
    expect(validateGoogleTokens(gTokens, scope, 'unknown', true, null).ok).toBe(true); // shape only; handler requires real userinfo
    expect(validateGoogleTokens(gTokens, scope, null, null, null).ok).toBe(false);
    expect(validateGoogleTokens(gTokens, scope, 'a@b.com', false, null).ok).toBe(false);
    const noRefresh = { ...gTokens, refresh_token: undefined };
    expect(validateGoogleTokens(noRefresh, scope, 'a@b.com', true,
      { email: 'a@b.com', refreshToken: 'old' }).ok).toBe(true);
    expect(validateGoogleTokens(noRefresh, scope, 'b@b.com', true,
      { email: 'a@b.com', refreshToken: 'old' }).ok).toBe(false);
  });

  test('bind cookie round-trips and is httpOnly/SameSite=Lax', () => {
    const cookie = oauthBindCookie('nonce123');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(readOauthBindCookie(`other=1; skyeline_oauth_bind=nonce123`)).toBe('nonce123');
    expect(readOauthBindCookie('other=1')).toBeNull();
    expect(readOauthBindCookie(undefined)).toBeNull();
  });

  test('connection status: expired QBO refresh / scopeless Google not connected', () => {
    const now = 1_800_000_000_000;
    expect(qboAdminStatus(
      { accessToken: 'a', refreshToken: 'r', refreshTokenExpiresAt: now - 1 }, now,
    ).connected).toBe(false);
    expect(qboAdminStatus(
      { accessToken: 'a', refreshToken: 'r', refreshTokenExpiresAt: now + 1000 }, now,
    ).connected).toBe(true);
    expect(providerConnectionStatus({
      accessToken: 'a', refreshToken: 'r', email: 'a@b.com',
    }).connected).toBe(false);
    expect(providerConnectionStatus({
      accessToken: 'a', refreshToken: 'r', email: 'unknown', scope: 'x',
    }).connected).toBe(false);
  });

  test('handlers wire bind cookie, admin recheck, validation before write', () => {
    const idx = read('functions/src/index.ts');
    const google = read('functions/src/ingestionLab/oauthHandlers.ts');
    for (const src of [idx, google]) {
      expect(src).toContain('oauthBindCookie');
      expect(src).toContain('readOauthBindCookie');
      expect(src).toContain("effectiveRole(adminProfile.data()) !== 'admin'");
    }
    expect(idx).toContain('validateQboCallback(req.query, tokens)');
    expect(google).toContain('validateGoogleTokens(');
    expect(google).not.toContain("include_granted_scopes: 'true'");
    expect(google).toContain('auth/calendar.events');
  });
});

function fakeDb() {
  const store = new Map<string, any>();
  const ref = (id: string) => ({
    id,
    get: async () => ({ exists: store.has(id), data: () => store.get(id) }),
    set: async (data: any, opts?: any) => {
      store.set(id, opts?.merge ? { ...store.get(id), ...data } : data);
    },
    delete: async () => { store.delete(id); },
  });
  return {
    store,
    collection: () => ({ doc: (id: string) => ref(id) }),
    runTransaction: async (fn: any) => fn({
      get: (r: any) => r.get(),
      set: (r: any, data: any) => { store.set(r.id, data); },
      update: (r: any, data: any) => { store.set(r.id, { ...store.get(r.id), ...data }); },
    }),
  };
}

describe('Twilio claim replay defense', () => {
  test('duplicate completed returns stored response; processing duplicate blocked', async () => {
    const db = fakeDb();
    expect((await claimTwilioEvent(db, 'sms:SM1', { nowMs: 1000 })).claimed).toBe(true);
    expect((await claimTwilioEvent(db, 'sms:SM1', { nowMs: 2000 })).claimed).toBe(false);
    await completeTwilioEvent(db, 'sms:SM1', '<Response/>', 3000);
    const dup = await claimTwilioEvent(db, 'sms:SM1', { nowMs: 999999999 });
    expect(dup.claimed).toBe(false);
    expect(dup.response).toBe('<Response/>');
  });

  test('stale processing reclaims; gather window reclaims after window only', async () => {
    const db = fakeDb();
    await claimTwilioEvent(db, 'k', { nowMs: 0, leaseMs: 1000 });
    expect((await claimTwilioEvent(db, 'k', { nowMs: 500, leaseMs: 1000 })).claimed).toBe(false);
    expect((await claimTwilioEvent(db, 'k', { nowMs: 2000, leaseMs: 1000 })).claimed).toBe(true);
    await completeTwilioEvent(db, 'g', 'x', 2000);
    expect((await claimTwilioEvent(db, 'g', { nowMs: 3000, replayWindowMs: 10000 })).claimed).toBe(false);
    expect((await claimTwilioEvent(db, 'g', { nowMs: 20000, replayWindowMs: 10000 })).claimed).toBe(true);
  });

  test('release lets a retry reprocess', async () => {
    const db = fakeDb();
    await claimTwilioEvent(db, 'r', { nowMs: 0 });
    await releaseTwilioEvent(db, 'r');
    expect((await claimTwilioEvent(db, 'r', { nowMs: 1 })).claimed).toBe(true);
  });

  test('signature binds exact route: cross-route replay and spoofed host fail', () => {
    const prev = { ...process.env };
    process.env.TWILIO_AUTH_TOKEN = 'test-token';
    process.env.TWILIO_ACCOUNT_SID = 'AC123';
    process.env.TWILIO_WEBHOOK_URL = 'https://skyelineos.web.app/api/sms/inbound';
    delete process.env.APP_BASE_URL;
    try {
      const body = { AccountSid: 'AC123', From: '+1', To: '+2', Body: 'START', MessageSid: 'SM1' };
      const sig = (twilio as any).getExpectedTwilioSignature(
        'test-token', 'https://skyelineos.web.app/api/sms/inbound', body);
      const req = (url: string, headers: any = {}, b: any = body) => ({
        headers: { 'x-twilio-signature': sig, ...headers },
        body: b, originalUrl: url, url, get: () => 'evil.example.com',
      }) as any;
      expect(verifyTwilioSignature(req('/api/sms/inbound'))).toBe(true);
      // Same signed payload replayed at the full-pipeline route:
      expect(verifyTwilioSignature(req('/api/sms/webhook'))).toBe(false);
      // Caller-supplied forwarded host cannot move the signed URL:
      expect(verifyTwilioSignature(req('/api/sms/webhook', {
        'x-forwarded-host': 'skyelineos.web.app', 'x-forwarded-proto': 'https',
      }))).toBe(false);
      // Wrong account / duplicate-param arrays rejected:
      expect(verifyTwilioSignature(req('/api/sms/inbound', {}, { ...body, AccountSid: 'AC999' }))).toBe(false);
      expect(verifyTwilioSignature(req('/api/sms/inbound', {}, { ...body, Body: ['a', 'b'] }))).toBe(false);
      // Stale/malformed env origin cannot break canonical webhooks:
      process.env.TWILIO_WEBHOOK_URL = 'not a url';
      process.env.APP_BASE_URL = 'https://stale.example.com';
      expect(verifyTwilioSignature(req('/api/sms/inbound'))).toBe(true);
    } finally {
      process.env = prev;
    }
  });

  test('all six Twilio endpoints claim before side effects', () => {
    const sms = read('functions/src/sms/routes.ts');
    const legacy = read('functions/src/notifications/smsInboundRoute.ts');
    const voice = read('functions/src/voice/voiceRoutes.ts');
    expect(sms).toContain('claimTwilioEvent(db, claimKey)');
    expect(legacy).toContain('`sms:${messageSid}`');
    for (const key of ['voice-inbound:', 'voice-gather:', 'recording:', 'transcription:']) {
      expect(voice).toContain(key);
    }
    expect(sms).toContain("incrementUsage(db, contact.id, 'send')");
  });
});

describe('Bids overwrite', () => {
  test('terminal bid requests reject submissions', () => {
    for (const status of ['awarded', 'closed', 'cancelled', 'completed']) {
      expect(() => assertBidRequestOpen({ status })).toThrow();
    }
    expect(() => assertBidRequestOpen({ status: 'open' })).not.toThrow();
    expect(() => assertBidRequestOpen({})).not.toThrow();
  });

  test('resubmission supersedes prior; awarded prior aborts', async () => {
    const db = fakeDb();
    db.store.set('prior1', { status: 'received' });
    const writes: any[] = [];
    const tx = {
      get: async (r: any) => ({ exists: db.store.has(r.id), data: () => db.store.get(r.id) }),
      update: (r: any, data: any) => writes.push([r.id, data]),
    };
    const writer = await planSupersedePriorBid(tx as any, db as any, 'prior1', 'new1');
    expect(writer).not.toBeNull();
    writer!();
    expect(writes[0][1].status).toBe('superseded');
    expect(writes[0][1].supersededByBidId).toBe('new1');

    db.store.set('prior2', { status: 'awarded' });
    await expect(planSupersedePriorBid(tx as any, db as any, 'prior2', 'new2'))
      .rejects.toMatchObject({ status: 409 });
    expect(await planSupersedePriorBid(tx as any, db as any, null, 'new3')).toBeNull();
  });

  test('storage bids tree is create-only for subs; PM pricing locked in rules', () => {
    const storage = read('storage.rules');
    const bidsTree = storage.slice(storage.indexOf('match /bids/'));
    expect(bidsTree).toContain('resource == null || isGCOnly()');
    const rules = read('firestore.rules');
    for (const field of ['totalAmount', 'lineItems', 'quoteFile', 'pricingSnapshot']) {
      expect(rules).toContain(`'${field}'`);
    }
    const token = read('functions/src/bids/bidTokenEndpoint.ts');
    expect(token).toContain('runTransaction');
    expect(token).toContain('sameVendorIdentity');
  });
});

describe('Documents 500 + settings allowlist (source/index coverage)', () => {
  test('invoice queries no longer require undeclared composites; indexes declared', () => {
    const idx = read('functions/src/index.ts');
    expect(idx).not.toMatch(/where\('type', '==', 'invoice'\)\s*\.orderBy\('createdAt'/);
    expect(idx).toContain('orgFilterRowsForReq(req, documents)');
    const indexes = JSON.parse(read('firestore.indexes.json')).indexes;
    const has = (group: string, fields: string[]) => indexes.some((i: any) =>
      i.collectionGroup === group
      && JSON.stringify(i.fields.map((f: any) => f.fieldPath)) === JSON.stringify(fields));
    expect(has('financials', ['projectId', 'type', 'createdAt'])).toBe(true);
    expect(has('financials', ['type', 'createdAt'])).toBe(true);
    expect(has('documents', ['projectId', 'visibleToClient'])).toBe(true);
  });

  test('settings rules: known ids, field allowlist, portal reads narrowed', () => {
    const rules = read('firestore.rules');
    expect(rules).toContain('function settingFieldsOk');
    expect(rules).toContain("settingsDoc == 'shared'");
    expect(rules).toContain('affectedKeys()');
    for (const id of ['companyInfo', 'google', 'pipeline', 'projectDefaults',
      'financialPosition', 'overhead', 'notificationRules', 'migrations']) {
      expect(rules).toContain(`'${id}'`);
    }
    const agreement = read('functions/src/settings/companySettingsRoutes.ts');
    expect(agreement).toContain("requireRole('admin', 'gc', 'projectManager', 'sub')");
  });
});
