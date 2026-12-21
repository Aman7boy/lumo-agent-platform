import crypto from 'node:crypto';
import { config } from '../config.js';
import { dbOne, dbQuery, withPlatform } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  randomToken,
  sha256,
  timingSafeEqualString,
  verifyPassword,
} from '../lib/crypto.js';
import { generateTotpSecret, otpauthUri, verifyTotp } from '../lib/totp.js';
import { recordAudit } from '../lib/audit.js';
import { logger } from '../lib/logger.js';
import { brandName } from '../../shared/brand.js';

export const MAX_FAILED_LOGINS = 5;
export const LOGIN_LOCK_MINUTES = 15;
export const VERIFICATION_TTL_HOURS = 24;
export const RESET_TTL_MINUTES = 60;
export const MFA_CHALLENGE_TTL_SECONDS = 300;

/* ----------------------------- owner bootstrap ---------------------------- */

/**
 * Creates the owner account in Neon Auth (Better Auth) through its supported
 * `POST {AUTH_URL}/sign-up/email` endpoint. Idempotent: a user that already
 * exists is treated as success so retries after a partial failure converge.
 */
async function ensureNeonAuthOwner(email: string, password: string, name: string): Promise<void> {
  const baseUrl = (config.neonAuthUrl ?? '').replace(/\/$/, '');
  if (!baseUrl) return;
  const origin = new URL(baseUrl).origin;
  const url = `${baseUrl}/sign-up/email`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        origin,
      },
      body: JSON.stringify({ email, password, name }),
    });
  } catch (error) {
    throw new Error(`Neon Auth sign-up request failed: ${(error as Error).message}`);
  }
  if (response.ok) return;
  let body = '';
  try {
    body = await response.text();
  } catch {
    /* ignore */
  }
  const lower = body.toLowerCase();
  // Idempotent success: the user already exists in Neon Auth.
  if (
    (response.status === 422 || response.status === 409 || response.status === 400) &&
    (lower.includes('already') || lower.includes('exists') || lower.includes('user_already'))
  ) {
    return;
  }
  throw new Error(`Neon Auth sign-up failed (${response.status}): ${body.slice(0, 300)}`);
}

/**
 * The only way a platform administrator is created. Called by the explicit
 * `npm run owner:bootstrap` command or on startup when PLATFORM_OWNER_EMAIL is
 * configured. Ordinary registrations never receive platform privileges.
 */
export interface OwnerBootstrapOptions {
  /** Re-run for the account that is already the owner. Never demotes anyone. */
  allowRepeat?: boolean;
}

export interface OwnerBootstrapResult {
  id: string;
  email: string;
  /** True when the same account was already the owner and nothing changed. */
  alreadyConfigured?: boolean;
}

export async function bootstrapPlatformOwner(
  email: string,
  password?: string,
  name?: string,
  options: OwnerBootstrapOptions = {},
): Promise<OwnerBootstrapResult> {
  const clean = (email ?? '').trim().toLowerCase();
  if (!clean) throw new Error('An owner email address is required');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) throw new Error('An owner email address is required');

  // Create the owner in Neon Auth (Better Auth) first, when a password is
  // available and AUTH_URL is configured, so the bootstrapped owner can sign in
  // through Better Auth. This HTTP call is idempotent: an already-existing user
  // is treated as success, and the Lumo-side promotion below only runs after it
  // succeeds. If it fails, no Lumo data is changed.
  const ownerName = (name ?? clean.split('@')[0] ?? 'Platform Owner').trim() || 'Platform Owner';
  if (password && config.neonAuthUrl) {
    await ensureNeonAuthOwner(clean, password, ownerName);
  }

  // Concurrency + reuse safety: take a transaction-scoped advisory lock so two
  // simultaneous bootstrap attempts serialise, and check the completion flag /
  // existing owner inside the same transaction.
  return withPlatform(async (q) => {
    await q.query(`SELECT pg_advisory_xact_lock(hashtext('platform_owner_bootstrap')::bigint)`);

    const completed = await q.query<{ value: any }>(
      `SELECT value FROM platform_settings WHERE key = 'owner_bootstrap'`,
    );
    const completedEmail = String(completed.rows[0]?.value?.email ?? '').toLowerCase();

    const existingOwner = await q.query<{ id: string; email: string }>(
      `SELECT id, email FROM users WHERE is_platform_owner = true LIMIT 1`,
    );
    if (existingOwner.rows[0] && existingOwner.rows[0].email.toLowerCase() !== clean) {
      throw new Error(
        'A platform owner already exists. Existing owners cannot be overwritten or demoted.',
      );
    }

    // A second run for the same owner is a no-op unless the caller explicitly
    // allows a repeat (the CLI asks for confirmation first). This keeps the
    // operation safe to rerun and never creates a duplicate account.
    const completedForThisAccount =
      Boolean(completed.rows[0]?.value?.completed) &&
      (!completedEmail || completedEmail === clean) &&
      (!existingOwner.rows[0] || existingOwner.rows[0].email.toLowerCase() === clean);
    if (completedForThisAccount && !options.allowRepeat) {
      const account = await q.query<{ id: string; email: string }>(
        'SELECT id, email FROM users WHERE lower(email) = $1',
        [clean],
      );
      if (account.rows[0]) {
        return { id: account.rows[0].id, email: account.rows[0].email, alreadyConfigured: true };
      }
    }
    if (completed.rows[0]?.value?.completed && !completedForThisAccount) {
      throw new Error('Platform owner bootstrap has already been completed and cannot be reused');
    }

    const user = await q.query<{ id: string; email: string }>(
      'SELECT id, email FROM users WHERE lower(email) = $1',
      [clean],
    ).then((r) => r.rows[0] ?? null);
    if (!user) {
      throw new Error(
        `No account exists for ${clean}. Register that account first, then run the owner bootstrap again.`,
      );
    }

    // Promote only this account; never demote a different existing owner (the
    // unique partial index in 010_security.sql guarantees at most one owner).
    await q.query(
      'UPDATE users SET is_platform_admin = true, is_platform_owner = true, status = $2, updated_at = now() WHERE id = $1',
      [user.id, 'active'],
    );
    // Defensive: ensure no other owner remains (covers legacy rows).
    await q.query('UPDATE users SET is_platform_owner = false WHERE is_platform_owner = true AND id <> $1', [user.id]);

    await recordAudit(q, {
      orgId: null,
      actorUserId: user.id,
      action: 'platform.owner_bootstrapped',
      resourceType: 'user',
      resourceId: user.id,
      metadata: { email: user.email, method: 'explicit-bootstrap', repeat: Boolean(options.allowRepeat) },
    });
    await q.query(
      `INSERT INTO security_events (user_id, type, severity, metadata) VALUES ($1, 'platform.owner_bootstrapped', 'critical', $2)`,
      [user.id, JSON.stringify({ email: user.email })],
    );
    await q.query(
      `INSERT INTO platform_settings (key, value, updated_at) VALUES ('owner_bootstrap', $1::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify({ completed: true, ownerUserId: user.id, email: user.email, completedAt: new Date().toISOString() })],
    );

    logger.warn('platform owner bootstrapped', { email: user.email });
    return user;
  }).catch((error: any) => {
    // Translate unique-constraint violations into a friendly reuse error.
    if (error?.code === '23505') {
      throw new Error('Platform owner bootstrap has already been completed and cannot be reused');
    }
    throw error;
  });
}

/**
 * Moves platform ownership from one account to another. Only the explicit
 * operator command calls this, and only after the operator types the current
 * owner address as confirmation. The previous owner loses ownership; its
 * platform administrator flag is left unchanged so its admin login keeps
 * working until an operator removes it.
 */
export async function transferPlatformOwner(
  email: string,
  confirmCurrentOwner: string,
): Promise<{ id: string; email: string; previousOwner: string }> {
  const clean = (email ?? '').trim().toLowerCase();
  const confirm = (confirmCurrentOwner ?? '').trim().toLowerCase();
  if (!clean) throw new Error('An owner email address is required');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) throw new Error('An owner email address is required');

  return withPlatform(async (q) => {
    await q.query(`SELECT pg_advisory_xact_lock(hashtext('platform_owner_bootstrap')::bigint)`);
    const existingOwner = (
      await q.query<{ id: string; email: string }>('SELECT id, email FROM users WHERE is_platform_owner = true LIMIT 1')
    ).rows[0];
    if (!existingOwner) throw new Error('There is no current platform owner to replace');
    if (existingOwner.email.toLowerCase() !== confirm) {
      throw new Error(`The confirmation address does not match the current owner (${existingOwner.email})`);
    }
    if (existingOwner.email.toLowerCase() === clean) {
      return { id: existingOwner.id, email: existingOwner.email, previousOwner: existingOwner.email };
    }
    const target = (
      await q.query<{ id: string; email: string }>('SELECT id, email FROM users WHERE lower(email) = $1', [clean])
    ).rows[0];
    if (!target) throw new Error(`No account exists for ${clean}`);

    await q.query('UPDATE users SET is_platform_owner = false, updated_at = now() WHERE id = $1', [existingOwner.id]);
    await q.query(
      'UPDATE users SET is_platform_admin = true, is_platform_owner = true, status = $2, updated_at = now() WHERE id = $1',
      [target.id, 'active'],
    );
    await recordAudit(q, {
      orgId: null,
      actorUserId: target.id,
      action: 'platform.owner_transferred',
      resourceType: 'user',
      resourceId: target.id,
      metadata: { from: existingOwner.email, to: target.email, method: 'explicit-bootstrap' },
    });
    await q.query(
      `INSERT INTO security_events (user_id, type, severity, metadata) VALUES ($1, 'platform.owner_transferred', 'critical', $2)`,
      [target.id, JSON.stringify({ from: existingOwner.email, to: target.email })],
    );
    await q.query(
      `INSERT INTO platform_settings (key, value, updated_at) VALUES ('owner_bootstrap', $1::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify({ completed: true, ownerUserId: target.id, email: target.email, completedAt: new Date().toISOString(), transferredFrom: existingOwner.email })],
    );
    logger.warn('platform owner transferred', { from: existingOwner.email, to: target.email });
    return { id: target.id, email: target.email, previousOwner: existingOwner.email };
  });
}

export async function isPlatformOwner(userId: string): Promise<boolean> {
  const row = await dbOne<{ is_platform_owner: boolean }>('SELECT is_platform_owner FROM users WHERE id = $1', [userId]);
  return Boolean(row?.is_platform_owner);
}

/* --------------------------- security policy ------------------------------ */

export interface SecurityPolicy {
  requireEmailVerification: boolean;
}

let policyCache: { at: number; value: SecurityPolicy } | null = null;

export async function getSecurityPolicy(): Promise<SecurityPolicy> {
  if (policyCache && Date.now() - policyCache.at < 15_000) return policyCache.value;
  const row = await dbOne<{ value: Record<string, any> }>("SELECT value FROM platform_settings WHERE key = 'security'");
  const value: SecurityPolicy = {
    requireEmailVerification: Boolean(row?.value?.requireEmailVerification),
  };
  policyCache = { at: Date.now(), value };
  return value;
}

export function invalidateSecurityPolicyCache(): void {
  policyCache = null;
}

/* --------------------------- email verification ---------------------------- */

export async function createEmailVerification(
  user: { id: string; email: string; name?: string | null },
): Promise<{ expiresAt: string; emailSent: boolean; devToken?: string }> {
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + VERIFICATION_TTL_HOURS * 3_600_000).toISOString();
  await dbQuery('DELETE FROM email_verification_tokens WHERE user_id = $1 AND consumed_at IS NULL', [user.id]);
  await dbQuery('INSERT INTO email_verification_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)', [
    user.id,
    sha256(token),
    expiresAt,
  ]);

  const { configured, sendEmail } = await import('../lib/email.js');
  const link = `${config.appUrl.replace(/\/$/, '')}/verify-email?token=${encodeURIComponent(token)}`;
  let emailSent = false;
  if (configured) {
    const name = brandName((await dbOne<{ value: any }>("SELECT value FROM platform_settings WHERE key = 'general'"))?.value?.platformName);
    const result = await sendEmail({
      to: user.email,
      subject: `Verify your email · ${name}`,
      html: `<p>Hello ${user.name ?? ''},</p><p>Confirm your email address to finish securing your ${name} account.</p><p><a href="${link}" style="background:#111;color:#fff;padding:10px 18px;text-decoration:none;border-radius:6px;display:inline-block;">Verify email</a></p><p>This link expires in ${VERIFICATION_TTL_HOURS} hours. If the button does not work, copy this link:<br><a href="${link}">${link}</a></p><p>— The ${name} team</p>`,
    });
    emailSent = (result as any)?.status === 'sent';
  }
  return {
    expiresAt,
    emailSent,
    // Development only, and only when the email did not actually go out, so the
    // flow is testable end to end without inventing a mail server.
    devToken: !config.isProduction && !emailSent ? token : undefined,
  };
}

export async function verifyEmailToken(token: string): Promise<{ email: string }> {
  const row = await dbOne<{ id: string; user_id: string; expires_at: string; consumed_at: string | null }>(
    'SELECT id, user_id, expires_at, consumed_at FROM email_verification_tokens WHERE token_hash = $1',
    [sha256(token ?? '')],
  );
  if (!row || row.consumed_at) {
    throw ApiError.badRequest('This verification link is invalid or has already been used');
  }
  if (new Date(row.expires_at).getTime() < Date.now()) {
    throw ApiError.badRequest('This verification link has expired. Request a new one.');
  }
  const user = await dbOne<{ email: string }>('SELECT email FROM users WHERE id = $1', [row.user_id]);
  await dbQuery('UPDATE users SET email_verified_at = now(), updated_at = now() WHERE id = $1', [row.user_id]);
  await dbQuery('UPDATE email_verification_tokens SET consumed_at = now() WHERE id = $1', [row.id]);
  await dbQuery('DELETE FROM email_verification_tokens WHERE user_id = $1 AND consumed_at IS NULL', [row.user_id]);
  await recordSecurityEvent({ userId: row.user_id, type: 'email.verified', severity: 'info' });
  return { email: user?.email ?? '' };
}

/* ---------------------------------- MFA ----------------------------------- */

export async function beginMfaSetup(userId: string): Promise<{ secret: string; otpauthUri: string }> {
  const user = await dbOne<{ email: string; mfa_enabled: boolean }>('SELECT email, mfa_enabled FROM users WHERE id = $1', [userId]);
  if (!user) throw ApiError.notFound('Account not found');
  if (user.mfa_enabled) throw ApiError.conflict('Two-factor authentication is already enabled');
  const secret = generateTotpSecret();
  await dbQuery('UPDATE users SET mfa_secret_enc = $1, updated_at = now() WHERE id = $2', [encryptSecret(secret), userId]);
  const issuer = brandName((await dbOne<{ value: any }>("SELECT value FROM platform_settings WHERE key = 'general'"))?.value?.platformName);
  return { secret, otpauthUri: otpauthUri({ secret, account: user.email, issuer }) };
}

export async function enableMfa(userId: string, code: string): Promise<{ recoveryCodes: string[] }> {
  const row = await dbOne<{ mfa_secret_enc: string | null; mfa_enabled: boolean }>(
    'SELECT mfa_secret_enc, mfa_enabled FROM users WHERE id = $1',
    [userId],
  );
  if (!row?.mfa_secret_enc) throw ApiError.badRequest('Start two-factor setup before confirming a code');
  if (row.mfa_enabled) throw ApiError.conflict('Two-factor authentication is already enabled');
  let secret: string;
  try {
    secret = decryptSecret(row.mfa_secret_enc);
  } catch {
    throw ApiError.badRequest('Your two-factor setup expired. Start again.');
  }
  if (!verifyTotp(secret, code)) {
    throw ApiError.badRequest('That code is not valid. Check your authenticator app and try again.');
  }
  const recoveryCodes = Array.from({ length: 8 }, () => crypto.randomBytes(5).toString('hex').toUpperCase());
  const hashes = recoveryCodes.map((value) => sha256(normalizeRecoveryCode(value)));
  await dbQuery('UPDATE users SET mfa_enabled = true, mfa_recovery_hashes = $1::jsonb, updated_at = now() WHERE id = $2', [
    JSON.stringify(hashes),
    userId,
  ]);
  await recordSecurityEvent({ userId, type: 'mfa.enabled', severity: 'warning' });
  return { recoveryCodes };
}

export async function disableMfa(userId: string, password: string, code: string): Promise<void> {
  const row = await dbOne<{ password_hash: string; mfa_secret_enc: string | null; mfa_enabled: boolean }>(
    'SELECT password_hash, mfa_secret_enc, mfa_enabled FROM users WHERE id = $1',
    [userId],
  );
  if (!row?.mfa_enabled) throw ApiError.badRequest('Two-factor authentication is not enabled');
  if (!(await verifyPassword(password, row.password_hash))) throw ApiError.badRequest('Your password is incorrect');
  if (!(await checkMfaCode(userId, code))) throw ApiError.badRequest('That authentication code is not valid');
  await dbQuery(
    'UPDATE users SET mfa_enabled = false, mfa_secret_enc = NULL, mfa_recovery_hashes = $1::jsonb, updated_at = now() WHERE id = $2',
    [JSON.stringify([]), userId],
  );
  await recordSecurityEvent({ userId, type: 'mfa.disabled', severity: 'critical' });
}

function normalizeRecoveryCode(code: string): string {
  return (code ?? '').replace(/[^a-z0-9]/gi, '').toUpperCase();
}

/** Accepts a TOTP code or a one-time recovery code (which is then consumed). */
export async function checkMfaCode(userId: string, code: string): Promise<boolean> {
  const row = await dbOne<{ mfa_secret_enc: string | null; mfa_recovery_hashes: string[] }>(
    'SELECT mfa_secret_enc, mfa_recovery_hashes FROM users WHERE id = $1',
    [userId],
  );
  if (!row) return false;
  const normalized = normalizeRecoveryCode(code);
  if (row.mfa_recovery_hashes?.length) {
    const hash = sha256(normalized);
    const index = row.mfa_recovery_hashes.findIndex((value) => timingSafeEqualString(value, hash));
    if (index >= 0) {
      const remaining = row.mfa_recovery_hashes.filter((_, i) => i !== index);
      await dbQuery('UPDATE users SET mfa_recovery_hashes = $1::jsonb WHERE id = $2', [JSON.stringify(remaining), userId]);
      return true;
    }
  }
  if (!row.mfa_secret_enc) return false;
  try {
    return verifyTotp(decryptSecret(row.mfa_secret_enc), code);
  } catch {
    return false;
  }
}

export function issueMfaChallenge(userId: string): string {
  const payload = Buffer.from(
    JSON.stringify({ uid: userId, exp: Date.now() + MFA_CHALLENGE_TTL_SECONDS * 1000, typ: 'mfa' }),
  ).toString('base64url');
  const signature = crypto.createHmac('sha256', config.sessionSecret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

export function readMfaChallenge(token: string): { userId: string } {
  const [payload, signature] = (token ?? '').split('.');
  if (!payload || !signature) throw ApiError.unauthorized('This sign-in challenge is invalid');
  const expected = crypto.createHmac('sha256', config.sessionSecret).update(payload).digest('base64url');
  if (!timingSafeEqualString(signature, expected)) throw ApiError.unauthorized('This sign-in challenge is invalid');
  let parsed: { uid?: string; exp?: number; typ?: string };
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw ApiError.unauthorized('This sign-in challenge is invalid');
  }
  if (parsed.typ !== 'mfa' || !parsed.uid || !parsed.exp || parsed.exp < Date.now()) {
    throw ApiError.unauthorized('This sign-in challenge has expired. Sign in again.');
  }
  return { userId: parsed.uid };
}

/* ----------------------------- login protection --------------------------- */

export async function recordLoginAttempt(input: {
  email: string;
  userId?: string | null;
  ip: string | null;
  userAgent: string | null;
  success: boolean;
  reason?: string | null;
}): Promise<void> {
  try {
    await dbQuery(
      `INSERT INTO login_attempts (email, user_id, ip, user_agent, success, reason) VALUES ($1, $2, $3, $4, $5, $6)`,
      [input.email.toLowerCase(), input.userId ?? null, input.ip, input.userAgent, input.success, input.reason ?? null],
    );
  } catch (error) {
    logger.warn('failed to record login attempt', { error: (error as Error).message });
  }
}

/** Increments the failure counter and locks the account after repeated failures. */
export async function registerFailedLogin(userId: string): Promise<{ lockedUntil: string | null }> {
  const row = await dbOne<{ failed_login_count: number }>(
    `UPDATE users SET failed_login_count = failed_login_count + 1, updated_at = now()
     WHERE id = $1 RETURNING failed_login_count`,
    [userId],
  );
  const count = row?.failed_login_count ?? 1;
  if (count >= MAX_FAILED_LOGINS) {
    const lockedUntil = new Date(Date.now() + LOGIN_LOCK_MINUTES * 60_000).toISOString();
    await dbQuery('UPDATE users SET locked_until = $1 WHERE id = $2', [lockedUntil, userId]);
    await recordSecurityEvent({ userId, type: 'login.locked', severity: 'warning', metadata: { attempts: count } });
    return { lockedUntil };
  }
  return { lockedUntil: null };
}

export async function clearFailedLogins(userId: string, ip: string | null): Promise<void> {
  await dbQuery('UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_ip = $2 WHERE id = $1', [userId, ip]);
}

/**
 * A successful login from an address or browser this account has not used in its
 * recent history is flagged, never blocked. Surfaced in Security settings.
 */
export async function detectLoginAnomaly(userId: string, ip: string | null, userAgent: string | null): Promise<string | null> {
  const history = await dbQuery<{ ip: string | null; user_agent: string | null }>(
    `SELECT ip, user_agent FROM login_attempts
     WHERE user_id = $1 AND success = true ORDER BY created_at DESC LIMIT 20`,
    [userId],
  );
  if (!history.rows.length) return null;
  const agent = (userAgent ?? '').slice(0, 200);
  const knownIp = history.rows.some((row) => row.ip && row.ip === ip);
  const knownAgent = history.rows.some((row) => (row.user_agent ?? '').slice(0, 200) === agent);
  if (!knownAgent) return 'new_device';
  if (!knownIp) return 'new_location';
  return null;
}

export async function recordSecurityEvent(input: {
  userId: string | null;
  orgId?: string | null;
  type: string;
  severity?: 'info' | 'warning' | 'critical';
  metadata?: Record<string, unknown>;
  ip?: string | null;
}): Promise<void> {
  try {
    await dbQuery(
      `INSERT INTO security_events (user_id, org_id, type, severity, metadata, ip) VALUES ($1, $2, $3, $4, $5, $6)`,
      [input.userId, input.orgId ?? null, input.type, input.severity ?? 'info', JSON.stringify(input.metadata ?? {}), input.ip ?? null],
    );
  } catch (error) {
    logger.warn('failed to record security event', { error: (error as Error).message, type: input.type });
  }
}

/* -------------------------------- sessions -------------------------------- */

export interface SessionView {
  id: string;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  current: boolean;
  mfaVerified: boolean;
}

export async function listUserSessions(userId: string, currentSessionId: string | null): Promise<SessionView[]> {
  const { rows } = await dbQuery<any>(
    `SELECT id, ip, user_agent, created_at, last_seen_at, expires_at, mfa_verified FROM sessions
     WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
     ORDER BY last_seen_at DESC`,
    [userId],
  );
  return rows.map((row) => ({
    id: row.id,
    ip: row.ip,
    userAgent: row.user_agent,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
    current: row.id === currentSessionId,
    mfaVerified: Boolean(row.mfa_verified),
  }));
}

export async function revokeSession(userId: string, sessionId: string): Promise<void> {
  const { rowCount } = await dbQuery(
    'UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
    [sessionId, userId],
  );
  if (!rowCount) throw ApiError.notFound('Session not found');
  await recordSecurityEvent({ userId, type: 'session.revoked', severity: 'info', metadata: { sessionId } });
}

export async function revokeOtherSessions(userId: string, currentSessionId: string | null): Promise<number> {
  const { rowCount } = await dbQuery(
    `UPDATE sessions SET revoked_at = now()
     WHERE user_id = $1 AND revoked_at IS NULL AND id <> COALESCE($2, '00000000-0000-0000-0000-000000000000'::uuid)`,
    [userId, currentSessionId],
  );
  await recordSecurityEvent({ userId, type: 'session.revoked_others', severity: 'warning', metadata: { count: rowCount } });
  return rowCount;
}

export async function loginActivity(userId: string, limit = 30) {
  const attempts = await dbQuery<any>(
    `SELECT id, created_at, success, reason, ip, user_agent FROM login_attempts
     WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [userId, limit],
  );
  const events = await dbQuery<any>(
    `SELECT id, created_at, type, severity, metadata, ip FROM security_events
     WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [userId, limit],
  );
  return {
    attempts: attempts.rows,
    events: events.rows,
  };
}

/* ----------------------------- password reset ----------------------------- */

export async function createPasswordReset(email: string): Promise<{ devToken?: string }> {
  const clean = (email ?? '').trim().toLowerCase();
  const user = await dbOne<{ id: string; email: string; name: string; status: string }>(
    'SELECT id, email, name, status FROM users WHERE lower(email) = $1',
    [clean],
  );
  // Always behave the same for unknown addresses so accounts cannot be enumerated.
  if (!user || user.status !== 'active') return {};

  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + RESET_TTL_MINUTES * 60_000).toISOString();
  await dbQuery('UPDATE users SET password_reset_token = $1, password_reset_expires = $2 WHERE id = $3', [
    sha256(token),
    expiresAt,
    user.id,
  ]);

  const { configured, sendEmail } = await import('../lib/email.js');
  const link = `${config.appUrl.replace(/\/$/, '')}/reset-password?token=${encodeURIComponent(token)}`;
  let emailSent = false;
  if (configured) {
    const name = brandName((await dbOne<{ value: any }>("SELECT value FROM platform_settings WHERE key = 'general'"))?.value?.platformName);
    const result = await sendEmail({
      to: user.email,
      subject: `Reset your password · ${name}`,
      html: `<p>Hello ${user.name},</p><p>A password reset was requested for your account. This link expires in ${RESET_TTL_MINUTES} minutes.</p><p><a href="${link}" style="background:#111;color:#fff;padding:10px 18px;text-decoration:none;border-radius:6px;display:inline-block;">Reset password</a></p><p>If you did not request this, you can safely ignore this email — your password will not change.</p><p>— The ${name} team</p>`,
    });
    emailSent = (result as any)?.status === 'sent';
  }
  await recordSecurityEvent({ userId: user.id, type: 'password.reset_requested', severity: 'warning' });
  return { devToken: !config.isProduction && (!configured || !emailSent) ? token : undefined };
}

export async function validatePasswordReset(token: string): Promise<{ valid: boolean; email?: string }> {
  const row = await dbOne<{ user_id: string; expires_at: string }>(
    'SELECT user_id, password_reset_expires AS expires_at FROM users WHERE password_reset_token = $1',
    [sha256(token ?? '')],
  );
  if (!row || new Date(row.expires_at).getTime() < Date.now()) return { valid: false };
  return { valid: true };
}

export async function consumePasswordReset(token: string, newPassword: string): Promise<{ email: string }> {
  if (newPassword.length < 8) throw ApiError.badRequest('Password must be at least 8 characters');
  const row = await dbOne<{ id: string; email: string; expires_at: string }>(
    'SELECT id, email, password_reset_expires AS expires_at FROM users WHERE password_reset_token = $1',
    [sha256(token ?? '')],
  );
  if (!row || new Date(row.expires_at).getTime() < Date.now()) {
    throw ApiError.badRequest('This reset link is invalid or has expired. Request a new one.');
  }
  const passwordHash = await hashPassword(newPassword);
  await dbQuery(
    'UPDATE users SET password_hash = $1, password_reset_token = NULL, password_reset_expires = NULL, failed_login_count = 0, locked_until = NULL, updated_at = now() WHERE id = $2',
    [passwordHash, row.id],
  );
  await dbQuery('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [row.id]);
  await recordSecurityEvent({ userId: row.id, type: 'password.reset_completed', severity: 'warning' });
  return { email: row.email };
}
