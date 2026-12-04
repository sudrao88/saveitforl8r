/**
 * Auth routes — the Google OAuth calls that need the client secret.
 *
 *   POST /api/auth/token    exchange an authorization code (with its PKCE verifier)
 *   POST /api/auth/refresh  trade a refresh token for a new access token
 *
 * These run before the app holds an access token (or when it has expired), so
 * they are not behind authenticateRequest. Tokens pass through in memory only:
 * nothing is stored and nothing token-shaped is logged.
 */
import crypto from 'crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requestGoogleToken, validateExchangeBody, validateRefreshBody } from '../lib/googleOAuth.js';

export const createAuthRouter = ({ clientId, clientSecret, allowedRedirectUris, fetchImpl }) => {
  const router = Router();

  // Tokens must never be cached by a browser or the hosting CDN.
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  const exchangeLimiter = rateLimit({
    windowMs: 60_000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Rate limit exceeded. Try again later.' },
  });

  // A device refreshes about once an hour; key on the token so one client
  // cannot use up another's allowance.
  const refreshLimiter = rateLimit({
    windowMs: 60_000,
    max: 10,
    keyGenerator: (req) =>
      typeof req.body?.refreshToken === 'string'
        ? crypto.createHash('sha256').update(req.body.refreshToken).digest('hex')
        : 'invalid',
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Rate limit exceeded. Try again later.' },
  });

  const send = (req, res, label, result) => {
    if (result.status !== 200) {
      console.warn(`[Auth] [${req.requestId}] ${label} failed: ${result.detail}`);
    }
    res.status(result.status).json(result.body);
  };

  const requireConfig = (_req, res, next) => {
    if (!clientSecret) return res.status(503).json({ error: 'Sign-in is not configured on the server' });
    next();
  };

  // Malformed requests get 422, not 400: the app treats a 400 from refresh as
  // "refresh token revoked" and signs the user out.
  router.post('/token', requireConfig, exchangeLimiter, async (req, res) => {
    const invalid = validateExchangeBody(req.body, allowedRedirectUris);
    if (invalid) return res.status(422).json({ error: invalid });

    const { code, codeVerifier, redirectUri } = req.body;
    const result = await requestGoogleToken(
      { grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: redirectUri },
      { clientId, clientSecret, fetchImpl }
    );
    send(req, res, 'Code exchange', result);
  });

  router.post('/refresh', requireConfig, refreshLimiter, async (req, res) => {
    const invalid = validateRefreshBody(req.body);
    if (invalid) return res.status(422).json({ error: invalid });

    const result = await requestGoogleToken(
      { grant_type: 'refresh_token', refresh_token: req.body.refreshToken },
      { clientId, clientSecret, fetchImpl }
    );
    send(req, res, 'Token refresh', result);
  });

  return router;
};
