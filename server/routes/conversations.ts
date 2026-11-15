import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import {
  conversationStats,
  deleteConversation,
  getConversation,
  listConversations,
  renameConversation,
  setConversationStatus,
} from '../services/conversations.js';

export const conversationsRouter = Router();
conversationsRouter.use(requireAuth, requireOrg);

conversationsRouter.get(
  '/',
  requirePermission('conversation.read'),
  asyncHandler(async (req, res) => {
    const result = await listConversations(req.auth.orgId!, {
      agentId: typeof req.query.agentId === 'string' ? req.query.agentId : null,
      channel: typeof req.query.channel === 'string' ? req.query.channel : null,
      search: typeof req.query.search === 'string' ? req.query.search : null,
      limit: Number(req.query.limit ?? 30),
      offset: Number(req.query.offset ?? 0),
    });
    res.json({ ...result, stats: await conversationStats(req.auth.orgId!) });
  }),
);

conversationsRouter.get(
  '/:id',
  requirePermission('conversation.read'),
  asyncHandler(async (req, res) => {
    res.json(await getConversation(req.auth.orgId!, req.params.id));
  }),
);

conversationsRouter.patch(
  '/:id',
  requirePermission('conversation.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ title: z.string().min(1).max(200).optional(), status: z.enum(['active', 'archived']).optional() })
      .parse(req.body);
    if (input.title) await renameConversation(req.auth.orgId!, req.params.id, input.title);
    if (input.status) await setConversationStatus(req.auth.orgId!, req.params.id, input.status);
    res.json(await getConversation(req.auth.orgId!, req.params.id));
  }),
);

conversationsRouter.delete(
  '/:id',
  requirePermission('conversation.delete'),
  asyncHandler(async (req, res) => {
    await deleteConversation(req.auth.orgId!, req.params.id);
    res.json({ ok: true });
  }),
);
