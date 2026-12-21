import { clearOAuthNonceCookie, OAUTH_NONCE_COOKIE, oauthNonceMatches, setOAuthNonceCookie } from './oauthState';

describe('OAuth state browser binding (audit H4)', () => {
  const reqWithCookie = (value?: string) => ({ cookies: value ? { [OAUTH_NONCE_COOKIE.instagram]: value } : {} }) as any;

  it('matches only the exact nonce from the cookie', () => {
    expect(oauthNonceMatches(reqWithCookie('abc123'), OAUTH_NONCE_COOKIE.instagram, 'abc123')).toBe(true);
    expect(oauthNonceMatches(reqWithCookie('abc123'), OAUTH_NONCE_COOKIE.instagram, 'xyz789')).toBe(false);
  });

  it('rejects missing cookie or missing nonce', () => {
    expect(oauthNonceMatches(reqWithCookie(), OAUTH_NONCE_COOKIE.instagram, 'abc123')).toBe(false);
    expect(oauthNonceMatches(reqWithCookie('abc123'), OAUTH_NONCE_COOKIE.instagram, undefined)).toBe(false);
    expect(oauthNonceMatches({} as any, OAUTH_NONCE_COOKIE.instagram, 'abc123')).toBe(false);
  });

  it('scopes OAuth nonce cookies to .orangeflow.in in production', () => {
    const prevEnv = process.env.NODE_ENV;
    const prevDomain = process.env.OAUTH_COOKIE_DOMAIN;
    process.env.NODE_ENV = 'production';
    delete process.env.OAUTH_COOKIE_DOMAIN;
    const res = { cookie: jest.fn(), clearCookie: jest.fn() } as any;

    setOAuthNonceCookie(res, OAUTH_NONCE_COOKIE.google, 'nonce123');
    expect(res.cookie).toHaveBeenCalledWith(
      OAUTH_NONCE_COOKIE.google,
      'nonce123',
      expect.objectContaining({ domain: '.orangeflow.in', path: '/api', httpOnly: true, secure: true, sameSite: 'lax' }),
    );

    clearOAuthNonceCookie(res, OAUTH_NONCE_COOKIE.google);
    expect(res.clearCookie).toHaveBeenCalledWith(
      OAUTH_NONCE_COOKIE.google,
      expect.objectContaining({ domain: '.orangeflow.in', path: '/api', httpOnly: true, secure: true, sameSite: 'lax' }),
    );

    process.env.NODE_ENV = prevEnv;
    if (prevDomain !== undefined) process.env.OAUTH_COOKIE_DOMAIN = prevDomain;
  });
});
