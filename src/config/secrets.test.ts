import { getJwtSecret, getEncryptionKey } from './secrets';

describe('secret handling (audit C2/C3)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('fails closed in production when JWT_SECRET is missing or short', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.JWT_SECRET;
    expect(() => getJwtSecret()).toThrow(/JWT_SECRET/);
    process.env.JWT_SECRET = 'short';
    expect(() => getJwtSecret()).toThrow(/32/);
    process.env.JWT_SECRET = 'x'.repeat(32);
    expect(getJwtSecret()).toBe('x'.repeat(32));
  });

  it('generates a random per-process JWT secret outside production', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.JWT_SECRET;
    const secret = getJwtSecret();
    expect(secret.length).toBeGreaterThanOrEqual(32);
    expect(getJwtSecret()).toBe(secret);
  });

  it('fails closed in production when ENCRYPTION_KEY is missing or malformed', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.ENCRYPTION_KEY;
    expect(() => getEncryptionKey()).toThrow(/ENCRYPTION_KEY/);
    process.env.ENCRYPTION_KEY = 'not-hex';
    expect(() => getEncryptionKey()).toThrow(/64 hex/);
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    expect(getEncryptionKey()).toHaveLength(32);
  });

  it('never returns the all-zero key outside production', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.ENCRYPTION_KEY;
    expect(getEncryptionKey().equals(Buffer.alloc(32))).toBe(false);
  });
});
