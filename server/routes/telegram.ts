import { Router } from 'express';
import { z } from 'zod';
import { ApiError, asyncHandler } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission, requirePlatformAdmin } from '../middleware/auth.js';
import {
  connectBot,
  connectPlatformBot,
  createLinkToken,
  createPlatformLinkToken,
  deleteGroup,
  disconnectBot,
  disconnectPlatformBot,
  getBotDetail,
  getMenu,
  getPlatformBotInfo,
  getPolicy,
  listActivity,
  listBots,
  listConversations,
  listGroups,
  listLinkedUsers,
  overview,
  platformBots,
  platformEvents,
  platformSetBotStatus,
  previewMenu,
  publishMenu,
  registerBotWebhook,
  restoreMenuVersion,
  rotateBotToken,
  saveMenu,
  setBotStatus,
  setLinkStatus,
  testBot,
  testPlatformBot,
  unlinkSelf,
  updateBot,
  updateBotConfiguration,
  updatePolicy,
  upsertGroup,
} from '../services/telegram-center.js';
import { listTelegramSkills, updateTelegramSkill } from '../services/telegram-skills.js';

export const telegramRouter = Router();
telegramRouter.use(requireAuth, requireOrg);

telegramRouter.get(
  '/overview',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json(await overview(req.auth.orgId!));
  }),
);

telegramRouter.get(
  '/bots',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json({ bots: await listBots(req.auth.orgId!) });
  }),
);

telegramRouter.post(
  '/bots',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        agentId: z.string().uuid(),
        botToken: z.string().min(20).max(200),
        displayName: z.string().trim().max(80).optional(),
        welcomeMessage: z.string().max(1000).optional(),
        defaultLanguage: z.enum(['en', 'am', 'om', 'ti']).optional(),
      })
      .parse(req.body);
    res.status(201).json(await connectBot(req.auth.orgId!, req.auth.user!.id, input));
  }),
);

telegramRouter.get(
  '/bots/:id',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json(await getBotDetail(req.auth.orgId!, req.params.id));
  }),
);

telegramRouter.patch(
  '/bots/:id',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        displayName: z.string().trim().max(80).optional(),
        welcomeMessage: z.string().max(1500).nullable().optional(),
        defaultLanguage: z.enum(['en', 'am', 'om', 'ti']).optional(),
        agentId: z.string().uuid().optional(),
      })
      .parse(req.body);
    res.json(await updateBot(req.auth.orgId!, req.auth.user!.id, req.params.id, input));
  }),
);

// Secure configuration: bot token, webhook secret, webhook URL and enabled state.
// Both credentials are encrypted on the server and never returned to the client.
telegramRouter.put(
  '/bots/:id/config',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        botToken: z.string().min(20).max(200).optional(),
        webhookSecret: z.string().min(1).max(256).optional(),
        webhookUrl: z.string().max(500).nullable().optional(),
        enabled: z.boolean().optional(),
      })
      .parse(req.body ?? {});
    res.json(await updateBotConfiguration(req.auth.orgId!, req.auth.user!.id, req.params.id, input));
  }),
);

telegramRouter.post(
  '/bots/:id/test',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const result = await testBot(req.auth.orgId!, req.params.id);
    res.status(result.ok ? 200 : 502).json(result);
  }),
);

telegramRouter.post(
  '/bots/:id/rotate-token',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z.object({ botToken: z.string().min(20).max(200) }).parse(req.body);
    res.json(await rotateBotToken(req.auth.orgId!, req.auth.user!.id, req.params.id, input.botToken));
  }),
);

telegramRouter.post(
  '/bots/:id/status',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z.object({ status: z.enum(['active', 'paused']) }).parse(req.body);
    res.json(await setBotStatus(req.auth.orgId!, req.auth.user!.id, req.params.id, input.status));
  }),
);

telegramRouter.post(
  '/bots/:id/webhook',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z.object({ webhookUrl: z.string().url().max(500).optional() }).parse(req.body ?? {});
    res.json(await registerBotWebhook(req.auth.orgId!, req.params.id, input.webhookUrl));
  }),
);

telegramRouter.delete(
  '/bots/:id',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    res.json(await disconnectBot(req.auth.orgId!, req.auth.user!.id, req.params.id));
  }),
);

telegramRouter.get(
  '/bots/:id/users',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json({ users: await listLinkedUsers(req.auth.orgId!, req.params.id) });
  }),
);

telegramRouter.post(
  '/bots/:id/users/:linkId/:action',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z.object({ action: z.enum(['revoke', 'suspend', 'activate']) }).parse(req.params);
    const status = input.action === 'revoke' ? 'revoked' : input.action === 'suspend' ? 'suspended' : 'active';
    res.json(await setLinkStatus(req.auth.orgId!, req.auth.user!.id, req.params.id, req.params.linkId, status));
  }),
);

// Any active member can create a one-time link for their own account.
telegramRouter.post(
  '/bots/:id/link-token',
  asyncHandler(async (req, res) => {
    const input = z.object({ agentId: z.string().uuid().nullable().optional() }).parse(req.body ?? {});
    res.status(201).json(await createLinkToken(req.auth.orgId!, req.auth.user!.id, req.params.id, input.agentId));
  }),
);

// Platform-managed bot: available to every workspace without creating a bot.
telegramRouter.get(
  '/platform',
  asyncHandler(async (req, res) => {
    res.json(await getPlatformBotInfo(req.auth.orgId!));
  }),
);

telegramRouter.post(
  '/platform/link-token',
  asyncHandler(async (req, res) => {
    const input = z.object({ agentId: z.string().uuid().nullable().optional() }).parse(req.body ?? {});
    res.status(201).json(await createPlatformLinkToken(req.auth.orgId!, req.auth.user!.id, input.agentId));
  }),
);

telegramRouter.delete(
  '/bots/:id/link',
  asyncHandler(async (req, res) => {
    res.json(await unlinkSelf(req.auth.orgId!, req.auth.user!.id, req.params.id));
  }),
);

function queryAgentId(req: any): string | null {
  const value = typeof req.query?.agentId === 'string' && req.query.agentId ? req.query.agentId : null;
  if (value && !/^[0-9a-f-]{36}$/i.test(value)) throw ApiError.badRequest('Invalid agentId');
  return value;
}

telegramRouter.get(
  '/bots/:id/menu',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json(await getMenu(req.auth.orgId!, req.params.id, queryAgentId(req)));
  }),
);

telegramRouter.put(
  '/bots/:id/menu',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    res.json(await saveMenu(req.auth.orgId!, req.auth.user!.id, req.params.id, req.body, queryAgentId(req)));
  }),
);

telegramRouter.post(
  '/bots/:id/menu/publish',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    res.json(await publishMenu(req.auth.orgId!, req.auth.user!.id, req.params.id, queryAgentId(req)));
  }),
);

telegramRouter.post(
  '/bots/:id/menu/preview',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        agentId: z.string().uuid().nullable().optional(),
        config: z.unknown().optional(),
        role: z.string().max(30).optional(),
        language: z.enum(['en', 'am', 'om', 'ti']).optional(),
        chatType: z.enum(['private', 'group']).optional(),
      })
      .parse(req.body ?? {});
    res.json(await previewMenu(req.auth.orgId!, req.params.id, input));
  }),
);

telegramRouter.post(
  '/bots/:id/menu/versions/:version/restore',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const version = Number(req.params.version);
    if (!Number.isInteger(version) || version < 1) throw ApiError.badRequest('Invalid menu version');
    res.json(await restoreMenuVersion(req.auth.orgId!, req.auth.user!.id, req.params.id, version, queryAgentId(req)));
  }),
);

telegramRouter.get(
  '/bots/:id/skills',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json(await listTelegramSkills(req.auth.orgId!, req.params.id, queryAgentId(req)));
  }),
);

telegramRouter.put(
  '/bots/:id/skills/:skillKey',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        enabled: z.boolean().optional(),
        label: z.string().max(60).nullable().optional(),
        roleVisibility: z.array(z.enum(['owner', 'admin', 'agent_manager', 'member', 'viewer'])).max(8).optional(),
        agentId: z.string().uuid().nullable().optional(),
      })
      .parse(req.body ?? {});
    res.json(await updateTelegramSkill(req.auth.orgId!, req.auth.user!.id, req.params.id, req.params.skillKey, input, input.agentId));
  }),
);

telegramRouter.get(
  '/bots/:id/access-policy',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json({ policy: await getPolicy(req.auth.orgId!, req.params.id) });
  }),
);

telegramRouter.put(
  '/bots/:id/access-policy',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        publicAccessEnabled: z.boolean().optional(),
        publicRateLimit: z.number().int().min(1).max(600).optional(),
        allowGroups: z.boolean().optional(),
        publicAgentNote: z.string().max(500).nullable().optional(),
      })
      .parse(req.body);
    res.json({ policy: await updatePolicy(req.auth.orgId!, req.auth.user!.id, req.params.id, input) });
  }),
);

telegramRouter.get(
  '/bots/:id/groups',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json({ groups: await listGroups(req.auth.orgId!, req.params.id) });
  }),
);

telegramRouter.put(
  '/bots/:id/groups',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        chatId: z.string().regex(/^-?\d{1,20}$/),
        title: z.string().max(200).nullable().optional(),
        status: z.enum(['pending', 'allowed', 'blocked']),
        agentId: z.string().uuid().nullable().optional(),
      })
      .parse(req.body);
    res.json({ groups: await upsertGroup(req.auth.orgId!, req.auth.user!.id, req.params.id, input) });
  }),
);

telegramRouter.delete(
  '/bots/:id/groups/:groupId',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    res.json({ groups: await deleteGroup(req.auth.orgId!, req.auth.user!.id, req.params.id, req.params.groupId) });
  }),
);

telegramRouter.get(
  '/activity',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    const botId = typeof req.query.botId === 'string' ? req.query.botId : null;
    const limit = Number(req.query.limit ?? 100);
    res.json({ activity: await listActivity(req.auth.orgId!, botId, Number.isFinite(limit) ? limit : 100) });
  }),
);

telegramRouter.get(
  '/bots/:id/activity',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json({ activity: await listActivity(req.auth.orgId!, req.params.id, 150) });
  }),
);

telegramRouter.get(
  '/bots/:id/conversations',
  requirePermission('conversation.read'),
  asyncHandler(async (req, res) => {
    res.json({ conversations: await listConversations(req.auth.orgId!, req.params.id) });
  }),
);

/* ------------------------- platform owner console ------------------------- */

export const adminTelegramRouter = Router();
adminTelegramRouter.use(requireAuth, requirePlatformAdmin);

adminTelegramRouter.get(
  '/bots',
  asyncHandler(async (req, res) => {
    res.json({ bots: await platformBots(typeof req.query.search === 'string' ? req.query.search : undefined) });
  }),
);

adminTelegramRouter.get(
  '/events',
  asyncHandler(async (req, res) => {
    res.json({ events: await platformEvents(typeof req.query.status === 'string' ? req.query.status : undefined) });
  }),
);

adminTelegramRouter.post(
  '/bots/:id/status',
  asyncHandler(async (req, res) => {
    const input = z.object({ status: z.enum(['active', 'paused', 'disconnected']) }).parse(req.body);
    res.json(await platformSetBotStatus(req.params.id, req.auth.user!.id, input.status));
  }),
);

/* --------------------------- platform-managed bot ------------------------- */

adminTelegramRouter.get(
  '/platform-bot',
  asyncHandler(async (_req, res) => {
    res.json(await getPlatformBotInfo());
  }),
);

adminTelegramRouter.post(
  '/platform-bot',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        botToken: z.string().min(20).max(200),
        webhookSecret: z.string().min(1).max(256).optional(),
        webhookUrl: z.string().max(500).nullable().optional(),
      })
      .parse(req.body);
    res
      .status(201)
      .json(
        await connectPlatformBot(req.auth.user!.id, input.botToken, {
          webhookSecret: input.webhookSecret,
          webhookUrl: input.webhookUrl,
        }),
      );
  }),
);

adminTelegramRouter.post(
  '/platform-bot/test',
  asyncHandler(async (_req, res) => {
    res.json(await testPlatformBot());
  }),
);

adminTelegramRouter.delete(
  '/platform-bot',
  asyncHandler(async (req, res) => {
    res.json(await disconnectPlatformBot(req.auth.user!.id));
  }),
);
