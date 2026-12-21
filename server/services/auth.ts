import { dbOne, dbQuery, withTransaction } from '../db/index.js';
import { config } from '../config.js';
import { ApiError } from '../lib/errors.js';
import { hashPassword, randomToken, sha256, verifyPassword } from '../lib/crypto.js';
import { logger } from '../lib/logger.js';
import { brandName } from '../../shared/brand.js';
import { recordAudit } from '../lib/audit.js';
import {
  clearFailedLogins,
  consumePasswordReset,
  createEmailVerification,
  createPasswordReset,
  detectLoginAnomaly,
  getSecurityPolicy,
  LOGIN_LOCK_MINUTES,
  recordLoginAttempt,
  recordSecurityEvent,
  registerFailedLogin,
  validatePasswordReset,
} from './security.js';

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  is_platform_admin: boolean;
  is_platform_owner: boolean;
  email_verified_at: string | null;
  mfa_enabled: boolean;
  status: string;
  failed_login_count: number;
  locked_until: string | null;
  created_at: string;
}

export interface ResolvedSession {
  user: SessionUser;
  sessionId: string;
  /** ISO time the session token was issued (created_at). */
  createdAt: string;
  /** ISO time the session token expires. */
  expiresAt: string;
  /** Seconds since issue, for age logging. */
  tokenAgeSeconds: number;
  /** True when the server slid expiry forward during this resolve. */
  renewed: boolean;
}

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  isPlatformAdmin: boolean;
  isPlatformOwner: boolean;
  emailVerified: boolean;
  mfaEnabled: boolean;
  status: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function registerUser(input: {
  email: string;
  password: string;
  name: string;
}): Promise<UserRow> {
  const email = input.email.trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw ApiError.badRequest('Enter a valid email address');
  if (input.password.length < 8) throw ApiError.badRequest('Password must be at least 8 characters');
  if (input.name.trim().length < 2) throw ApiError.badRequest('Name must be at least 2 characters');

  const settings = await getPlatformSettings();
  if (settings.signupEnabled === false) {
    throw ApiError.forbidden('Sign-ups are currently disabled on this platform.', 'signup_disabled');
  }

  const existing = await dbOne<{ id: string }>('SELECT id FROM users WHERE lower(email) = $1', [email]);
  if (existing) throw ApiError.conflict('An account with that email already exists');

  const passwordHash = await hashPassword(input.password);
  // Public registration NEVER grants platform privileges, even when the email
  // matches PLATFORM_OWNER_EMAIL. Owner status is conferred exclusively by the
  // explicit, server-side bootstrap procedure (CLI or one-time setup), never
  // by a signup payload, header, URL or browser state.
  const user = await withTransaction(async (q) => {
    const { rows } = await q.query<UserRow>(
      `INSERT INTO users (email, password_hash, name, is_platform_admin, is_platform_owner)
       VALUES ($1, $2, $3, false, false) RETURNING *`,
      [email, passwordHash, input.name.trim()],
    );
    return rows[0]!;
  });

  // Every new account starts unverified and with no platform privileges. An
  // administrator is only ever created by the explicit owner bootstrap.
  await createEmailVerification({ id: user.id, email, name: user.name }).catch((error) =>
    logger.warn('verification email could not be sent', { error: (error as Error).message }),
  );
  await recordSecurityEvent({ userId: user.id, type: 'account.created', severity: 'info' });
  return user;
}

/**
 * Verifies credentials, enforcing lockout after repeated failures. Returns the
 * user row (which still needs an MFA step when `mfa_enabled` is true).
 */
export async function authenticate(
  email: string,
  password: string,
  context: { ip?: string | null; userAgent?: string | null } = {},
): Promise<UserRow> {
  const cleanEmail = email.trim().toLowerCase();
  const user = await dbOne<UserRow>('SELECT * FROM users WHERE lower(email) = $1', [cleanEmail]);
  if (!user) {
    // Constant-ish work to avoid user enumeration through timing.
    await verifyPassword(password, 'scrypt$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA');
    await recordLoginAttempt({ email: cleanEmail, ip: context.ip ?? null, userAgent: context.userAgent ?? null, success: false, reason: 'unknown_account' });
    throw ApiError.unauthorized('Invalid email or password');
  }

  if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
    await recordLoginAttempt({ email: cleanEmail, userId: user.id, ip: context.ip ?? null, userAgent: context.userAgent ?? null, success: false, reason: 'locked' });
    throw new ApiError(
      429,
      `Too many failed sign-in attempts. Try again in ${LOGIN_LOCK_MINUTES} minutes or reset your password.`,
      'account_locked',
    );
  }

  const valid = await verifyPassword(password, user.password_hash);
  if (!valid) {
    await recordLoginAttempt({ email: cleanEmail, userId: user.id, ip: context.ip ?? null, userAgent: context.userAgent ?? null, success: false, reason: 'bad_password' });
    const { lockedUntil } = await registerFailedLogin(user.id);
    if (lockedUntil) {
      throw new ApiError(
        429,
        `Too many failed sign-in attempts. This account is locked for ${LOGIN_LOCK_MINUTES} minutes.`,
        'account_locked',
      );
    }
    throw ApiError.unauthorized('Invalid email or password');
  }
  if (user.status !== 'active') {
    await recordLoginAttempt({ email: cleanEmail, userId: user.id, ip: context.ip ?? null, userAgent: context.userAgent ?? null, success: false, reason: 'suspended' });
    throw ApiError.forbidden('This account has been suspended.', 'account_suspended');
  }
  return user;
}

/** Runs after a successful credential (and MFA) check. */
export async function completeLogin(
  user: UserRow,
  context: { ip?: string | null; userAgent?: string | null },
): Promise<void> {
  await clearFailedLogins(user.id, context.ip ?? null);
  await recordLoginAttempt({
    email: user.email,
    userId: user.id,
    ip: context.ip ?? null,
    userAgent: context.userAgent ?? null,
    success: true,
  });
  const anomaly = await detectLoginAnomaly(user.id, context.ip ?? null, context.userAgent ?? null);
  if (anomaly) {
    await recordSecurityEvent({
      userId: user.id,
      type: `login.${anomaly}`,
      severity: 'warning',
      metadata: { userAgent: (context.userAgent ?? '').slice(0, 200) },
      ip: context.ip ?? null,
    });
  }
}

export async function createSession(
  userId: string,
  ip: string | null,
  userAgent: string | null,
  options: { mfaVerified?: boolean } = {},
): Promise<string> {
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + config.sessionTtlDays * 24 * 60 * 60 * 1000);
  await dbQuery(
    `INSERT INTO sessions (user_id, token_hash, ip, user_agent, expires_at, mfa_verified) VALUES ($1, $2, $3, $4, $5, $6)`,
    [userId, sha256(token), ip, userAgent, expiresAt.toISOString(), Boolean(options.mfaVerified)],
  );
  await dbQuery('UPDATE users SET last_login_at = now() WHERE id = $1', [userId]);
  return token;
}

export async function resolveSession(token: string): Promise<ResolvedSession | null> {
  const row = await dbOne<{
    session_id: string;
    user_id: string;
    created_at: string;
    expires_at: string;
    email: string;
    name: string;
    is_platform_admin: boolean;
    is_platform_owner: boolean;
    email_verified_at: string | null;
    mfa_enabled: boolean;
    status: string;
  }>(
    `SELECT s.id AS session_id, u.id AS user_id, s.created_at, s.expires_at, u.email, u.name, u.is_platform_admin, u.is_platform_owner,
            u.email_verified_at, u.mfa_enabled, u.status, s.last_seen_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND s.revoked_at IS NULL`,
    [sha256(token)],
  );
  if (!row) return null;
  if (row.status !== 'active') return null;
  // Sliding renewal (the opaque-cookie equivalent of automatic refresh):
  // a live session that is past half its life gets a fresh full TTL, so an
  // active user never hits a hard expiry mid-work. The token value is
  // unchanged; only expires_at moves. This is the correct model for this
  // stack — there is no short JWT to refresh and no refresh-token rotation.
  const now = Date.now();
  const createdMs = new Date(row.created_at).getTime();
  const expiresMs = new Date(row.expires_at).getTime();
  const ttlMs = config.sessionTtlDays * 24 * 60 * 60 * 1000;
  let renewed = false;
  if (expiresMs - now < ttlMs / 2 && createdMs > 0) {
    const fresh = new Date(now + ttlMs).toISOString();
    void dbQuery('UPDATE sessions SET expires_at = $1 WHERE id = $2', [fresh, row.session_id]).catch(() => {});
    renewed = true;
  }
  // Cheap liveness stamp so session lists show real activity. Only writes when
  // the previous stamp is old, keeping the hot path read-mostly.
  void dbQuery(
    `UPDATE sessions SET last_seen_at = now() WHERE id = $1 AND last_seen_at < now() - interval '5 minutes'`,
    [row.session_id],
  ).catch(() => {});
  return {
    sessionId: row.session_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    tokenAgeSeconds: Math.max(0, Math.floor((now - createdMs) / 1000)),
    renewed,
    user: {
      id: row.user_id,
      email: row.email,
      name: row.name,
      isPlatformAdmin: row.is_platform_admin,
      isPlatformOwner: row.is_platform_owner,
      emailVerified: Boolean(row.email_verified_at),
      mfaEnabled: row.mfa_enabled,
      status: row.status,
    },
  };
}

export async function destroySession(token: string): Promise<void> {
  await dbQuery('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1', [sha256(token)]);
}

export async function purgeExpiredSessions(): Promise<number> {
  const { rowCount } = await dbQuery('DELETE FROM sessions WHERE expires_at < now() OR revoked_at IS NOT NULL');
  return rowCount;
}

/** Backwards-compatible helper used by older call sites. */
export async function sendVerificationEmail(to: string, name: string | undefined): Promise<void> {
  const user = await dbOne<{ id: string; email: string }>('SELECT id, email FROM users WHERE lower(email) = $1', [to.toLowerCase()]);
  if (!user) return;
  await createEmailVerification({ id: user.id, email: user.email, name });
}

export async function getEmailProviderStatus() {
  const { configured } = await import('../lib/email.js');
  return configured ? 'configured' : 'not configured';
}

export async function getPlatformSettings(): Promise<Record<string, any>> {
  const rows = await dbQuery<{ key: string; value: Record<string, any> }>('SELECT key, value FROM platform_settings');
  const out: Record<string, any> = {};
  for (const row of rows.rows) out[row.key] = row.value;
  const general = out.general ?? {};
  return {
    signupEnabled: general.signupEnabled !== false,
    defaultPlan: general.defaultPlan ?? 'free',
    supportEmail: general.supportEmail ?? null,
    // Platform identity only. Never sourced from a workspace, company or agent name.
    platformName: brandName(general.platformName),
    billing: out.billing ?? { paymentProvider: 'none', configured: false },
    security: {
      requireEmailVerification: Boolean(out.security?.requireEmailVerification),
    },
  };
}

export async function forgotPassword(email: string): Promise<void> {
  await createPasswordReset(email);
}

export async function resetPassword(token: string, newPassword: string): Promise<void> {
  await consumePasswordReset(token, newPassword);
}

export { validatePasswordReset, getSecurityPolicy };

export async function setPlatformSetting(key: string, value: Record<string, unknown>): Promise<void> {
  await dbQuery(
    `INSERT INTO platform_settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, JSON.stringify(value)],
  );
  logger.info('platform setting updated', { key });
}
