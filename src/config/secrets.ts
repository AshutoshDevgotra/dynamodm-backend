import crypto from 'crypto';
import { logger } from '../utils/logger';

/**
 * Central secret handling (audit C2/C3).
 *
 * Production fails closed: a missing/weak JWT_SECRET or a missing/malformed
 * ENCRYPTION_KEY stops the boot instead of silently falling back to a known
 * value. Outside production a random per-process secret is generated so local
 * dev keeps working without any hardcoded, publicly known fallback.
 */

const isProduction = () => process.env.NODE_ENV === 'production';

let devJwtSecret: string | undefined;
let devEncryptionKey: Buffer | undefined;

export function getJwtSecret(): string {
  const configured = process.env.JWT_SECRET?.trim();
  if (configured) {
    if (isProduction() && configured.length < 32) {
      throw new Error('JWT_SECRET must be at least 32 characters in production.');
    }
    return configured;
  }
  if (isProduction()) {
    throw new Error('JWT_SECRET is not configured. Refusing to start in production without it.');
  }
  if (!devJwtSecret) {
    devJwtSecret = crypto.randomBytes(32).toString('hex');
    logger.warn('JWT_SECRET not configured — generated a random per-process secret for local development only.');
  }
  return devJwtSecret;
}

export function getEncryptionKey(): Buffer {
  const configured = process.env.ENCRYPTION_KEY?.trim();
  if (configured) {
    if (!/^[a-f0-9]{64}$/i.test(configured)) {
      throw new Error('ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes).');
    }
    return Buffer.from(configured, 'hex');
  }
  if (isProduction()) {
    throw new Error('ENCRYPTION_KEY is not configured. Refusing to start in production without it.');
  }
  if (!devEncryptionKey) {
    devEncryptionKey = crypto.randomBytes(32);
    logger.warn('ENCRYPTION_KEY not configured — generated a random per-process key for local development only. Data encrypted with it will not survive a restart.');
  }
  return devEncryptionKey;
}

/** Validate secrets at boot so misconfiguration fails fast, not per-request. */
export function validateSecretsAtBoot(): void {
  getJwtSecret();
  getEncryptionKey();
  if (isProduction() && !process.env.RAZORPAY_WEBHOOK_SECRET?.trim()) {
    // Webhook handlers already fail closed without it; keep this a warning so
    // a payments outage does not take the whole API down.
    logger.warn('RAZORPAY_WEBHOOK_SECRET is not configured — Razorpay webhooks will be rejected.');
  }
}
