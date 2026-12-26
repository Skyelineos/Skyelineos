// Wave32: token-safe connection status helpers. The Settings cards must
// never receive OAuth tokens; these shapes are the whole response.
import { qboAdminStatus, providerConnectionStatus } from '../lib/connectionStatus';

describe('qboAdminStatus', () => {
  test('connected doc: status fields only, no tokens anywhere', () => {
    const out = qboAdminStatus({
      accessToken: 'secret-a', refreshToken: 'secret-r', realmId: '123',
      env: 'production', scope: 'com.intuit.quickbooks.accounting',
      refreshTokenExpiresAt: 1893456000000,
    });
    expect(out).toEqual({
      connected: true, realmId: '123', env: 'production',
      scope: 'com.intuit.quickbooks.accounting',
      refreshTokenExpiresAt: 1893456000000, disconnectedAt: null,
    });
    expect(JSON.stringify(out)).not.toContain('secret');
  });

  test('disconnected / missing / empty tokens are not connected', () => {
    expect(qboAdminStatus(null).connected).toBe(false);
    expect(qboAdminStatus({}).connected).toBe(false);
    expect(qboAdminStatus({ accessToken: '', refreshToken: '' }).connected).toBe(false);
    const disc = qboAdminStatus({
      accessToken: 'a', refreshToken: 'r',
      disconnectedAt: { toMillis: () => 1700000000000 },
    });
    expect(disc.connected).toBe(false);
    expect(disc.disconnectedAt).toBe(1700000000000);
  });

  test('defaults: env sandbox, unknown fields null (never fabricated)', () => {
    const out = qboAdminStatus({ accessToken: 'a', refreshToken: 'r' });
    expect(out.env).toBe('sandbox');
    expect(out.realmId).toBeNull();
    expect(out.refreshTokenExpiresAt).toBeNull();
  });
});

describe('providerConnectionStatus', () => {
  test('connected record: email/expiry only, no tokens', () => {
    const out = providerConnectionStatus({
      refreshToken: 'secret-r', accessToken: 'secret-a', email: 'a@b.com',
      scope: 'https://www.googleapis.com/auth/gmail.readonly openid email',
      expiresAt: { toMillis: () => 1700003600000 },
      connectedAt: { toMillis: () => 1700000000000 },
    });
    expect(out).toEqual({
      connected: true, email: 'a@b.com',
      expiresAt: 1700003600000, connectedAt: 1700000000000,
    });
    expect(JSON.stringify(out)).not.toContain('secret');
  });

  test('missing record / partial tokens are not connected', () => {
    expect(providerConnectionStatus(null).connected).toBe(false);
    expect(providerConnectionStatus(undefined).connected).toBe(false);
    expect(providerConnectionStatus({ accessToken: 'a' }).connected).toBe(false);
    expect(providerConnectionStatus({ refreshToken: 'r' }).connected).toBe(false);
  });
});
