import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { dbOne, withTenant } from '../db/index.js';
import { ApiError, asyncHandler } from '../lib/errors.js';
import { parseCookies } from '../lib/cookies.js';
import { rateLimit } from '../lib/rate-limit.js';
import {
  channelIsUsable,
  completeOnboarding,
  createLinkSession,
  createOnboardingInvite,
  getOnboardingByToken,
  handleDeliveryTelegramWebhook,
  handleInboundDeliveryMessage,
  handleWhatsAppWebhook,
  publicChannelView,
  requestLinkOtp,
  resolveChannelByKey,
  resolveLinkSession,
  verifyLinkOtp,
  verifyLinkPassword,
  verifyOnboarding,
  type ResolvedChannel,
} from '../services/delivery.js';

export const deliveryPublicRouter = Router();

const LINK_COOKIE = 'lumo_link';
const chatLimit = rateLimit({ max: 40, windowMs: 60_000 });
const unlockLimit = rateLimit({ max: 12, windowMs: 60_000 });

function setLinkCookie(res: any, token: string, maxAgeSeconds: number) {
  const parts = [
    `${LINK_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (config.isProduction || config.previewOrigin) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearLinkCookie(res: any) {
  res.setHeader('Set-Cookie', `${LINK_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

async function loadUsableChannel(key: string, expected?: ResolvedChannel['channel']): Promise<ResolvedChannel> {
  const channel = await resolveChannelByKey(key);
  if (!channel || (expected && channel.channel !== expected)) throw ApiError.notFound('This link is not available');
  const usable = channelIsUsable(channel);
  if (!usable.ok) throw ApiError.notFound(usable.reason ?? 'This link is not available');
  return channel;
}

async function currentSession(req: any, channel: ResolvedChannel) {
  const token = parseCookies(req.headers.cookie)[LINK_COOKIE];
  if (!token) return null;
  return resolveLinkSession(token, channel.id);
}

/** Verifies the browser may talk to this widget channel. */
function assertWidgetOrigin(channel: ResolvedChannel, req: any): string {
  const raw = String(req.headers.origin ?? req.headers.referer ?? '');
  let host = '';
  try {
    host = raw ? new URL(raw).hostname.toLowerCase() : '';
  } catch {
    host = '';
  }
  if (channel.allowedDomains.length) {
    const allowed = channel.allowedDomains.some((domain) => host === domain || host.endsWith(`.${domain}`));
    if (!allowed) {
      throw new ApiError(403, 'This website is not allowed to use this widget', 'widget_domain_denied');
    }
  }
  return host;
}

/* -------------------------- Private agent links -------------------------- */

deliveryPublicRouter.get(
  '/links/:key',
  asyncHandler(async (req, res) => {
    const channel = await loadUsableChannel(req.params.key, 'link');
    const session = await currentSession(req, channel);
    let accountAllowed = false;
    if (channel.accessMode === 'account') {
      if (req.auth?.user) {
        const membership = await dbOne('SELECT 1 FROM organization_members WHERE user_id = $1 AND org_id = $2 AND status = $3', [
          req.auth.user.id,
          channel.orgId,
          'active',
        ]);
        accountAllowed = Boolean(membership);
      }
    }
    res.json({
      ...publicChannelView(channel),
      locked: channel.accessMode !== 'public' && !session && !accountAllowed,
      authenticated: Boolean(session) || accountAllowed,
      accountMode: channel.accessMode === 'account',
      accountAllowed,
    });
  }),
);

deliveryPublicRouter.post(
  '/links/:key/unlock',
  unlockLimit,
  asyncHandler(async (req, res) => {
    const channel = await loadUsableChannel(req.params.key, 'link');
    const input = z.object({ password: z.string().min(1).max(200) }).parse(req.body);
    if (channel.accessMode !== 'password' && channel.accessMode !== 'invite') {
      throw ApiError.badRequest('This link does not use a password');
    }
    if (!(await verifyLinkPassword(channel, input.password))) {
      throw new ApiError(401, 'That password is not correct', 'link_password_invalid');
    }
    const session = await createLinkSession(channel, { userAgent: req.headers['user-agent'] ?? null });
    setLinkCookie(res, session.token, 14 * 86_400);
    res.json({ ok: true, expiresAt: session.expiresAt });
  }),
);

deliveryPublicRouter.post(
  '/links/:key/otp',
  unlockLimit,
  asyncHandler(async (req, res) => {
    const channel = await loadUsableChannel(req.params.key, 'link');
    if (channel.accessMode !== 'otp' && channel.accessMode !== 'magic_link') {
      throw ApiError.badRequest('This link does not use email codes');
    }
    const input = z.object({ email: z.string().email() }).parse(req.body);
    res.json(await requestLinkOtp(channel, input.email));
  }),
);

deliveryPublicRouter.post(
  '/links/:key/otp/verify',
  unlockLimit,
  asyncHandler(async (req, res) => {
    const channel = await loadUsableChannel(req.params.key, 'link');
    if (channel.accessMode !== 'otp' && channel.accessMode !== 'magic_link') {
      throw ApiError.badRequest('This link does not use email codes');
    }
    const input = z.object({ email: z.string().email(), code: z.string().min(4).max(10) }).parse(req.body);
    const verified = await verifyLinkOtp(channel, input.email, input.code);
    const session = await createLinkSession(channel, {
      identityId: verified.identityId,
      userAgent: req.headers['user-agent'] ?? null,
    });
    setLinkCookie(res, session.token, 14 * 86_400);
    res.json({ ok: true, expiresAt: session.expiresAt });
  }),
);

deliveryPublicRouter.delete(
  '/links/:key/session',
  asyncHandler(async (req, res) => {
    const channel = await resolveChannelByKey(req.params.key);
    if (channel) {
      const session = await currentSession(req, channel);
      if (session) {
        await withTenant({ orgId: channel.orgId }, async (q) => {
          await q.query('UPDATE client_access_sessions SET revoked_at = now() WHERE id = $1', [session.sessionId]);
        });
      }
    }
    clearLinkCookie(res);
    res.json({ ok: true });
  }),
);

/** Confirms a conversation id was used by this channel. Prevents ID probing. */
async function conversationBelongsToChannel(channel: ResolvedChannel, conversationId: string) {
  const row = await dbOne(
    'SELECT 1 FROM conversations c WHERE c.id = $1 AND c.agent_id = $2 AND c.org_id = $3',
    [conversationId, channel.agentId, channel.orgId],
  );
  if (!row) return false;
  const message = await dbOne('SELECT 1 FROM channel_messages WHERE channel_id = $1 AND conversation_id = $2 LIMIT 1', [
    channel.id,
    conversationId,
  ]);
  return Boolean(message);
}

deliveryPublicRouter.get(
  '/links/:key/history',
  asyncHandler(async (req, res) => {
    const channel = await loadUsableChannel(req.params.key, 'link');
    const session = await currentSession(req, channel);
    if (channel.accessMode !== 'public' && !session) throw new ApiError(401, 'This link is locked', 'link_locked');
    const conversationId = typeof req.query.conversationId === 'string' ? req.query.conversationId : session?.conversationId;
    if (!conversationId) {
      res.json({ messages: [], conversationId: null });
      return;
    }
    if (!(await conversationBelongsToChannel(channel, conversationId))) {
      res.json({ messages: [], conversationId: null });
      return;
    }
    const rows = await withTenant({ orgId: channel.orgId }, async (q) =>
      q.query<any>(
        `SELECT role, content, created_at FROM messages
         WHERE conversation_id = $1 AND role IN ('user','assistant') AND status <> 'error'
         ORDER BY created_at ASC LIMIT 200`,
        [conversationId],
      ),
    );
    res.json({
      conversationId,
      messages: rows.rows.map((row) => ({ role: row.role, content: row.content, createdAt: row.created_at })),
    });
  }),
);

deliveryPublicRouter.post(
  '/links/:key/chat',
  chatLimit,
  asyncHandler(async (req, res) => {
    const channel = await loadUsableChannel(req.params.key, 'link');
    const input = z
      .object({
        message: z.string().min(1).max(4000),
        conversationId: z.string().uuid().optional(),
        visitorId: z.string().min(8).max(80).optional(),
      })
      .parse(req.body);

    const session = await currentSession(req, channel);
    let identityId: string | null = session?.identityId ?? null;
    if (channel.accessMode === 'account') {
      const membership = req.auth?.user
        ? await dbOne('SELECT 1 FROM organization_members WHERE user_id = $1 AND org_id = $2 AND status = $3', [
            req.auth.user.id,
            channel.orgId,
            'active',
          ])
        : null;
      if (!membership) throw new ApiError(401, 'Sign in to your account to use this agent', 'link_account_required');
    } else if (channel.accessMode !== 'public' && !session) {
      throw new ApiError(401, 'This link is locked', 'link_locked');
    }

    let conversationId = input.conversationId ?? session?.conversationId ?? null;
    if (conversationId && !(await conversationBelongsToChannel(channel, conversationId))) {
      conversationId = null;
    }
    const visitorId = input.visitorId ?? `anon${crypto.randomBytes(6).toString('hex')}`;
    const result = await handleInboundDeliveryMessage({
      channel,
      externalId: session ? `session:${session.sessionId}` : `visitor:${visitorId}`,
      identityId,
      conversationId,
      text: input.message,
      displayName: null,
    });
    if (session && channel.accessMode !== 'public' && result.conversationId) {
      await withTenant({ orgId: channel.orgId }, async (q) => {
        await q.query('UPDATE client_access_sessions SET conversation_id = $2 WHERE id = $1', [session.sessionId, result.conversationId]);
      });
    }
    if (!result.ok) {
      throw new ApiError(502, result.error ?? 'The agent could not answer right now', 'agent_failed');
    }
    res.json({
      conversationId: result.conversationId,
      reply: result.reply,
      approvalRequired: result.approvalRequired,
      verified: result.verified,
      visitorId,
    });
  }),
);

/* ---------------------------- Website widget ---------------------------- */

deliveryPublicRouter.get(
  '/widget/:key/config',
  asyncHandler(async (req, res) => {
    const channel = await loadUsableChannel(req.params.key, 'widget');
    const host = assertWidgetOrigin(channel, req);
    res.json({ ...publicChannelView(channel), host, verifiedIdentity: false });
  }),
);

deliveryPublicRouter.post(
  '/widget/:key/chat',
  chatLimit,
  asyncHandler(async (req, res) => {
    const channel = await loadUsableChannel(req.params.key, 'widget');
    assertWidgetOrigin(channel, req);
    const input = z
      .object({
        message: z.string().min(1).max(4000),
        conversationId: z.string().uuid().optional(),
        visitorId: z.string().min(8).max(80),
      })
      .parse(req.body);
    let conversationId = input.conversationId ?? null;
    if (conversationId && !(await conversationBelongsToChannel(channel, conversationId))) conversationId = null;
    const result = await handleInboundDeliveryMessage({
      channel,
      externalId: `visitor:${input.visitorId}`,
      conversationId,
      text: input.message,
      displayName: 'Website visitor',
    });
    if (!result.ok) throw new ApiError(502, result.error ?? 'The agent could not answer right now', 'agent_failed');
    res.json({
      conversationId: result.conversationId,
      reply: result.reply,
      approvalRequired: result.approvalRequired,
      // Anonymous visitors are told plainly that the agent cannot reach private accounts.
      verified: result.verified,
    });
  }),
);

/* ------------------------------- WhatsApp ------------------------------- */

deliveryPublicRouter.get(
  '/whatsapp/:key',
  asyncHandler(async (req, res) => {
    const channel = await resolveChannelByKey(req.params.key);
    if (!channel || channel.channel !== 'whatsapp') throw ApiError.notFound('Unknown WhatsApp webhook');
    const { readWhatsAppCredentials } = await import('../services/delivery.js');
    const credentials = await readWhatsAppCredentials(channel);
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode !== 'subscribe' || typeof token !== 'string' || token !== credentials.verifyToken) {
      throw ApiError.forbidden('WhatsApp verification failed.', 'whatsapp_verification_failed');
    }
    res.status(200).send(String(challenge ?? ''));
  }),
);

deliveryPublicRouter.post(
  '/whatsapp/:key',
  asyncHandler(async (req, res) => {
    const raw = (req as any).rawBody ?? JSON.stringify(req.body ?? {});
    const result = await handleWhatsAppWebhook(
      req.params.key,
      raw,
      req.headers['x-hub-signature-256'],
      req.body ?? {},
    );
    res.json(result);
  }),
);

/* ------------------------------- Telegram ------------------------------- */

deliveryPublicRouter.post(
  '/telegram/:key',
  asyncHandler(async (req, res) => {
    const result = await handleDeliveryTelegramWebhook(
      req.params.key,
      req.headers['x-telegram-bot-api-secret-token'],
      req.body ?? {},
    );
    res.json(result);
  }),
);

/* ------------------------------ Onboarding ------------------------------ */

deliveryPublicRouter.get(
  '/onboarding/:token',
  asyncHandler(async (req, res) => {
    const session = await getOnboardingByToken(req.params.token);
    if (!session) throw ApiError.notFound('This invitation is not valid');
    res.json({
      usable: session.usable,
      reason: session.reason,
      status: session.status,
      email: session.email,
      agent: { name: session.agent_name, description: session.agent_description, avatarColor: session.avatar_color },
      clientName: session.client_name,
      deploymentName: session.deployment_name,
      requiredIntegrations: session.settings?.requiredIntegrations ?? [],
      recommendedIntegrations: session.settings?.recommendedIntegrations ?? [],
      permissions: session.settings?.permissionSummary ?? [],
      expiresAt: session.expires_at,
    });
  }),
);

deliveryPublicRouter.post(
  '/onboarding/:token/verify',
  unlockLimit,
  asyncHandler(async (req, res) => {
    const input = z.object({ email: z.string().email(), code: z.string().max(10).optional() }).parse(req.body);
    res.json(await verifyOnboarding(req.params.token, input));
  }),
);

deliveryPublicRouter.post(
  '/onboarding/:token/complete',
  asyncHandler(async (req, res) => {
    const result = await completeOnboarding(req.params.token);
    // Give the browser a link session so the client lands straight in chat.
    const channel = await resolveChannelByKey(result.channelKey);
    if (channel) {
      const session = await getOnboardingByToken(req.params.token);
      const link = await createLinkSession(channel, { identityId: session?.identity_id ?? null });
      setLinkCookie(res, link.token, 14 * 86_400);
    }
    res.json(result);
  }),
);

/** Owner-facing helper: builds a fresh invite URL for a deployment. */
export async function inviteForDeployment(orgId: string, userId: string, deploymentId: string) {
  return createOnboardingInvite(orgId, userId, deploymentId, {});
}
