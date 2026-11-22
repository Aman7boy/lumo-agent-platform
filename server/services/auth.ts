import { dbOne, dbQuery, withTransaction } from '../db/index.js';
import { config } from '../config.js';
import { ApiError } from '../lib/errors.js';
import { hashPassword, randomToken, sha256, verifyPassword } from '../lib/crypto.js';
import { logger } from '../lib/logger.js';
import { brandName } from '../../shared/brand.js';

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  is_platform_admin: boolean;
  status: string;
  created_at: string;
}

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  isPlatformAdmin: boolean;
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
    throw ApiError.forbidden('Sign-ups are currently disabled on this platform');
  }

  const existing = await dbOne<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
  if (existing) throw ApiError.conflict('An account with that email already exists');

  const passwordHash = await hashPassword(input.password);
  return withTransaction(async (q) => {
    const { rows } = await q.query<UserRow>(
      `INSERT INTO users (email, password_hash, name) VALUES ($1, $2, $3) RETURNING *`,
      [email, passwordHash, input.name.trim()],
    );
    const user = rows[0]!;
    // First registered account becomes the platform administrator.
    const { rows: countRows } = await q.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM users');
    if ((countRows[0]?.count ?? 0) === 1) {
      await q.query('UPDATE users SET is_platform_admin = true WHERE id = $1', [user.id]);
      user.is_platform_admin = true;
    }
    // Send verification email (fire-and-forget; verification failure does not block signup)
    void sendVerificationEmail(email, user.name ?? undefined);
    return user;
  });
}

export async function authenticate(email: string, password: string): Promise<UserRow> {
  const user = await dbOne<UserRow>('SELECT * FROM users WHERE email = $1', [email.trim().toLowerCase()]);
  if (!user) {
    // Constant-ish work to avoid user enumeration through timing.
    await verifyPassword(password, 'scrypt$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA');
    throw ApiError.unauthorized('Invalid email or password');
  }
  const valid = await verifyPassword(password, user.password_hash);
  if (!valid) throw ApiError.unauthorized('Invalid email or password');
  if (user.status !== 'active') throw ApiError.forbidden('This account has been suspended');
  return user;
}

export async function createSession(userId: string, ip: string | null, userAgent: string | null): Promise<string> {
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + config.sessionTtlDays * 24 * 60 * 60 * 1000);
  await dbQuery(
    `INSERT INTO sessions (user_id, token_hash, ip, user_agent, expires_at) VALUES ($1, $2, $3, $4, $5)`,
    [userId, sha256(token), ip, userAgent, expiresAt.toISOString()],
  );
  await dbQuery('UPDATE users SET last_login_at = now() WHERE id = $1', [userId]);
  return token;
}

export async function resolveSession(token: string): Promise<{ user: SessionUser; sessionId: string } | null> {
  const row = await dbOne<{
    session_id: string;
    user_id: string;
    email: string;
    name: string;
    is_platform_admin: boolean;
    status: string;
  }>(
    `SELECT s.id AS session_id, u.id AS user_id, u.email, u.name, u.is_platform_admin, u.status
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [sha256(token)],
  );
  if (!row) return null;
  if (row.status !== 'active') return null;
  return {
    sessionId: row.session_id,
    user: {
      id: row.user_id,
      email: row.email,
      name: row.name,
      isPlatformAdmin: row.is_platform_admin,
      status: row.status,
    },
  };
}

export async function destroySession(token: string): Promise<void> {
  await dbQuery('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
}

export async function purgeExpiredSessions(): Promise<number> {
  const { rowCount } = await dbQuery('DELETE FROM sessions WHERE expires_at < now()');
  return rowCount;
}

export async function sendVerificationEmail(to: string, name: string | undefined): Promise<void> {
  const { configured, sendEmail } = await import('../lib/email.js');
  if (!configured) {
    // Not configured: do not block signup; the UI will show 'not configured' state.
    return;
  }
  const platformName = brandName((await getPlatformSettings()).platformName as string);
  await sendEmail({
    to,
    subject: `Verify your email · ${platformName}`,
    html: `<p>Hello ${name ?? ''},</p><p>Please click the button below to verify your email address.</p><p><a href="${process.env.APP_URL}/auth/verify-email?token=PLACEHOLDER" style="background:#000;color:#fff;padding:10px 20px;text-decoration:none;border-radius:4px;display:inline-block;">Verify email</a></p><p>Or copy this link: ${process.env.APP_URL}/auth/verify-email?token=PLACEHOLDER</p><p>— The ${platformName} team</p>`,
  });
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
  };
}

export async function forgotPassword(email: string): Promise<void> {
  const { configured, sendEmail } = await import('../lib/email.js');
  if (!configured) {
    // Not configured: log but do not block the user.
    logger.warn('email provider not configured; forgot password skipped');
    return;
  }
  const platformName = brandName((await getPlatformSettings()).platformName as string);
  await sendEmail({
    to: email,
    subject: `Password reset request · ${platformName}`,
    html: `<p>You are receiving this email because a password reset was requested for your ${platformName} account.</p><p>Click the link below to set a new password:</p><p><a href="${process.env.APP_URL}/auth/reset-password?token=PLACEHOLDER" style="background:#000;color:#fff;padding:10px 20px;text-decoration:none;border-radius:4px;display:inline-block;">Reset password</a></p><p>If you did not request this, ignore this email.</p><p>— The ${platformName} team</p>`,
  });
}

export async function resetPassword(token: string, newPassword: string): Promise<void> {
  const { configured } = await import('../lib/email.js');
  if (!configured) {
    logger.warn('email provider not configured; reset password skipped');
    return;
  }
  const hashedToken = (await import('../lib/crypto.js')).sha256(token);
  await dbQuery('UPDATE users SET password_hash = $1 WHERE password_reset_token = $2 AND password_reset_expires > now()', [await hashPassword(newPassword), token]);
}

export async function setPlatformSetting(key: string, value: Record<string, unknown>): Promise<void> {
  await dbQuery(
    `INSERT INTO platform_settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, JSON.stringify(value)],
  );
  logger.info('platform setting updated', { key });
}