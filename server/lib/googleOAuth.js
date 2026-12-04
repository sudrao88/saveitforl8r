/**
 * Google OAuth token endpoint calls made on behalf of the app.
 *
 * Google requires a client secret from a "Web application" client even with
 * PKCE, so the code exchange and the token refresh run here and the secret
 * never ships to the browser.
 */

const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_TOKEN_TIMEOUT_MS = 15_000;

const MAX_TOKEN_FIELD_LENGTH = 4096;
// RFC 7636: 43-128 characters from the unreserved set.
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;

const isTokenString = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_TOKEN_FIELD_LENGTH;

// Compared by origin, so a native build whose VITE_APP_URL carries a trailing
// slash or path is not turned away here. Google still requires an exact match
// with a registered redirect URI and with the one the code was issued for.
const originOf = (uri) => {
  try {
    return new URL(uri).origin;
  } catch {
    return null;
  }
};

const isAllowedRedirectUri = (uri, allowed) => {
  if (typeof uri !== 'string' || uri.length > 2048) return false;
  const origin = originOf(uri);
  return origin !== null && origin !== 'null' && allowed.some((a) => originOf(a) === origin);
};

/** Returns an error message, or null when the exchange request is well formed. */
export const validateExchangeBody = (body, allowedRedirectUris) => {
  if (!body || typeof body !== 'object') return 'Invalid request body';
  if (!isTokenString(body.code)) return 'Invalid code';
  if (typeof body.codeVerifier !== 'string' || !CODE_VERIFIER_PATTERN.test(body.codeVerifier)) {
    return 'Invalid codeVerifier';
  }
  if (!isAllowedRedirectUri(body.redirectUri, allowedRedirectUris)) return 'Invalid redirectUri';
  return null;
};

/** Returns an error message, or null when the refresh request is well formed. */
export const validateRefreshBody = (body) => {
  if (!body || typeof body !== 'object') return 'Invalid request body';
  if (!isTokenString(body.refreshToken)) return 'Invalid refreshToken';
  return null;
};

// Only these fields go back to the app.
const pickTokenFields = (data) => {
  const out = {};
  for (const key of ['access_token', 'expires_in', 'refresh_token', 'id_token', 'scope', 'token_type']) {
    if (data[key] !== undefined) out[key] = data[key];
  }
  return out;
};

/**
 * POST a grant to Google's token endpoint with the client credentials added.
 *
 * Resolves to `{ status, body }` for the app:
 *   200 — the tokens.
 *   400 — Google answered `invalid_grant`: the code or refresh token is dead
 *         and the user has to sign in again. The app signs out on this.
 *   502 — anything else (bad client credentials, Google down, timeout). This
 *         is deliberately not a 4xx: a misconfigured or mid-rotation secret
 *         must not sign every user out.
 */
export const requestGoogleToken = async (grantParams, { clientId, clientSecret, fetchImpl = fetch }) => {
  const body = new URLSearchParams({ ...grantParams, client_id: clientId, client_secret: clientSecret });

  let res;
  try {
    res = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(GOOGLE_TOKEN_TIMEOUT_MS),
    });
  } catch (err) {
    return { status: 502, body: { error: 'upstream_unavailable' }, detail: err.message };
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    // Non-JSON reply; handled below.
  }

  if (res.ok && data && typeof data.access_token === 'string') {
    return { status: 200, body: pickTokenFields(data) };
  }

  const googleError = data && typeof data.error === 'string' ? data.error : `http_${res.status}`;
  if (googleError === 'invalid_grant') {
    return { status: 400, body: { error: 'invalid_grant' }, detail: googleError };
  }
  return { status: 502, body: { error: 'token_request_failed' }, detail: googleError };
};
