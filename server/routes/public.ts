import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { dbOne, dbQuery } from '../db/index.js';
import { ApiError, asyncHandler } from '../lib/errors.js';
import { rateLimit, clientIp } from '../lib/rate-limit.js';
import { authenticateApiKey, requireScope } from '../middleware/auth.js';
import { agentStream, runAgentTurn } from '../services/chat.js';
import { createConversation, resolveExternalConversation } from '../services/conversations.js';
import { getPublicDeployment, handleTelegramUpdate } from '../services/deployments.js';
import { receiveWebhook } from '../services/telegram-center.js';
import { findWorkflowByWebhookToken, queueWorkflowRun } from '../services/workflows.js';
import { getPlatformSettings } from '../services/auth.js';
import { listPublicPlans } from '../services/billing.js';
import { withTenant } from '../db/index.js';
import { assertOrgActive } from '../services/org-status.js';
import { BRAND } from '../../shared/brand.js';

export const publicRouter = Router();

const publicLimit = rateLimit({ max: 30, windowMs: 60_000 });

/** Public surfaces hide suspended workspaces behind a 404, never an explanation. */
async function orgIsActiveSafe(orgId: string): Promise<boolean> {
  try {
    await assertOrgActive(orgId);
    return true;
  } catch {
    return false;
  }
}

publicRouter.get(
  '/platform',
  asyncHandler(async (_req, res) => {
    const settings = await getPlatformSettings();
    res.json({
      name: settings.platformName,
      signupEnabled: settings.signupEnabled,
      supportEmail: settings.supportEmail,
      plans: await listPublicPlans(),
    });
  }),
);

publicRouter.get(
  '/agents/:key',
  asyncHandler(async (req, res) => {
    const deployment = await getPublicDeployment(req.params.key);
    if (!deployment || deployment.deployment.status !== 'active') {
      throw ApiError.notFound('This agent link is not available');
    }
    if (deployment.agent.status === 'paused' || deployment.agent.status === 'archived') {
      throw ApiError.notFound('This agent is currently paused');
    }
    res.json({
      agent: {
        id: deployment.agent.id,
        name: deployment.agent.name,
        description: deployment.agent.description,
        avatarColor: deployment.agent.avatarColor,
      },
      deployment: {
        channel: deployment.deployment.channel,
        greeting: deployment.deployment.config?.greeting ?? null,
        themeColor: deployment.deployment.config?.themeColor ?? deployment.agent.avatarColor,
        title: deployment.deployment.config?.title ?? deployment.agent.name,
      },
    });
  }),
);

publicRouter.post(
  '/agents/:key/conversations',
  publicLimit,
  asyncHandler(async (req, res) => {
    const deployment = await getPublicDeployment(req.params.key);
    if (!deployment || deployment.deployment.status !== 'active') throw ApiError.notFound('This agent link is not available');
    if (!(await orgIsActiveSafe(deployment.agent.orgId))) throw ApiError.notFound('This agent link is not available');
    const conversationId = await createConversation(deployment.agent.orgId, {
      agentId: deployment.agent.id,
      channel: deployment.deployment.channel === 'widget' ? 'widget' : 'link',
      title: `Visitor · ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
    });
    res.status(201).json({ conversationId });
  }),
);

publicRouter.post(
  '/agents/:key/chat',
  publicLimit,
  asyncHandler(async (req, res) => {
    const deployment = await getPublicDeployment(req.params.key);
    if (!deployment || deployment.deployment.status !== 'active') throw ApiError.notFound('This agent link is not available');
    if (!(await orgIsActiveSafe(deployment.agent.orgId))) throw ApiError.notFound('This agent link is not available');
    if (deployment.agent.status !== 'active' && deployment.agent.status !== 'draft') {
      throw ApiError.notFound('This agent is currently paused');
    }
    const input = z
      .object({ message: z.string().min(1).max(4000), conversationId: z.string().uuid().optional() })
      .parse(req.body);

    let conversationId = input.conversationId;
    if (conversationId) {
      const owned = await dbOne(
        'SELECT id FROM conversations WHERE id = $1 AND agent_id = $2',
        [conversationId, deployment.agent.id],
      );
      if (!owned) conversationId = undefined;
    }
    if (!conversationId) {
      conversationId = await createConversation(deployment.agent.orgId, {
        agentId: deployment.agent.id,
        channel: deployment.deployment.channel === 'widget' ? 'widget' : 'link',
        title: `Visitor · ${clientIp(req)}`,
      });
    }

    const wantsStream = req.query.stream !== '0';
    if (!wantsStream) {
      const { text, events } = await runAgentTurn({
        orgId: deployment.agent.orgId,
        agentId: deployment.agent.id,
        conversationId,
        userId: null,
        channel: 'link',
        userMessage: input.message,
      });
      res.json({ conversationId, reply: text, events });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify({ type: 'conversation', conversationId })}\n\n`);
    const write = (payload: unknown) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    try {
      for await (const event of agentStream({
        orgId: deployment.agent.orgId,
        agentId: deployment.agent.id,
        conversationId,
        userId: null,
        channel: 'link',
        userMessage: input.message,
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

// Multi-tenant Integration Center webhook. One URL per registered bot, with
// Telegram's secret header checked before any update is claimed.
publicRouter.post(
  '/telegram-center/:botId',
  asyncHandler(async (req, res) => {
    const secret = req.headers['x-telegram-bot-api-secret-token'];
    if (typeof secret !== 'string' || !secret) throw ApiError.forbidden('Missing webhook secret.', 'webhook_secret_missing');
    res.json(await receiveWebhook(req.params.botId, secret, req.body));
  }),
);

publicRouter.post(
  '/telegram/:deploymentId',
  asyncHandler(async (req, res) => {
    const secret = req.headers['x-telegram-bot-api-secret-token'];
    if (typeof secret !== 'string' || !secret) throw ApiError.forbidden('Missing webhook secret.', 'webhook_secret_missing');
    const result = await handleTelegramUpdate(req.params.deploymentId, secret, req.body);
    res.json(result);
  }),
);

publicRouter.post(
  '/hooks/:publicKey',
  publicLimit,
  asyncHandler(async (req, res) => {
    const deployment = await getPublicDeployment(req.params.publicKey);
    if (!deployment || deployment.deployment.channel !== 'webhook' || deployment.deployment.status !== 'active') {
      throw ApiError.notFound('Unknown webhook');
    }
    const payload = req.body ?? {};
    const message = String(payload.message ?? payload.text ?? '').slice(0, 4000);
    if (!message) throw ApiError.badRequest('Provide a "message" field in the webhook body');
    const conversationId = await resolveExternalConversation(
      deployment.agent.orgId,
      deployment.agent.id,
      'api',
      `hook_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      'Webhook call',
    );
    const { text } = await runAgentTurn({
      orgId: deployment.agent.orgId,
      agentId: deployment.agent.id,
      conversationId,
      userId: null,
      channel: 'api',
      userMessage: message,
    });
    res.json({ reply: text, conversationId });
  }),
);

publicRouter.get(
  '/workflows/:token',
  asyncHandler(async (req, res) => {
    const workflow = await findWorkflowByWebhookToken(req.params.token);
    if (!workflow) throw ApiError.notFound('Unknown workflow webhook');
    res.json({ workflow: { id: workflow.id, name: workflow.name, enabled: workflow.is_enabled } });
  }),
);

publicRouter.post(
  '/workflows/:token',
  publicLimit,
  asyncHandler(async (req, res) => {
    const workflow = await findWorkflowByWebhookToken(req.params.token);
    if (!workflow) throw ApiError.notFound('Unknown workflow webhook');
    if (!workflow.is_enabled) throw ApiError.badRequest('This workflow is disabled');
    const jobId = await queueWorkflowRun(workflow.org_id, workflow.id, 'webhook', req.body ?? {});
    res.status(202).json({ queued: true, jobId });
  }),
);

export const widgetScriptHandler = (_req: any, res: any) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(`(function () {
  var current = document.currentScript;
  var key = current && current.getAttribute('data-agent-key');
  if (!key) { console.warn('[${BRAND.name}] widget: data-agent-key attribute is missing'); return; }
  var accent = current.getAttribute('data-color') || '#39FF14';
  var label = current.getAttribute('data-label') || 'Chat with us';
  var base = current.src ? new URL(current.src).origin : window.location.origin;
  var open = false;
  var frameWrap = document.createElement('div');
  frameWrap.style.cssText = 'position:fixed;right:20px;bottom:92px;width:380px;max-width:calc(100vw - 32px);height:560px;max-height:calc(100vh - 120px);border-radius:16px;overflow:hidden;box-shadow:0 24px 60px rgba(0,0,0,.45);display:none;z-index:2147483000;border:1px solid #26332A;background:#080B09';
  var frame = document.createElement('iframe');
  frame.src = base + '/embed/' + key;
  frame.style.cssText = 'width:100%;height:100%;border:0';
  frame.title = 'Agent chat';
  frameWrap.appendChild(frame);
  var button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.style.cssText = 'position:fixed;right:20px;bottom:20px;height:56px;padding:0 22px;border-radius:999px;border:0;cursor:pointer;font:600 15px/1 system-ui,sans-serif;color:#080B09;background:' + accent + ';box-shadow:0 12px 30px rgba(57,255,20,.25);z-index:2147483001';
  button.textContent = label;
  button.addEventListener('click', function () {
    open = !open;
    frameWrap.style.display = open ? 'block' : 'none';
    button.textContent = open ? 'Close' : label;
  });
  document.body.appendChild(frameWrap);
  document.body.appendChild(button);
})();`);
};

publicRouter.get('/widget.js', widgetScriptHandler);

/* ------------------------------ Public REST API ----------------------------- */

export const apiV1Router = Router();
apiV1Router.use(authenticateApiKey);

apiV1Router.get(
  '/agents',
  requireScope('agents:run'),
  asyncHandler(async (req, res) => {
    const agents = await withTenant({ orgId: req.auth.orgId! }, async (q) => {
      const { rows } = await q.query(
        `SELECT id, name, description, status, category, created_at FROM agents
         WHERE org_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC`,
        [req.auth.orgId!],
      );
      return rows;
    });
    res.json({ agents });
  }),
);

apiV1Router.post(
  '/agents/:agentId/chat',
  requireScope('agents:run'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ message: z.string().min(1).max(20000), conversationId: z.string().uuid().optional() })
      .parse(req.body);
    let conversationId = input.conversationId;
    if (conversationId) {
      const owned = await dbOne('SELECT id FROM conversations WHERE id = $1 AND org_id = $2', [
        conversationId,
        req.auth.orgId!,
      ]);
      if (!owned) conversationId = undefined;
    }
    if (!conversationId) {
      conversationId = await createConversation(req.auth.orgId!, {
        agentId: req.params.agentId,
        channel: 'api',
        title: 'API conversation',
      });
    }
    const { text, events } = await runAgentTurn({
      orgId: req.auth.orgId!,
      agentId: req.params.agentId,
      conversationId,
      userId: null,
      channel: 'api',
      userMessage: input.message,
    });
    res.json({
      conversationId,
      reply: text,
      approvalRequired: events.some((event) => event.type === 'approval_required'),
      usage: events.find((event) => event.type === 'usage') ?? null,
    });
  }),
);

apiV1Router.get(
  '/conversations/:id',
  requireScope('agents:run'),
  asyncHandler(async (req, res) => {
    const data = await withTenant({ orgId: req.auth.orgId! }, async (q) => {
      const conversation = await q.query('SELECT id, agent_id, channel, title, created_at FROM conversations WHERE id = $1 AND org_id = $2', [
        req.params.id,
        req.auth.orgId!,
      ]);
      if (!conversation.rows.length) throw ApiError.notFound('Conversation not found');
      const messages = await q.query(
        'SELECT role, content, created_at FROM messages WHERE conversation_id = $1 ORDER BY created_at',
        [req.params.id],
      );
      return { conversation: conversation.rows[0], messages: messages.rows };
    });
    res.json(data);
  }),
);

apiV1Router.get(
  '/usage',
  requireScope('usage:read'),
  asyncHandler(async (req, res) => {
    const rows = await dbQuery(
      `SELECT kind, COALESCE(SUM(quantity),0) AS total FROM usage_records
       WHERE org_id = $1 AND created_at >= date_trunc('month', now()) GROUP BY kind`,
      [req.auth.orgId!],
    );
    res.json({ usage: rows.rows, appUrl: config.appUrl });
  }),
);
