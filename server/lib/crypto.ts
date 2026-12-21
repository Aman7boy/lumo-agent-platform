import crypto from 'node:crypto';
import { config } from '../config.js';

const ALGO = 'aes-256-gcm';

/** AES-256-GCM envelope encryption for provider credentials and OAuth tokens. */
export function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, config.masterKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptSecret(payload: string | null | undefined): string {
  if (!payload) return '';
  const [version, ivPart, tagPart, dataPart] = payload.split('.');
  if (version !== 'v1' || !ivPart || !tagPart || !dataPart) {
    throw new Error('Malformed encrypted secret');
  }
  const decipher = crypto.createDecipheriv(ALGO, config.masterKey, Buffer.from(ivPart, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(dataPart, 'base64url')), decipher.final()]).toString('utf8');
}

export function encryptJson(value: unknown): string {
  return encryptSecret(JSON.stringify(value));
}

export function decryptJson<T>(payload: string | null | undefined): T {
  return JSON.parse(decryptSecret(payload)) as T;
}

/** Never send a stored key to the browser; only a short hint. */
export function maskSecret(secret: string): string {
  if (!secret) return '';
  if (secret.length <= 8) return '••••';
  return `••••••••${secret.slice(-4)}`;
}

const SCRYPT_PREFIX = 'scrypt';

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (error, key) => {
      if (error) reject(error);
      else resolve(key as Buffer);
    });
  });
  return `${SCRYPT_PREFIX}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [prefix, saltPart, hashPart] = stored.split('$');
  if (prefix !== SCRYPT_PREFIX || !saltPart || !hashPart) return false;
  const expected = Buffer.from(hashPart, 'base64url');
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, Buffer.from(saltPart, 'base64url'), expected.length, { N: 16384, r: 8, p: 1 }, (error, key) => {
      if (error) reject(error);
      else resolve(key as Buffer);
    });
  });
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

/**
 * CSRF token for a session, derived from the session token itself. Deriving
 * (rather than storing) means the expected value can always be reproduced
 * server-side from the session cookie alone. The browser reads it from the
 * `/api/auth/me` response body, so a dropped or unsent `nexus_csrf` cookie
 * can no longer desync the pair and fail every mutation with 403 after a
 * few minutes of use.
 */
// Uses the config sessionSecret (HMAC key) rather than the plaintext session
// token (which is only ever a sha256() hash in the DB) so the derived value
// is not predictable from any leaked database row.
export function csrfTokenForSession(sessionToken: string): string {
  return crypto
    .createHmac('sha256', config.sessionSecret)
    .update(`csrf:${sessionToken}`)
    .digest('base64url');
}

export function randomId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(16).toString('hex')}`;
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
