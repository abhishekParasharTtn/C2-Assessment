import { createHash, randomBytes } from 'node:crypto';

/**
 * API key format: "ska_" + 43 base64url characters (256 bits of randomness).
 * The fixed prefix lets secret scanners and our log redaction recognise our keys.
 *
 * Hashing: plain SHA-256. Keys are 256-bit random values, not human passwords, so they cannot
 * be brute-forced or dictionary-attacked; a slow hash (bcrypt/argon2) would only add latency to
 * every request. Only the digest is ever stored; the raw key is shown once at creation.
 */
export const API_KEY_PREFIX = 'ska_';
const API_KEY_PATTERN = /^ska_[A-Za-z0-9_-]{43}$/;

export function generateApiKey(): string {
  return `${API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function isWellFormedApiKey(value: unknown): value is string {
  return typeof value === 'string' && API_KEY_PATTERN.test(value);
}

export function hashApiKey(rawKey: string): Buffer {
  return createHash('sha256').update(rawKey, 'utf8').digest();
}
