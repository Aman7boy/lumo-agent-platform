import crypto from 'node:crypto';
import { config } from '../config.js';

/**
 * Short-lived bearer tokens for the centralized application runtime.
 *
 * The token is signed with a key derived from SESSION_SECRET and carries only
 * identifiers and an expiry. It never carries a permission decision: every
 * request re-checks the credential, application, workspace and assigned agents
 * in the database, so revocation and rotation take effect immediately.
 */
export const RUNTIME_TOKEN_TTL_SECONDS = Math.max(
  60,
  Number.parseInt(process.env.RUNTIME_ACCESS_TOKEN_TTL_SECONDS ?? '900', 10) || 900,
);

export interface RuntimeTokenPayload {
  typ: 'lumo_runtime';
  appId: string;
  orgId: string;
  credId: string;
  iat: number;
  exp: number;
}

function signingKey(): Buffer {
  return crypto.createHmac('sha256', config.sessionSecret).update('lumo-runtime-token-v1').digest();
}

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

export function signRuntimeToken(payload: Omit<RuntimeTokenPayload, 'typ' | 'iat' | 'exp'>, now = Date.now()): { token: string; expiresAt: string; expiresIn: number } {
  const issuedAt = Math.floor(now / 1000);
  const body: RuntimeTokenPayload = {
    typ: 'lumo_runtime',
    ...payload,
    iat: issuedAt,
    exp: issuedAt + RUNTIME_TOKEN_TTL_SECONDS,
  };
  const encoded = base64url(JSON.stringify(body));
  const signature = base64url(crypto.createHmac('sha256', signingKey()).update(encoded).digest());
  return {
    token: `${encoded}.${signature}`,
    expiresAt: new Date(body.exp * 1000).toISOString(),
    expiresIn: RUNTIME_TOKEN_TTL_SECONDS,
  };
}

export function verifyRuntimeToken(token: string, now = Date.now()): RuntimeTokenPayload | null {
  const [encoded, signature] = token.split('.');
  if (!encoded || !signature) return null;
  const expected = crypto.createHmac('sha256', signingKey()).update(encoded).digest();
  let supplied: Buffer;
  try {
    supplied = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as RuntimeTokenPayload;
    if (payload.typ !== 'lumo_runtime') return null;
    if (!payload.appId || !payload.orgId || !payload.credId) return null;
    if (typeof payload.exp !== 'number' || payload.exp * 1000 <= now) return null;
    return payload;
  } catch {
    return null;
  }
}

/** A domain matches when it is the domain itself or a subdomain of it. */
export function domainMatches(domain: string, hostname: string): boolean {
  const expected = domain.trim().toLowerCase().replace(/^\.+/, '');
  const actual = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!expected || !actual) return false;
  return actual === expected || actual.endsWith(`.${expected}`);
}

/**
 * Browser-origin check. Server-to-server callers usually send no Origin, and
 * the credential is still required in that case. If an Origin or Referer is
 * present it must belong to the registered application domain.
 */
export function originAllowed(domain: string, headers: { origin?: string; referer?: string; 'x-forwarded-host'?: string }): boolean {
  void headers['x-forwarded-host'];
  const raw = headers.origin || headers.referer;
  if (!raw) return true;
  try {
    const host = new URL(raw).hostname;
    return domainMatches(domain, host);
  } catch {
    return false;
  }
}
