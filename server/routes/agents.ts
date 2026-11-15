import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { asyncHandler, ApiError } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import { AGENT_TEMPLATES, findTemplate } from '../services/agent-templates.js';
import {
  createAgent,
  deleteAgent,
  duplicateAgent,
  getAgentDetail,
  listAgents,
  setAgentStatus,
  updateAgent,
} from '../services/agents.js';
import { agentStream } from '../services/chat.js';
import { createConversation, listConversations } from '../services/conversations.js';
import { deleteMemory, listMemory } from '../services/memory.js';

export const agentsRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

agentsRouter.use(requireAuth, requireOrg);

const agentSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).nullable().optional(),
  category: z.string().max(40).optional(),
  purpose: z.string().max(500).nullable().optional(),
  instructions: z.string().min(1).max(60000),
  aiProviderId: z.string().uuid().nullable().optional(),
  aiModel: z.string().max(200).nullable().optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(16).max(32000).optional(),
  topP: z.number().min(0.01).max(1).optional(),
  fallbackModel: z.string().max(200).nullable().optional(),
  voiceProviderId: z.string().uuid().nullable().optional(),
  voiceModelId: z.string().uuid().nullable().optional(),
  voiceSettings: z.record(z.string(), z.any()).optional(),
  memoryMode: z.enum(['disabled', 'conversation', 'long_term', 'organization']).optional(),
  memoryConfig: z.record(z.string(), z.any()).optional(),
  permissions: z.record(z.string(), z.any()).optional(),
  template: z.string().max(60).nullable().optional(),
  avatarColor: z.string().max(20).optional(),
  tools: z
    .array(
      z.object({
        toolId: z.string().uuid(),
        requiresApproval: z.boolean().nullable().optional(),
        enabled: z.boolean().optional(),
        config: z.record(z.string(), z.any()).optional(),
      }),
    )
    .optional(),
  knowledgeIds: z.array(z.string().uuid()).optional(),
});

agentsRouter.get(
  '/',
  requirePermission('agent.read'),
  asyncHandler(async (req, res) => {
    res.json({ agents: await listAgents(req.auth.orgId!) });
  }),
);

agentsRouter.get('/templates', requirePermission('agent.read'), (_req, res) => {
  res.json({ templates: AGENT_TEMPLATES });
});

agentsRouter.post(
  '/',
  requirePermission('agent.write'),
  asyncHandler(async (req, res) => {
    const input = agentSchema.parse(req.body);
    if (input.template) {
      const template = findTemplate(input.template);
      if (template && !req.body.tools) {
        const detail = { ...input, memoryMode: input.memoryMode ?? template.memoryMode };
        const result = await createAgent(req.auth.orgId!, req.auth.user!.id, detail);
        res.status(201).json({ agent: (await getAgentDetail(req.auth.orgId!, result.id)).agent });
        return;
      }
    }
    const result = await createAgent(req.auth.orgId!, req.auth.user!.id, input);
    res.status(201).json({ agent: (await getAgentDetail(req.auth.orgId!, result.id)).agent });
  }),
);

agentsRouter.get(
  '/:id',
  requirePermission('agent.read'),
  asyncHandler(async (req, res) => {
    res.json(await getAgentDetail(req.auth.orgId!, req.params.id));
  }),
);

agentsRouter.patch(
  '/:id',
  requirePermission('agent.write'),
  asyncHandler(async (req, res) => {
    const input = agentSchema.partial().parse(req.body);
    await updateAgent(req.auth.orgId!, req.auth.user!.id, req.params.id, input);
    res.json(await getAgentDetail(req.auth.orgId!, req.params.id));
  }),
);

agentsRouter.post(
  '/:id/status',
  requirePermission('agent.write'),
  asyncHandler(async (req, res) => {
    const { status } = z.object({ status: z.enum(['draft', 'active', 'paused', 'archived']) }).parse(req.body);
    await setAgentStatus(req.auth.orgId!, req.auth.user!.id, req.params.id, status);
    res.json({ ok: true, status });
  }),
);

agentsRouter.post(
  '/:id/duplicate',
  requirePermission('agent.write'),
  asyncHandler(async (req, res) => {
    const result = await duplicateAgent(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.status(201).json({ agent: (await getAgentDetail(req.auth.orgId!, result.id)).agent });
  }),
);

agentsRouter.delete(
  '/:id',
  requirePermission('agent.delete'),
  asyncHandler(async (req, res) => {
    await deleteAgent(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.json({ ok: true });
  }),
);

agentsRouter.get(
  '/:id/memory',
  requirePermission('agent.read'),
  asyncHandler(async (req, res) => {
    res.json({ memories: await listMemory(req.auth.orgId!, req.params.id) });
  }),
);

agentsRouter.delete(
  '/:id/memory/:memoryId',
  requirePermission('agent.write'),
  asyncHandler(async (req, res) => {
    await deleteMemory(req.auth.orgId!, req.params.id, req.params.memoryId);
    res.json({ memories: await listMemory(req.auth.orgId!, req.params.id) });
  }),
);

agentsRouter.get(
  '/:id/conversations',
  requirePermission('conversation.read'),
  asyncHandler(async (req, res) => {
    const result = await listConversations(req.auth.orgId!, {
      agentId: req.params.id,
      limit: Number(req.query.limit ?? 30),
    });
    res.json(result);
  }),
);

agentsRouter.post(
  '/:id/conversations',
  requirePermission('conversation.write'),
  asyncHandler(async (req, res) => {
    const conversationId = await createConversation(req.auth.orgId!, {
      agentId: req.params.id,
      userId: req.auth.user!.id,
      channel: 'web',
    });
    res.status(201).json({ conversationId });
  }),
);

/**
 * Streaming chat endpoint (Server-Sent Events). Streams model deltas, tool
 * activity and approval requests exactly as they happen.
 */
agentsRouter.post(
  '/:id/chat',
  requirePermission('agent.run'),
  upload.array('attachments', 3),
  asyncHandler(async (req, res) => {
    const body = z
      .object({ message: z.string().min(1).max(40000), conversationId: z.string().uuid().optional() })
      .parse(req.body ?? {});
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const attachments = files.map((file) => ({
      name: file.originalname,
      text: file.buffer.toString('utf8'),
    }));

    const conversationId =
      body.conversationId ??
      (await createConversation(req.auth.orgId!, { agentId: req.params.id, userId: req.auth.user!.id, channel: 'web' }));

    const wantsStream = req.query.stream !== '0';
    if (!wantsStream) {
      const events: any[] = [];
      let text = '';
      for await (const event of agentStream({
        orgId: req.auth.orgId!,
        agentId: req.params.id,
        conversationId,
        userId: req.auth.user!.id,
        channel: 'web',
        userMessage: body.message,
        attachments,
      })) {
        events.push(event);
        if (event.type === 'delta') text += event.text;
      }
      res.json({ conversationId, text, events });
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify({ type: 'conversation', conversationId })}\n\n`);

    const write = (payload: unknown) => {
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    try {
      for await (const event of agentStream({
        orgId: req.auth.orgId!,
        agentId: req.params.id,
        conversationId,
        userId: req.auth.user!.id,
        channel: 'web',
        userMessage: body.message,
        attachments,
      })) {
        write(event);
      }
    } catch (error) {
      write({ type: 'error', message: (error as Error).message });
    }
    write({ type: 'end' });
    res.end();
  }),
);

agentsRouter.use((_req, _res, next) => next(ApiError.notFound('Agent endpoint not found')));
