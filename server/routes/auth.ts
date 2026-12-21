import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { dbOne, dbQuery } from '../db/index.js';
import { parseCookies, serializeCookie } from '../lib/cookies.js';
import { csrfTokenForSession } from '../lib/crypto.js';
import { ApiError, asyncHandler } from '../lib/errors.js';
import { authRateLimit } from '../lib/rate-limit.js';
import { permissionsFor } from '../lib/rbac.js';
import { requireAuth } from '../middleware/auth.js';
import {
  authenticate,
  completeLogin,
  createSession,
  destroySession,
  getPlatformSettings,
  registerUser,
  getEmailProviderStatus,
  setPlatformSetting,
  validatePasswordReset,
} from '../services/auth.js';
import {
  beginMfaSetup,
  checkMfaCode,
  createEmailVerification,
  createPasswordReset,
  consumePasswordReset,
  disableMfa,
  enableMfa,
  getSecurityPolicy,
  issueMfaChallenge,
  listUserSessions,
  loginActivity,
  readMfaChallenge,
  recordSecurityEvent,
  revokeOtherSessions,
  revokeSession,
  verifyEmailToken,
} from '../services/security.js';
import { acceptInvitation, createOrganization, listMemberships } from '../services/organizations.js';
import { bootstrapPlatformOwner } from '../services/security.js';

export const authRouter = Router();

export function setSessionCookies(res: import('express').Response, token: string, csrf: string) {
  const maxAge = config.sessionTtlDays * 24 * 60 * 60;
  const sameSite = config.getCookieSameSite();
  const secure = config.getCookieSecure();
  res.append(
    'Set-Cookie',
    serializeCookie(config.cookieName, token, { maxAge, httpOnly: true, secure, sameSite: sameSite as 'Lax' | 'None' }),
  );
  // Keep setting the readable CSRF cookie for backward compatibility (older
  // clients read it from document.cookie), but the server no longer compares
  // against it: the token is derived from the session token, so a dropped
  // cookie cannot break mutations.
  res.append(
    'Set-Cookie',
    serializeCookie(config.csrfCookieName, csrf, { maxAge, httpOnly: false, secure, sameSite: sameSite as 'Lax' | 'None' }),
  );
}

function clearSessionCookies(res: import('express').Response) {
  res.append('Set-Cookie', serializeCookie(config.cookieName, '', { maxAge: 0, httpOnly: true }));
  res.append('Set-Cookie', serializeCookie(config.csrfCookieName, '', { maxAge: 0, httpOnly: false }));
}

function userPayload(user: {
  id: string;
  email: string;
  name: string;
  is_platform_admin: boolean;
  is_platform_owner?: boolean;
  email_verified_at?: string | null;
  mfa_enabled?: boolean;
}) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    isPlatformAdmin: user.is_platform_admin,
    isPlatformOwner: Boolean(user.is_platform_owner),
    emailVerified: Boolean(user.email_verified_at),
    mfaEnabled: Boolean(user.mfa_enabled),
  };
}

async function issueSessionFor(user: Parameters<typeof completeLogin>[0], req: import('express').Request, res: import('express').Response, mfaVerified: boolean) {
  await completeLogin(user, { ip: req.ip ?? null, userAgent: req.headers['user-agent'] ?? null });
  const token = await createSession(user.id, req.ip ?? null, req.headers['user-agent'] ?? null, { mfaVerified });
  const csrf = csrfTokenForSession(token);
  setSessionCookies(res, token, csrf);
  const workspaces = await listMemberships(user.id);
  return {
    user: userPayload(user),
    workspaces,
    currentOrgId: workspaces[0]?.id ?? null,
    csrfToken: csrf,
  };
}

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
  name: z.string().min(2).max(120),
  workspaceName: z.string().min(2).max(80).optional(),
});

authRouter.post(
  '/register',
  authRateLimit,
  asyncHandler(async (req, res) => {
    const input = registerSchema.parse(req.body);
    const user = await registerUser(input);
    let organization: { id: string; slug: string } | null = null;
    if (input.workspaceName) {
      organization = await createOrganization(user.id, input.workspaceName);
    }
    const token = await createSession(user.id, req.ip ?? null, req.headers['user-agent'] ?? null);
    const csrf = csrfTokenForSession(token);
    setSessionCookies(res, token, csrf);
    const workspaces = await listMemberships(user.id);
    res.status(201).json({
      user: userPayload(user),
      workspaces,
      currentOrgId: organization?.id ?? workspaces[0]?.id ?? null,
      csrfToken: csrf,
    });
  }),
);

// Development/test-only owner bootstrap. Disabled in production (config.devBootstrap is
// false when NODE_ENV=production), so no public endpoint can claim owner status
// in a real deployment. Requires the caller's email to match PLATFORM_OWNER_EMAIL
// when that is configured.
if (config.devBootstrap) {
  authRouter.post(
    '/dev/bootstrap-owner',
    requireAuth,
    authRateLimit,
    asyncHandler(async (req, res) => {
      const user = req.auth!.user!;
      if (config.platformOwnerEmail && user.email.toLowerCase() !== config.platformOwnerEmail) {
        throw ApiError.forbidden('This account is not the configured platform owner.', 'platform_owner_required');
      }
      const input = z
        .object({ password: z.string().min(8).max(200).optional(), name: z.string().min(1).max(120).optional() })
        .parse(req.body ?? {});
      try {
        const promoted = await bootstrapPlatformOwner(user.email, input.password, input.name);
        if (promoted.alreadyConfigured) {
          res.status(409).json({ error: 'Platform owner bootstrap has already been completed and cannot be reused', code: 'bootstrap_completed' });
          return;
        }
        res.json({ ok: true, user: promoted });
      } catch (error) {
        const message = (error as Error).message;
        if (/already been completed|already exists/i.test(message)) {
          res.status(409).json({ error: message, code: 'bootstrap_completed' });
          return;
        }
        throw error;
      }
    }),
  );
}

const loginSchema = z.object({ email: z.string().email(), password: z.string().min(1) });

authRouter.post(
  '/login',
  authRateLimit,
  asyncHandler(async (req, res) => {
    const input = loginSchema.parse(req.body);
    const user = await authenticate(input.email, input.password, {
      ip: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
    });
    if (user.mfa_enabled) {
      // Credentials are correct but the second factor is still required.
      res.json({ mfaRequired: true, challengeToken: issueMfaChallenge(user.id) });
      return;
    }
    res.json(await issueSessionFor(user, req, res, false));
  }),
);

authRouter.post(
  '/mfa/challenge',
  authRateLimit,
  asyncHandler(async (req, res) => {
    const input = z.object({ challengeToken: z.string().min(10), code: z.string().min(4).max(200) }).parse(req.body);
    const { userId } = readMfaChallenge(input.challengeToken);
    const user = await dbOne<Parameters<typeof completeLogin>[0] & { mfa_enabled: boolean }>(
      'SELECT * FROM users WHERE id = $1',
      [userId],
    );
    if (!user || !user.mfa_enabled) throw ApiError.unauthorized('This sign-in challenge is no longer valid');
    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      throw new ApiError(429, 'Too many failed attempts. Try again shortly.', 'account_locked');
    }
    if (!(await checkMfaCode(user.id, input.code))) {
      const { registerFailedLogin } = await import('../services/security.js');
      await registerFailedLogin(user.id);
      throw ApiError.unauthorized('That authentication code is not valid');
    }
    res.json(await issueSessionFor(user, req, res, true));
  }),
);

authRouter.post(
  '/logout',
  asyncHandler(async (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[config.cookieName];
    if (token) await destroySession(token);
    clearSessionCookies(res);
    res.json({ ok: true });
  }),
);

authRouter.get(
  '/me',
  asyncHandler(async (req, res) => {
    const settings = await getPlatformSettings();
    const policy = await getSecurityPolicy();
    const cookies = parseCookies(req.headers.cookie);
    // The token is derived from the session, so it is always available while
    // signed in — even if the `nexus_csrf` cookie was dropped by the browser.
    let csrf: string | null = null;
    if (req.auth?.user) {
      const sessionToken = cookies[config.cookieName];
      csrf = sessionToken ? csrfTokenForSession(sessionToken) : null;
    }
    if (!req.auth?.user) {
      res.json({
        user: null,
        workspaces: [],
        currentOrg: null,
        csrfToken: csrf,
        platform: { name: settings.platformName, signupEnabled: settings.signupEnabled, requireEmailVerification: policy.requireEmailVerification },
      });
      return;
    }
    const workspaces = await listMemberships(req.auth.user.id);
    const currentOrgId = req.auth.orgId ?? workspaces[0]?.id ?? null;
    let currentOrg: Record<string, unknown> | null = null;
    if (currentOrgId) {
      const row = await dbOne(
        `SELECT o.id, o.name, o.slug, o.plan_id, o.status, o.created_at, p.name AS plan_name
         FROM organizations o JOIN plans p ON p.id = o.plan_id WHERE o.id = $1`,
        [currentOrgId],
      );
      if (row) currentOrg = { ...row, role: req.auth.role };
    }
    res.json({
      user: req.auth.user,
      workspaces,
      currentOrg,
      role: req.auth.role,
      permissions: permissionsFor(req.auth.role),
      csrfToken: csrf,
      platform: {
        name: settings.platformName,
        signupEnabled: settings.signupEnabled,
        billingConfigured: Boolean(settings.billing?.configured),
        paymentProvider: settings.billing?.paymentProvider ?? 'none',
        requireEmailVerification: policy.requireEmailVerification,
        emailConfigured: Boolean((await import('../lib/email.js')).configured),
      },
    });
  }),
);

authRouter.patch(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const input = z.object({ name: z.string().min(2).max(120) }).parse(req.body);
    const row = await dbOne<{ id: string; email: string; name: string; is_platform_admin: boolean }>(
      'UPDATE users SET name = $1, updated_at = now() WHERE id = $2 RETURNING id, email, name, is_platform_admin',
      [input.name.trim(), req.auth.user!.id],
    );
    res.json({ user: { id: row!.id, email: row!.email, name: row!.name, isPlatformAdmin: row!.is_platform_admin } });
  }),
);

authRouter.post(
  '/me/password',
  requireAuth,
  asyncHandler(async (req, res) => {
    const input = z
      .object({ currentPassword: z.string().min(1), newPassword: z.string().min(8).max(200) })
      .parse(req.body);
    const { verifyPassword, hashPassword } = await import('../lib/crypto.js');
    const user = await dbOne<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [
      req.auth.user!.id,
    ]);
    if (!user || !(await verifyPassword(input.currentPassword, user.password_hash))) {
      throw ApiError.badRequest('Current password is incorrect');
    }
    await dbQuery('UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2', [
      await hashPassword(input.newPassword),
      req.auth.user!.id,
    ]);
    await dbQuery('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [req.auth.user!.id]);
    await recordSecurityEvent({ userId: req.auth.user!.id, type: 'password.changed', severity: 'warning' });
    clearSessionCookies(res);
    res.json({ ok: true, message: 'Password updated. Please sign in again.' });
  }),
);

/* --------------------------- email verification --------------------------- */

authRouter.post(
  '/verify-email',
  authRateLimit,
  asyncHandler(async (req, res) => {
    const input = z.object({ token: z.string().min(10) }).parse(req.body);
    const result = await verifyEmailToken(input.token);
    res.json({ ok: true, email: result.email });
  }),
);

authRouter.post(
  '/verify-email/resend',
  requireAuth,
  authRateLimit,
  asyncHandler(async (req, res) => {
    const user = await dbOne<{ id: string; email: string; name: string; email_verified_at: string | null }>(
      'SELECT id, email, name, email_verified_at FROM users WHERE id = $1',
      [req.auth.user!.id],
    );
    if (!user) throw ApiError.notFound('Account not found');
    if (user.email_verified_at) {
      res.json({ ok: true, alreadyVerified: true });
      return;
    }
    const result = await createEmailVerification(user);
    res.json({ ok: true, emailSent: result.emailSent, expiresAt: result.expiresAt, devToken: result.devToken });
  }),
);

/* --------------------------------- MFA ------------------------------------ */

authRouter.get(
  '/mfa',
  requireAuth,
  asyncHandler(async (req, res) => {
    const row = await dbOne<{ mfa_enabled: boolean; mfa_recovery_hashes: string[] }>(
      'SELECT mfa_enabled, mfa_recovery_hashes FROM users WHERE id = $1',
      [req.auth.user!.id],
    );
    res.json({ enabled: Boolean(row?.mfa_enabled), recoveryCodesRemaining: row?.mfa_recovery_hashes?.length ?? 0 });
  }),
);

authRouter.post(
  '/mfa/setup',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json(await beginMfaSetup(req.auth.user!.id));
  }),
);

authRouter.post(
  '/mfa/enable',
  requireAuth,
  asyncHandler(async (req, res) => {
    const input = z.object({ code: z.string().min(6).max(10) }).parse(req.body);
    const result = await enableMfa(req.auth.user!.id, input.code);
    res.json({ ok: true, recoveryCodes: result.recoveryCodes });
  }),
);

authRouter.post(
  '/mfa/disable',
  requireAuth,
  asyncHandler(async (req, res) => {
    const input = z.object({ password: z.string().min(1), code: z.string().min(6).max(200) }).parse(req.body);
    await disableMfa(req.auth.user!.id, input.password, input.code);
    res.json({ ok: true });
  }),
);

/* ------------------------------- sessions --------------------------------- */

authRouter.get(
  '/sessions',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json({ sessions: await listUserSessions(req.auth.user!.id, req.auth.sessionId) });
  }),
);

authRouter.delete(
  '/sessions/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    await revokeSession(req.auth.user!.id, req.params.id);
    res.json({ ok: true });
  }),
);

authRouter.post(
  '/sessions/revoke-others',
  requireAuth,
  asyncHandler(async (req, res) => {
    const revoked = await revokeOtherSessions(req.auth.user!.id, req.auth.sessionId);
    res.json({ ok: true, revoked });
  }),
);

authRouter.get(
  '/login-activity',
  requireAuth,
  asyncHandler(async (req, res) => {
    const limit = Math.min(Number(req.query.limit ?? 30) || 30, 100);
    res.json(await loginActivity(req.auth.user!.id, limit));
  }),
);

/* ----------------------------- password reset ----------------------------- */

authRouter.post(
  '/me/forgot-password',
  authRateLimit,
  asyncHandler(async (req, res) => {
    const input = z.string().email().parse(req.body.email);
    const result = await createPasswordReset(input);
    res.json({
      ok: true,
      message: 'If an account with that email exists, a password reset link has been sent.',
      devToken: result.devToken,
    });
  }),
);

authRouter.get(
  '/me/reset-password/validate',
  asyncHandler(async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    res.json(await validatePasswordReset(token));
  }),
);

authRouter.post(
  '/me/reset-password',
  authRateLimit,
  asyncHandler(async (req, res) => {
    const input = z.object({ token: z.string(), newPassword: z.string().min(8).max(200) }).parse(req.body);
    await consumePasswordReset(input.token, input.newPassword);
    res.json({ ok: true, message: 'Password has been reset. Please sign in.' });
  }),
);

/* ---------------------------- platform settings --------------------------- */

authRouter.get(
  '/email-status',
  requireAuth,
  asyncHandler(async (_req, res) => {
    res.json({ status: await getEmailProviderStatus() });
  }),
);

export const invitationRouter = Router();

invitationRouter.get(
  '/:token',
  authRateLimit,
  asyncHandler(async (req, res) => {
    const row = await dbQuery<{ email: string; role: string; expires_at: string; accepted_at: string | null; org_name: string }>(
      `SELECT i.email, i.role, i.expires_at, i.accepted_at, o.name AS org_name
       FROM invitations i JOIN organizations o ON o.id = i.org_id WHERE i.token_hash = $1`,
      [(await import('../lib/crypto.js')).sha256(req.params.token)],
    );
    const invite = row.rows[0];
    if (!invite) throw ApiError.notFound('This invitation is not valid');
    res.json({
      email: invite.email,
      role: invite.role,
      orgName: invite.org_name,
      expiresAt: invite.expires_at,
      accepted: Boolean(invite.accepted_at),
    });
  }),
);

invitationRouter.post(
  '/:token/accept',
  requireAuth,
  asyncHandler(async (req, res) => {
    const org = await acceptInvitation(req.params.token, req.auth.user!.id, req.auth.user!.email);
    res.json({ organization: org });
  }),
);

export { setPlatformSetting };
