import { describe, it, expect, vi } from 'vitest';
import { requestGoogleToken, validateExchangeBody, validateRefreshBody } from './googleOAuth.js';

const creds = { clientId: 'cid', clientSecret: 'shh' };
const reply = (status, json) => ({ ok: status >= 200 && status < 300, status, json: async () => json });

describe('requestGoogleToken', () => {
  it('adds the client credentials and returns only token fields', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      reply(200, { access_token: 'at', expires_in: 3599, refresh_token: 'rt', id_token: 'idt', extra: 'x' })
    );

    const result = await requestGoogleToken(
      { grant_type: 'refresh_token', refresh_token: 'old' },
      { ...creds, fetchImpl }
    );

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://oauth2.googleapis.com/token');
    expect(init.body.get('client_id')).toBe('cid');
    expect(init.body.get('client_secret')).toBe('shh');
    expect(init.body.get('refresh_token')).toBe('old');
    expect(result).toEqual({
      status: 200,
      body: { access_token: 'at', expires_in: 3599, refresh_token: 'rt', id_token: 'idt' },
    });
  });

  it('passes invalid_grant through as 400 so the app signs out', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(reply(400, { error: 'invalid_grant' }));
    const result = await requestGoogleToken({ grant_type: 'refresh_token' }, { ...creds, fetchImpl });
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: 'invalid_grant' });
  });

  it('maps a rejected client secret to 502, not a sign-out status', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(reply(401, { error: 'invalid_client' }));
    const result = await requestGoogleToken({ grant_type: 'refresh_token' }, { ...creds, fetchImpl });
    expect(result.status).toBe(502);
    expect(JSON.stringify(result.body)).not.toContain('shh');
  });

  it('maps a network failure to 502', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('boom'));
    const result = await requestGoogleToken({ grant_type: 'refresh_token' }, { ...creds, fetchImpl });
    expect(result.status).toBe(502);
  });
});

describe('validateExchangeBody', () => {
  const allowed = ['https://saveitforl8r.com'];
  const good = { code: '4/abc', codeVerifier: 'a'.repeat(43), redirectUri: 'https://saveitforl8r.com' };

  it('accepts a well-formed request', () => {
    expect(validateExchangeBody(good, allowed)).toBeNull();
  });

  it('rejects a redirect URI that is not an allowed origin', () => {
    expect(validateExchangeBody({ ...good, redirectUri: 'https://evil.example' }, allowed)).toMatch(/redirectUri/);
  });

  it('accepts the allowed origin with a trailing slash', () => {
    expect(validateExchangeBody({ ...good, redirectUri: 'https://saveitforl8r.com/' }, allowed)).toBeNull();
  });

  it('rejects look-alike and non-URL redirect URIs', () => {
    for (const redirectUri of ['https://saveitforl8r.com.evil.example', 'http://saveitforl8r.com', 'not a url', 'capacitor://localhost']) {
      expect(validateExchangeBody({ ...good, redirectUri }, allowed)).toMatch(/redirectUri/);
    }
  });

  it('rejects a malformed verifier or missing code', () => {
    expect(validateExchangeBody({ ...good, codeVerifier: 'short' }, allowed)).toMatch(/codeVerifier/);
    expect(validateExchangeBody({ ...good, code: undefined }, allowed)).toMatch(/code/);
  });
});

describe('validateRefreshBody', () => {
  it('requires a bounded string token', () => {
    expect(validateRefreshBody({ refreshToken: '1//abc' })).toBeNull();
    expect(validateRefreshBody({})).toMatch(/refreshToken/);
    expect(validateRefreshBody({ refreshToken: 'x'.repeat(5000) })).toMatch(/refreshToken/);
  });
});
