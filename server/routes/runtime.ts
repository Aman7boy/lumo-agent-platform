import { Router, type Request, type RequestHandler, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config.js';
import { withTenant } from '../db/index.js';
import { ApiError, asyncHandler } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { clientIp, rateLimit } from '../lib/rate-limit.js';
import { traceOf } from '../lib/request-context.js';
import { agentStream } from '../services/chat.js';
import { getAgentRuntime } from '../services/agents.js';
import { createConversation } from '../services/conversations.js';
import { executeTool } from '../services/tool-engine.js';
import { addFileSource } from '../services/knowledge.js';
import { estimateProviderCostUsd } from '../lib/model-pricing.js';
import {
  assertAssignedAgent,
  assertRuntimeConversation,
  authenticateClientCredentials,
  authenticateRuntimeToken,
  getAssignedAgent,
  getRuntimeConversation,
  getRuntimeFile,
  getRuntimeUsage,
  listAssignedAgents,
  listRuntimeConversations,
  recordRuntimeRequest,
  recordRuntimeUsage,
  requireRuntimeCapability,
  type RuntimeCapability,
  type RuntimeIdentity,
} from '../services/client-applications.js';

export const runtimeRouter = Router();

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadBytes } });

function identityOf(req: Request): RuntimeIdentity {
  const identity = (req as any).runtime as RuntimeIdentity | undefined;
  if (!identity) throw ApiError.unauthorized('Application authentication required');
  return identity;
}

function runtimeRequestLogger(): RequestHandler {
  return (req, res, next) => {
    const started = Date.now();
    const requestId = traceOf()?.requestId ?? null;
    const path = req.originalUrl.split('?')[0] || req.path;
    const ip = clientIp(req);
    res.on('finish', () => {
      const context = ((res.locals as any).runtimeLog ?? {}) as {
        orgId?: string | null;
        applicationId?: string | null;
        credentialId?: string | null;
      };
      const status = res.statusCode;
      const errorCode =
        (res.locals as any).runtimeErrorCode ??
        (status === 429
          ? 'rate_limited'
          : status === 401
            ? 'unauthorized'
            : status === 403
              ? 'forbidden'
              : status >= 400
                ? 'request_failed'
                : null);
      void recordRuntimeRequest({
        orgId: context.orgId ?? null,
        applicationId: context.applicationId ?? null,
        credentialId: context.credentialId ?? null,
        requestId,
        method: req.method,
        path,
        statusCode: status,
        errorCode,
        durationMs: Date.now() - started,
        ip,
      });
    });
    next();
  };
}

function applyAuthErrorContext(res: Response, error: unknown): void {
  const context = (error as any)?.runtimeContext as
    | { orgId?: string; applicationId?: string; credentialId?: string }
    | undefined;
  if (context) {
    (res.locals as any).runtimeLog = context;
    const reason = (error as ApiError).reason ?? (error as ApiError).code;
    if (reason) (res.locals as any).runtimeErrorCode = reason;
  }
}

runtimeRouter.use(runtimeRequestLogger());

const tokenLimit = rateLimit({
  max: 60,
  windowMs: 60_000,
  key: (req) => `runtime-token:${clientIp(req)}:${String(req.body?.clientId ?? '')}`,
});

runtimeRouter.post(
  '/auth/token',
  tokenLimit,
  asyncHandler(async (req, res) => {
    try {
      const input = z
        .object({
          clientId: z.string().trim().min(3).max(200),
          clientSecret: z.string().min(10).max(500),
        })
        .parse(req.body ?? {});
      const result = await authenticateClientCredentials(input.clientId, input.clientSecret, req.headers as any);
      (res.locals as any).runtimeLog = {
        orgId: result.identity.workspaceId,
        applicationId: result.identity.applicationId,
        credentialId: result.identity.credentialId,
      };
      res.json({
        tokenType: 'Bearer',
        accessToken: result.token,
        expiresIn: result.expiresIn,
        expiresAt: result.expiresAt,
        apiVersion: 'v2',
        application: {
          id: result.identity.applicationId,
          name: result.identity.name,
          environment: result.identity.environment,
          domain: result.identity.domain,
        },
      });
    } catch (error) {
      applyAuthErrorContext(res, error);
      throw error;
    }
  }),
);

const runtimeAuth: RequestHandler = asyncHandler(async (req, res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw new ApiError(401, 'Missing bearer runtime token. Exchange application credentials at /api/v2/auth/token.', 'unauthorized', undefined, 'unauthorized');
  }
  try {
    const identity = await authenticateRuntimeToken(header.slice(7).trim(), req.headers as any);
    (req as any).runtime = identity;
    (res.locals as any).runtimeLog = {
      orgId: identity.workspaceId,
      applicationId: identity.applicationId,
      credentialId: identity.credentialId,
    };
    next();
  } catch (error) {
    applyAuthErrorContext(res, error);
    throw error;
  }
});

const appRateLimit = rateLimit({
  max: 240,
  windowMs: 60_000,
  key: (req) => {
    const identity = (req as any).runtime as RuntimeIdentity | undefined;
    return `runtime-app:${identity?.applicationId ?? clientIp(req)}`;
  },
});

function requireCapability(capability: RuntimeCapability): RequestHandler {
  return (req, res, next) => {
    try {
      requireRuntimeCapability(identityOf(req), capability);
      next();
    } catch (error) {
      const reason = (error as ApiError).reason ?? (error as ApiError).code;
      if (reason) (res.locals as any).runtimeErrorCode = reason;
      next(error);
    }
  };
}

runtimeRouter.use(runtimeAuth, appRateLimit);

runtimeRouter.get(
  '/status',
  asyncHandler(async (req, res) => {
    const identity = identityOf(req);
    const agents = await listAssignedAgents(identity.workspaceId, identity.applicationId);
    const connectivity = await withTenant({ orgId: identity.workspaceId }, async (q) => {
      const { rows } = await q.query<any>(
        `SELECT COUNT(*)::int AS requests, MAX(created_at) AS last_request_at
         FROM runtime_requests WHERE org_id = $1 AND application_id = $2`,
        [identity.workspaceId, identity.applicationId],
      );
      return rows[0] ?? { requests: 0, last_request_at: null };
    });
    res.json({
      apiVersion: 'v2',
      status: 'active',
      application: {
        id: identity.applicationId,
        name: identity.name,
        environment: identity.environment,
        domain: identity.domain,
      },
      allowedCapabilities: identity.allowedCapabilities,
      assignedAgents: agents.map((agent: any) => ({ id: agent.id, name: agent.name, status: agent.status })),
      connectivity: {
        requests: Number(connectivity.requests ?? 0),
        lastRequestAt: connectivity.last_request_at ?? null,
      },
    });
  }),
);

runtimeRouter.get(
  '/agents',
  requireCapability('agents:read'),
  asyncHandler(async (req, res) => {
    const identity = identityOf(req);
    res.json({ agents: await listAssignedAgents(identity.workspaceId, identity.applicationId) });
  }),
);

runtimeRouter.get(
  '/agents/:agentId',
  requireCapability('agents:read'),
  asyncHandler(async (req, res) => {
    const identity = identityOf(req);
    res.json({ agent: await getAssignedAgent(identity.workspaceId, identity.applicationId, req.params.agentId) });
  }),
);

runtimeRouter.get(
  '/conversations',
  requireCapability('conversations:read'),
  asyncHandler(async (req, res) => {
    const identity = identityOf(req);
    const agentId = typeof req.query.agentId === 'string' && req.query.agentId ? req.query.agentId : null;
    if (agentId) await assertAssignedAgent(identity.workspaceId, identity.applicationId, agentId);
    res.json({
      conversations: await listRuntimeConversations(identity.workspaceId, identity.applicationId, {
        agentId,
        limit: Number(req.query.limit ?? 30),
      }),
    });
  }),
);

runtimeRouter.post(
  '/conversations',
  requireCapability('chat'),
  asyncHandler(async (req, res) => {
    const identity = identityOf(req);
    const input = z
      .object({
        agentId: z.string().uuid(),
        title: z.string().trim().max(200).optional(),
      })
      .parse(req.body ?? {});
    await assertAssignedAgent(identity.workspaceId, identity.applicationId, input.agentId);
    const conversationId = await createConversation(identity.workspaceId, {
      agentId: input.agentId,
      channel: 'api',
      title: input.title ?? 'API conversation',
      applicationId: identity.applicationId,
    });
    res.status(201).json({ conversationId });
  }),
);

runtimeRouter.get(
  '/conversations/:id',
  requireCapability('conversations:read'),
  asyncHandler(async (req, res) => {
    const identity = identityOf(req);
    res.json(await getRuntimeConversation(identity.workspaceId, identity.applicationId, req.params.id));
  }),
);

runtimeRouter.get(
  '/conversations/:id/messages',
  requireCapability('conversations:read'),
  asyncHandler(async (req, res) => {
    const identity = identityOf(req);
    const data = await getRuntimeConversation(identity.workspaceId, identity.applicationId, req.params.id);
    res.json({ conversationId: data.conversation.id, messages: data.messages, pendingApprovals: data.pendingApprovals });
  }),
);

runtimeRouter.post(
  '/conversations/:id/messages',
  requireCapability('chat'),
  asyncHandler(async (req, res) => {
    const identity = identityOf(req);
    const input = z
      .object({
        message: z.string().trim().min(1).max(40000),
        stream: z.boolean().optional(),
      })
      .parse(req.body ?? {});
    const conversation = await assertRuntimeConversation(
      identity.workspaceId,
      identity.applicationId,
      req.params.id,
    );
    await assertAssignedAgent(identity.workspaceId, identity.applicationId, conversation.agent_id);

    // Load the agent before opening a stream so an unauthorized, paused or
    // misconfigured agent returns a real HTTP error instead of a 200 stream.
    const runtime = await getAgentRuntime(identity.workspaceId, conversation.agent_id);
    const provider = runtime.provider?.name ?? null;
    const model = runtime.agent.ai_model ?? null;
    const requestId = traceOf()?.requestId ?? null;
    const wantsStream = req.query.stream !== '0' && input.stream !== false;

    const turnInput = {
      orgId: identity.workspaceId,
      agentId: conversation.agent_id,
      conversationId: conversation.id,
      userId: null,
      channel: 'api',
      userMessage: input.message,
    };

    if (!wantsStream) {
      const started = Date.now();
      const events: any[] = [];
      let reply = '';
      let inputTokens = 0;
      let outputTokens = 0;
      let toolExecutions = 0;
      for await (const event of agentStream(turnInput)) {
        events.push(event);
        if (event.type === 'delta') reply += event.text;
        if (event.type === 'usage') {
          inputTokens += event.inputTokens;
          outputTokens += event.outputTokens;
        }
        if (event.type === 'tool_result') toolExecutions += 1;
      }
      const durationMs = Date.now() - started;
      await recordRuntimeUsage(identity, {
        agentId: conversation.agent_id,
        conversationId: conversation.id,
        requestId,
        provider,
        model,
        inputTokens,
        outputTokens,
        toolExecutions,
        durationMs,
        metadata: { endpoint: 'messages', stream: false, status: events.some((event) => event.type === 'error') ? 'error' : 'completed' },
      });
      res.json({
        conversationId: conversation.id,
        reply,
        approvalRequired: events.some((event) => event.type === 'approval_required'),
        usage: { inputTokens, outputTokens, estimatedProviderCostUsd: estimateProviderCostUsd(model, inputTokens, outputTokens) },
        events,
      });
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const write = (payload: unknown) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    write({ type: 'conversation', conversationId: conversation.id });

    const started = Date.now();
    let inputTokens = 0;
    let outputTokens = 0;
    let toolExecutions = 0;
    let failed = false;
    try {
      for await (const event of agentStream(turnInput)) {
        if (event.type === 'usage') {
          inputTokens += event.inputTokens;
          outputTokens += event.outputTokens;
        }
        if (event.type === 'tool_result') toolExecutions += 1;
        if (event.type === 'error') failed = true;
        write(event);
      }
    } catch (error) {
      failed = true;
      logger.warn('runtime stream failed', { error: (error as Error).message, conversationId: conversation.id });
      write({ type: 'error', message: (error as Error).message });
    } finally {
      await recordRuntimeUsage(identity, {
        agentId: conversation.agent_id,
        conversationId: conversation.id,
        requestId,
        provider,
        model,
        inputTokens,
        outputTokens,
        toolExecutions,
        durationMs: Date.now() - started,
        metadata: { endpoint: 'messages', stream: true, status: failed ? 'error' : 'completed' },
      }).catch((error) => logger.warn('runtime usage record failed', { error: (error as Error).message }));
      write({ type: 'end' });
      res.end();
    }
  }),
);

runtimeRouter.post(
  '/tools/:toolKey/execute',
  requireCapability('tools:execute'),
  asyncHandler(async (req, res) => {
    const identity = identityOf(req);
    const input = z
      .object({
        agentId: z.string().uuid(),
        arguments: z.record(z.string(), z.any()).optional(),
        conversationId: z.string().uuid().optional(),
      })
      .parse(req.body ?? {});
    await assertAssignedAgent(identity.workspaceId, identity.applicationId, input.agentId);
    if (input.conversationId) {
      await assertRuntimeConversation(
        identity.workspaceId,
        identity.applicationId,
        input.conversationId,
        input.agentId,
      );
    }
    const runtime = await getAgentRuntime(identity.workspaceId, input.agentId);
    const tool = runtime.tools.find((item) => item.key === req.params.toolKey);
    if (!tool) {
      throw new ApiError(404, 'Tool not found for this application agent.', 'tool_not_available', undefined, 'tool_not_available');
    }
    const started = Date.now();
    const result = await executeTool(tool, input.arguments ?? {}, {
      orgId: identity.workspaceId,
      agentId: input.agentId,
      userId: null,
      conversationId: input.conversationId ?? null,
      permissions: runtime.agent.permissions,
    });
    const durationMs = Date.now() - started;
    await recordRuntimeUsage(identity, {
      agentId: input.agentId,
      conversationId: input.conversationId ?? null,
      requestId: traceOf()?.requestId ?? null,
      toolExecutions: result.status === 'pending_approval' || result.status === 'denied' ? 0 : 1,
      durationMs,
      metadata: { endpoint: 'tools.execute', toolKey: tool.key, status: result.status, executionId: result.executionId },
    });
    const status = result.status === 'pending_approval' ? 202 : result.status === 'success' ? 200 : 422;
    res.status(status).json({
      status: result.status,
      executionId: result.executionId,
      result: result.result ?? null,
      error: result.error ?? null,
      durationMs: result.durationMs,
    });
  }),
);

runtimeRouter.post(
  '/files',
  requireCapability('documents:process'),
  upload.single('file'),
  asyncHandler(async (req, res) => {
    const identity = identityOf(req);
    const agentId = typeof req.body?.agentId === 'string' ? req.body.agentId : '';
    if (!agentId || !z.string().uuid().safeParse(agentId).success) {
      throw ApiError.badRequest('Provide a valid agentId for this file');
    }
    await assertAssignedAgent(identity.workspaceId, identity.applicationId, agentId);

    let file: { originalname: string; mimetype: string; size: number; buffer: Buffer };
    if (req.file) {
      file = {
        originalname: req.file.originalname,
        mimetype: req.file.mimetype || 'application/octet-stream',
        size: req.file.size,
        buffer: req.file.buffer,
      };
    } else if (typeof req.body?.content === 'string' && req.body.content.length > 0) {
      const raw = String(req.body.content);
      const encoding = req.body.encoding === 'base64' ? 'base64' : 'utf8';
      const buffer = Buffer.from(raw, encoding);
      if (!buffer.length) throw ApiError.badRequest('File content is empty');
      const originalname = String(req.body.name || 'upload.txt').slice(0, 250);
      const mimetype = String(req.body.mimeType || (originalname.endsWith('.pdf') ? 'application/pdf' : originalname.endsWith('.csv') ? 'text/csv' : 'text/plain'));
      file = { originalname, mimetype, size: buffer.length, buffer };
    } else {
      throw ApiError.badRequest('Upload a file field or provide base64 content with a name');
    }

    const started = Date.now();
    const result = await addFileSource(identity.workspaceId, null, file, typeof req.body?.description === 'string' ? req.body.description : undefined, {
      applicationId: identity.applicationId,
      agentId,
    });
    const durationMs = Date.now() - started;
    await recordRuntimeUsage(identity, {
      agentId,
      requestId: traceOf()?.requestId ?? null,
      fileProcessing: 1,
      durationMs,
      metadata: { endpoint: 'files', fileId: result.id, name: file.originalname, kind: result.kind },
    });
    res.status(202).json({
      file: {
        id: result.id,
        name: file.originalname,
        mimeType: file.mimetype,
        sizeBytes: file.size,
        kind: result.kind,
        status: 'pending',
      },
      agentId,
    });
  }),
);

runtimeRouter.get(
  '/files/:id',
  requireCapability('documents:process'),
  asyncHandler(async (req, res) => {
    const identity = identityOf(req);
    res.json({ file: await getRuntimeFile(identity.workspaceId, identity.applicationId, req.params.id) });
  }),
);

runtimeRouter.get(
  '/usage',
  requireCapability('usage:read'),
  asyncHandler(async (req, res) => {
    const identity = identityOf(req);
    res.json(await getRuntimeUsage(identity.workspaceId, identity.applicationId));
  }),
);

runtimeRouter.use((_req, _res, next) => next(ApiError.notFound('Runtime endpoint not found')));
