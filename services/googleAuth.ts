// services/googleAuth.ts
import { generateCodeVerifier, generateCodeChallenge } from './pkce';
import { storeTokens, getStoredToken, clearTokens } from './tokenService';
import { storage, isNative } from './platform';
import { Browser } from '@capacitor/browser';

const CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID;
// The OAuth client secret is NOT in this bundle. Google demands one from a web
// client even with PKCE, so the code exchange and token refresh go through the
// server proxy (/api/auth/token, /api/auth/refresh), which holds the secret.
// The hosted PWA URL is required for Native Auth redirection (Bouncer pattern)
// because Google only accepts http/https redirect URIs for Web Clients.
// In native context, window.location.origin is https://localhost (Capacitor),
// which is NOT a valid Google OAuth redirect URI. VITE_APP_URL is set in native
// APK builds but absent after OTA updates (web builds don't include it).
// Fall back to the known production URL so OAuth works after OTA updates.
const PROD_HOSTED_URL = 'https://saveitforl8r.com';
const APP_URL = import.meta.env.VITE_APP_URL || PROD_HOSTED_URL;

if (!CLIENT_ID) {
  console.warn('[Auth] VITE_GOOGLE_CLIENT_ID is not set. Google Drive sync will not work.');
}

// `openid` yields an ID token whose `sub` claim is a stable, per-account
// identifier — used as the GA4 User-ID so the same person is counted once
// across devices/browsers. `drive.appdata` covers sync. We intentionally do
// NOT request `email`/`profile`: `sub` alone is enough for analytics and
// avoids handling extra PII.
const SCOPES = 'openid https://www.googleapis.com/auth/drive.appdata';

// Not imported from proxyService: that module imports this one.
const postToProxy = (path: string, payload: Record<string, string>) => {
  const base = import.meta.env.VITE_PROXY_URL;
  if (!base) throw new Error('VITE_PROXY_URL is not configured. Set it in your .env file.');
  return fetch(`${base.replace(/\/+$/, '')}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
};
const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';

// Decode the stable Google account id (`sub`) from an OpenID ID token (JWT).
// Returns null if the token is absent or malformed. We only read the payload;
// signature verification is unnecessary because the token came directly from
// Google's token endpoint over TLS and is used solely as a pseudonymous
// analytics key.
const decodeIdTokenSub = (idToken?: string): string | null => {
  if (!idToken) return null;
  try {
    const payload = idToken.split('.')[1];
    if (!payload) return null;
    // JWT payloads are base64url and unpadded; atob needs standard base64 with
    // correct padding or it throws DOMException for many token lengths.
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const json = atob(padded);
    const claims = JSON.parse(json);
    return typeof claims.sub === 'string' ? claims.sub : null;
  } catch {
    return null;
  }
};

// Initiate Login Flow (PKCE)
export const initiateLogin = async () => {
  if (!CLIENT_ID) {
    throw new Error('Google Drive configuration error: VITE_GOOGLE_CLIENT_ID not set. Check environment variables and Secret Manager.');
  }

  const codeVerifier = generateCodeVerifier();
  const codeChallenge = await generateCodeChallenge(codeVerifier);

  // Use persistent storage for verifier to survive app restarts/redirects
  await storage.set('pkce_verifier', codeVerifier);

  const isNativeApp = isNative();
  
  // For Native: Redirect to the hosted PWA (APP_URL), which will then "bounce" back to the app via Custom Scheme
  // For Web: Redirect to current origin
  const REDIRECT_URI = isNativeApp ? APP_URL : window.location.origin;

  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: SCOPES,
    access_type: 'offline', // Crucial for refresh token
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    prompt: 'consent', // Force consent to ensure refresh token is returned
    state: isNativeApp ? 'is_native_login' : 'web_login' // Flag to tell the PWA to bounce back to native
  });

  const authUrl = `${AUTH_ENDPOINT}?${params.toString()}`;
  console.log('[Auth] Redirecting to:', authUrl);
  
  if (isNativeApp) {
      // Open system browser (not InAppBrowser) to share cookies/session if needed, 
      // but mainly to allow the redirect loop to happen correctly outside the WebView.
      await Browser.open({ url: authUrl, windowName: '_system' });
  } else {
      window.location.href = authUrl;
  }
};

// Core Logic: Exchange Code for Token
const exchangeCodeForToken = async (code: string | null, error: string | null) => {
  if (error) throw new Error(`Auth failed: ${error}`);
  
  const verifier = await storage.get('pkce_verifier');
  if (!code || !verifier) {
      if (!code) console.log("No code found in callback");
      if (!verifier) console.error("No PKCE verifier found in storage");
      return;
  }

  // Clean up verifier
  await storage.remove('pkce_verifier');

  const isNativeApp = isNative();
  // We must use the SAME redirect_uri that was used in the initial request
  const REDIRECT_URI = isNativeApp ? APP_URL : window.location.origin;

  const res = await postToProxy('/api/auth/token', {
    code,
    codeVerifier: verifier,
    redirectUri: REDIRECT_URI
  });

  if (!res.ok) {
      const errText = await res.text();
      console.error('Token exchange failed:', errText);
      throw new Error('Token exchange failed: ' + errText);
  }

  const data = await res.json();
  const expiresAt = Date.now() + data.expires_in * 1000;
  
  await storeTokens(data.access_token, expiresAt, data.refresh_token);
  // Use storage adapter for cross-platform consistency
  await storage.set('gdrive_linked', 'true');

  // Persist the stable account id (`sub`) for use as the GA4 cross-device
  // User-ID. Captured here at sign-in because the ID token is only returned
  // by the authorization-code exchange (and refresh, once openid is granted).
  const sub = decodeIdTokenSub(data.id_token);
  if (sub) await storage.set('gdrive_user_id', sub);

  return true; // Success
};

// Handle Web Callback
export const handleAuthCallback = async () => {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  const error = params.get('error');

  // Clean URL on web
  if (code || error) {
      window.history.replaceState({}, document.title, window.location.pathname);
  }

  return exchangeCodeForToken(code, error);
};

// Handle Native Deep Link — returns true if auth succeeded
export const handleDeepLink = async (url: string): Promise<boolean> => {
    // URL format: com.saveitforl8r.app://google-auth?code=...
    console.log("[Auth] Handling Deep Link:", url);

    // We can use the URL API, but we need to ensure the scheme is handled
    try {
        const urlObj = new URL(url);
        const params = new URLSearchParams(urlObj.search);
        const code = params.get('code');
        const error = params.get('error');

        const success = await exchangeCodeForToken(code, error);

        // Close the browser window if it's still open (sometimes needed on iOS, rarely on Android if redirect happened)
        await Browser.close();

        // Return success so the caller can update React state directly
        // instead of relying on window.location.reload() which is unreliable
        // on Android when called from a deep link handler.
        return !!success;
    } catch (e) {
        console.error("Deep link handling failed:", e);
        return false;
    }
};

// Refresh Access Token
const refreshAccessToken = async () => {
  const refreshToken = await getStoredToken('refresh_token');
  if (!refreshToken) throw new Error('No refresh token available');

  const res = await postToProxy('/api/auth/refresh', { refreshToken });

  // The proxy answers 400 only when Google says the refresh token is dead
  // (invalid_grant). Its own failures are 5xx/429 and must not sign the user out.
  if (!res.ok) {
      if (res.status === 400 || res.status === 401) {
          await clearTokens();
          await storage.remove('gdrive_linked');
          await storage.remove('gdrive_user_id');
      }
      throw new Error('Token refresh failed');
  }

  const data = await res.json();
  const expiresAt = Date.now() + data.expires_in * 1000;

  // Update tokens (keep existing refresh token if not returned new one)
  await storeTokens(data.access_token, expiresAt, data.refresh_token || refreshToken);

  // Refresh responses also carry an ID token once openid is granted; capture
  // the `sub` here so the GA4 User-ID is populated for sessions that resume via
  // refresh without a fresh sign-in.
  const sub = decodeIdTokenSub(data.id_token);
  if (sub) await storage.set('gdrive_user_id', sub);

  return data.access_token;
};

// Authorized Fetch Helper
export const getAuthorizedFetch = async (url: string, options: RequestInit = {}) => {
  let token = await getStoredToken('access_token');
  const expiresAt = await getStoredToken('expires_at');

  if (!token || !expiresAt || Date.now() >= expiresAt - 60000) {
    console.log('[Auth] Token expired or missing, refreshing...');
    try {
        token = await refreshAccessToken();
    } catch (e) {
        console.error("Failed to refresh token", e);
        throw e;
    }
  }

  const headers = {
    ...options.headers,
    'Authorization': `Bearer ${token}`
  };

  return fetch(url, { ...options, headers });
};

export const getValidToken = async (): Promise<string> => {
    let token = await getStoredToken('access_token');
    const expiresAt = await getStoredToken('expires_at');

    if (!token || !expiresAt || Date.now() >= expiresAt - 60000) {
        token = await refreshAccessToken();
    }
    return token;
}
