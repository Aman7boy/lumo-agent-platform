import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { dbOne, dbQuery } from '../db/index.js';
import { parseCookies, serializeCookie } from '../lib/cookies.js';
import { randomToken } from '../lib/crypto.js';
import { ApiError, asyncHandler } from '../lib/errors.js';
import { authRateLimit } from '../lib/rate-limit.js';
import { permissionsFor } from '../lib/rbac.js';
import { requireAuth } from '../middleware/auth.js';
import {
  authenticate,
  createSession,
  destroySession,
  getPlatformSettings,
  registerUser,
  forgotPassword,
  resetPassword,
  getEmailProviderStatus,
} from '../services/auth.js';
import { acceptInvitation, createOrganization, listMemberships } from '../services/organizations.js';

export const authRouter = Router();

export function setSessionCookies(res: import('express').Response, token: string, csrf: string) {
  const maxAge = config.sessionTtlDays * 24 * 60 * 60;
  const sameSite = config.getCookieSameSite();
  const secure = config.getCookieSecure();
  res.append(
    'Set-Cookie',
    serializeCookie(config.cookieName, token, { maxAge, httpOnly: true, secure, sameSite: sameSite as 'Lax' | 'None' }),
  );
  res.append(
    'Set-Cookie',
    serializeCookie(config.csrfCookieName, csrf, { maxAge, httpOnly: false, secure, sameSite: sameSite as 'Lax' | 'None' }),
  );
}

function clearSessionCookies(res: import('express').Response) {
  res.append('Set-Cookie', serializeCookie(config.cookieName, '', { maxAge: 0, httpOnly: true }));
  res.append('Set-Cookie', serializeCookie(config.csrfCookieName, '', { maxAge: 0, httpOnly: false }));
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
    const csrf = randomToken(24);
    setSessionCookies(res, token, csrf);
    const workspaces = await listMemberships(user.id);
    res.status(201).json({
      user: { id: user.id, email: user.email, name: user.name, isPlatformAdmin: user.is_platform_admin },
      workspaces,
      currentOrgId: organization?.id ?? workspaces[0]?.id ?? null,
      csrfToken: csrf,
    });
  }),
);

const loginSchema = z.object({ email: z.string().email(), password: z.string().min(1) });

authRouter.post(
  '/login',
  authRateLimit,
  asyncHandler(async (req, res) => {
    const input = loginSchema.parse(req.body);
    const user = await authenticate(input.email, input.password);
    const token = await createSession(user.id, req.ip ?? null, req.headers['user-agent'] ?? null);
    const csrf = randomToken(24);
    setSessionCookies(res, token, csrf);
    const workspaces = await listMemberships(user.id);
    res.json({
      user: { id: user.id, email: user.email, name: user.name, isPlatformAdmin: user.is_platform_admin },
      workspaces,
      currentOrgId: workspaces[0]?.id ?? null,
      csrfToken: csrf,
    });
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
    const cookies = parseCookies(req.headers.cookie);
    let csrf = cookies[config.csrfCookieName] ?? null;
    if (req.auth?.user && !csrf) {
      csrf = randomToken(24);
      res.append(
        'Set-Cookie',
        serializeCookie(config.csrfCookieName, csrf, {
          maxAge: config.sessionTtlDays * 24 * 60 * 60,
          httpOnly: false,
          secure: config.isProduction,
          sameSite: 'Lax',
        }),
      );
    }
    if (!req.auth?.user) {
      res.json({ user: null, workspaces: [], currentOrg: null, csrfToken: csrf, platform: { name: settings.platformName, signupEnabled: settings.signupEnabled } });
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
    await dbQuery('DELETE FROM sessions WHERE user_id = $1', [req.auth.user!.id]);
    clearSessionCookies(res);
    res.json({ ok: true, message: 'Password updated. Please sign in again.' });
  }),
);

authRouter.post(
  '/me/forgot-password',
  authRateLimit,
  asyncHandler(async (req, res) => {
    const input = z.string().email().parse(req.body.email);
    await forgotPassword(input);
    res.json({ ok: true, message: 'If an account with that email exists, a password reset link has been sent.' });
  }),
);

authRouter.post(
  '/me/reset-password',
  authRateLimit,
  asyncHandler(async (req, res) => {
    const input = z.object({ token: z.string(), newPassword: z.string().min(8).max(200) }).parse(req.body);
    await resetPassword(input.token, input.newPassword);
    res.json({ ok: true, message: 'Password has been reset. Please sign in.' });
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