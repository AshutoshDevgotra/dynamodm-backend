import crypto from 'crypto';
import { Request, Response } from 'express';

/**
 * Browser binding for OAuth `state` (audit H4).
 *
 * The state JWT carries a random nonce; the same nonce is set in an HttpOnly
 * cookie when the flow starts and must match exactly on callback. This stops
 * an attacker from starting a flow as themselves and tricking a victim into
 * completing it (account-linking / login CSRF).
 *
 * Note for the frontend: the Instagram login endpoint is called with fetch,
 * so it must use `credentials: 'include'` for the cookie to be stored; the
 * callback is a top-level navigation on this API origin and sends it back.
 */

export const OAUTH_NONCE_COOKIE = {
  instagram: 'ig_oauth_nonce',
  google: 'google_oauth_nonce',
} as const;

const COOKIE_MAX_AGE_MS = 10 * 60 * 1000;

function getOAuthCookieDomain(): string | undefined {
  const configured = process.env.OAUTH_COOKIE_DOMAIN?.trim();
  if (configured) return configured;
  return process.env.NODE_ENV === 'production' ? '.orangeflow.in' : undefined;
}

export function createOAuthNonce(): string {
  return crypto.randomBytes(16).toString('hex');
}

export function setOAuthNonceCookie(res: Response, name: string, nonce: string): void {
  const domain = getOAuthCookieDomain();
  res.cookie(name, nonce, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: COOKIE_MAX_AGE_MS,
    path: '/api',
    ...(domain ? { domain } : {}),
  });
}

export function clearOAuthNonceCookie(res: Response, name: string): void {
  const domain = getOAuthCookieDomain();
  res.clearCookie(name, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/api',
    ...(domain ? { domain } : {}),
  });
}

export function oauthNonceMatches(req: Request, name: string, nonce: unknown): boolean {
  const cookieValue = (req as any).cookies?.[name];
  if (typeof cookieValue !== 'string' || typeof nonce !== 'string' || !cookieValue || !nonce) {
    return false;
  }
  const a = Buffer.from(cookieValue);
  const b = Buffer.from(nonce);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
