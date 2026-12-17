import { OAUTH_NONCE_COOKIE, oauthNonceMatches } from './oauthState';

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
});
