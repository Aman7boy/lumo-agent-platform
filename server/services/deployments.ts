import { config } from '../config.js';
import { dbOne, withTenant } from '../db/index.js';
import { decryptSecret, encryptSecret, randomToken } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';
import { requestJson } from '../lib/http.js';
import { recordAudit } from '../lib/audit.js';
import { logger } from '../lib/logger.js';
import { BRAND } from '../../shared/brand.js';
import { runAgentTurn } from './chat.js';
import { resolveExternalConversation } from './conversations.js';

export type DeploymentChannel = 'link' | 'widget' | 'telegram' | 'api' | 'webhook';

const CHANNEL_LABELS: Record<DeploymentChannel, string> = {
  link: 'Shareable link',
  widget: 'Website widget',
  telegram: 'Telegram bot',
  api: 'Custom API',
  webhook: 'Incoming webhook',
};

export function deploymentLabels() {
  return CHANNEL_LABELS;
}

export async function listDeployments(orgId: string, agentId?: string) {
  return withTenant({ orgId }, async (q) => {
    const params: unknown[] = [orgId];
    let where = 'd.org_id = $1';
    if (agentId) {
      params.push(agentId);
      where += ` AND d.agent_id = $2`;
    }
    const { rows } = await q.query(
      `SELECT d.id, d.agent_id, d.channel, d.status, d.public_key, d.config, d.last_error, d.last_activity_at,
              d.created_at, a.name AS agent_name
       FROM deployments d JOIN agents a ON a.id = d.agent_id
       WHERE ${where} ORDER BY d.created_at DESC`,
      params,
    );
    return rows.map((row: any) => ({
      id: row.id,
      agentId: row.agent_id,
      agentName: row.agent_name,
      channel: row.channel,
      status: row.status,
      publicKey: row.public_key,
      config: row.config,
      lastError: row.last_error,
      lastActivityAt: row.last_activity_at,
      createdAt: row.created_at,
      publicUrl:
        row.channel === 'link' || row.channel === 'widget'
          ? `${config.appUrl.replace(/\/$/, '')}/chat/${row.public_key}`
          : row.channel === 'telegram'
            ? row.config?.bot_username
              ? `https://t.me/${String(row.config.bot_username).replace(/^@/, '')}`
              : null
            : null,
    }));
  });
}

export async function createDeployment(
  orgId: string,
  userId: string,
  input: { agentId: string; channel: DeploymentChannel; config?: Record<string, any> },
) {
  const allowed: DeploymentChannel[] = ['link', 'widget', 'telegram', 'api', 'webhook'];
  if (!allowed.includes(input.channel)) throw ApiError.badRequest('Unsupported deployment channel');
  if (input.channel === 'telegram') {
    throw ApiError.badRequest('Connect a Telegram bot with its bot token instead of creating it manually');
  }
  return withTenant({ orgId, userId }, async (q) => {
    const agent = await q.query('SELECT id, status FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [
      input.agentId,
      orgId,
    ]);
    if (!agent.rows.length) throw ApiError.notFound('Agent not found');
    const publicKey = randomToken(18);
    const { rows } = await q.query<{ id: string; public_key: string }>(
      `INSERT INTO deployments (org_id, agent_id, channel, config, public_key, status)
       VALUES ($1,$2,$3,$4,$5,'active')
       ON CONFLICT (agent_id, channel) DO UPDATE SET config = EXCLUDED.config, status = 'active', updated_at = now()
       RETURNING id, public_key`,
      [orgId, input.agentId, input.channel, JSON.stringify(input.config ?? {}), publicKey],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'deployment.created',
      resourceType: 'deployment',
      resourceId: rows[0]!.id,
      metadata: { channel: input.channel, agentId: input.agentId },
    });
    const base = config.appUrl.replace(/\/$/, '');
    return {
      id: rows[0]!.id,
      publicKey: rows[0]!.public_key,
      publicUrl:
        input.channel === 'api'
          ? `${base}/api/v1/agents/${input.agentId}/chat`
          : input.channel === 'webhook'
            ? `${base}/api/public/hooks/${rows[0]!.public_key}`
            : `${base}/chat/${rows[0]!.public_key}`,
    };
  });
}

export async function updateDeployment(
  orgId: string,
  userId: string,
  deploymentId: string,
  patch: { status?: 'active' | 'disabled'; config?: Record<string, any> },
) {
  return withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `UPDATE deployments SET status = COALESCE($3, status), config = COALESCE($4, config), updated_at = now()
       WHERE id = $1 AND org_id = $2`,
      [deploymentId, orgId, patch.status ?? null, patch.config ? JSON.stringify(patch.config) : null],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'deployment.updated',
      resourceType: 'deployment',
      resourceId: deploymentId,
    });
  });
}

export async function deleteDeployment(orgId: string, userId: string, deploymentId: string) {
  const deployment = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM deployments WHERE id = $1 AND org_id = $2', [deploymentId, orgId]);
    return rows[0] ?? null;
  });
  if (!deployment) throw ApiError.notFound('Deployment not found');
  if (deployment.channel === 'telegram' && deployment.secret_enc) {
    await unregisterTelegramWebhook(deploymentId).catch(() => {});
  }
  await withTenant({ orgId, userId }, async (q) => {
    await q.query('DELETE FROM deployments WHERE id = $1', [deploymentId]);
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'deployment.deleted',
      resourceType: 'deployment',
      resourceId: deploymentId,
    });
  });
}

export interface PublicAgent {
  agent: { id: string; name: string; description: string | null; avatarColor: string; status: string; orgId: string };
  deployment: { id: string; channel: string; config: Record<string, any>; status: string };
}

export async function getPublicDeployment(publicKey: string): Promise<PublicAgent | null> {
  const row = await dbOne<any>(
    `SELECT d.id, d.channel, d.config, d.status, d.org_id, a.id AS agent_id, a.name, a.description, a.avatar_color, a.status AS agent_status
     FROM deployments d JOIN agents a ON a.id = d.agent_id
     WHERE d.public_key = $1 AND a.deleted_at IS NULL`,
    [publicKey],
  );
  if (!row) return null;
  return {
    agent: {
      id: row.agent_id,
      name: row.name,
      description: row.description,
      avatarColor: row.avatar_color,
      status: row.agent_status,
      orgId: row.org_id,
    },
    deployment: { id: row.id, channel: row.channel, config: row.config ?? {}, status: row.status },
  };
}

export async function touchDeployment(deploymentId: string) {
  await withTenant(
    { orgId: (await dbOne<{ org_id: string }>('SELECT org_id FROM deployments WHERE id = $1', [deploymentId]))!.org_id },
    async (q) => {
      await q.query('UPDATE deployments SET last_activity_at = now() WHERE id = $1', [deploymentId]);
    },
  );
}

/** Telegram bot connection: verifies the token with getMe, stores it encrypted
 *  and registers the webhook. Registration failures are surfaced honestly. */
export async function connectTelegram(orgId: string, userId: string, agentId: string, botToken: string) {
  const token = botToken.trim();
  if (!token) throw ApiError.badRequest('Bot token is required');
  const me = await requestJson(`https://api.telegram.org/bot${token}/getMe`, { timeoutMs: 15000 });
  if (!me.ok) {
    throw ApiError.badRequest(
      `Telegram rejected the bot token: ${me.data?.description ?? `HTTP ${me.status}`}`,
    );
  }
  const username = me.data?.result?.username as string | undefined;

  return withTenant({ orgId, userId }, async (q) => {
    const agent = await q.query('SELECT id FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [agentId, orgId]);
    if (!agent.rows.length) throw ApiError.notFound('Agent not found');
    const publicKey = randomToken(12);
    const webhookSecret = randomToken(24);
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO deployments (org_id, agent_id, channel, config, public_key, secret_enc, status)
       VALUES ($1,$2,'telegram',$3,$4,$5,'active')
       ON CONFLICT (agent_id, channel) DO UPDATE
         SET config = EXCLUDED.config, secret_enc = EXCLUDED.secret_enc, status = 'active', updated_at = now()
       RETURNING id`,
      [orgId, agentId, JSON.stringify({ bot_username: username ?? null }), publicKey, encryptSecret(token)],
    );
    const deploymentId = rows[0]!.id;
    await q.query(
      `INSERT INTO deployments (org_id, agent_id, channel, config, public_key, status)
       VALUES ($1,$2,'link','{}',$3,'active') ON CONFLICT (agent_id, channel) DO NOTHING`,
      [orgId, agentId, randomToken(18)],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'deployment.telegram_connected',
      resourceType: 'deployment',
      resourceId: deploymentId,
      metadata: { username },
    });
    return { id: deploymentId, username, webhookSecret };
  }).then(async (result) => {
    const webhookUrl = `${config.appUrl.replace(/\/$/, '')}/api/public/telegram/${result.id}`;
    const registration = await registerTelegramWebhook(result.id, webhookUrl);
    return {
      ...result,
      webhookUrl,
      webhookRegistered: registration.ok,
      webhookError: registration.ok ? null : registration.error,
    };
  });
}

export async function registerTelegramWebhook(deploymentId: string, webhookUrl: string) {
  const deployment = await dbOne<any>('SELECT * FROM deployments WHERE id = $1 AND channel = $2', [deploymentId, 'telegram']);
  if (!deployment?.secret_enc) return { ok: false, error: 'Telegram bot is not connected' };
  const token = decryptSecret(deployment.secret_enc);
  const secret = deployment.config?.webhook_secret ?? randomToken(24);
  const response = await requestJson(`https://api.telegram.org/bot${token}/setWebhook`, {
    method: 'POST',
    body: {
      url: webhookUrl,
      secret_token: secret,
      allowed_updates: ['message', 'edited_message'],
    },
    timeoutMs: 15000,
  });
  const ok = Boolean(response.data?.ok);
  const error = ok ? null : (response.data?.description ?? `HTTP ${response.status}`);
  await withTenant({ orgId: deployment.org_id }, async (q) => {
    await q.query(
      `UPDATE deployments SET config = $2, last_error = $3, status = $4, updated_at = now() WHERE id = $1`,
      [
        deploymentId,
        JSON.stringify({ ...(deployment.config ?? {}), webhook_secret: secret, webhook_url: webhookUrl }),
        error,
        ok ? 'active' : 'error',
      ],
    );
  });
  return { ok, error };
}

export async function unregisterTelegramWebhook(deploymentId: string) {
  const deployment = await dbOne<any>('SELECT * FROM deployments WHERE id = $1 AND channel = $2', [deploymentId, 'telegram']);
  if (!deployment?.secret_enc) return;
  const token = decryptSecret(deployment.secret_enc);
  await requestJson(`https://api.telegram.org/bot${token}/deleteWebhook`, { timeoutMs: 15000 }).catch(() => {});
}

export async function handleTelegramUpdate(deploymentId: string, secret: string, update: any) {
  const deployment = await dbOne<any>('SELECT * FROM deployments WHERE id = $1 AND channel = $2', [deploymentId, 'telegram']);
  if (!deployment) throw ApiError.notFound('Deployment not found');
  const expected = deployment.config?.webhook_secret;
  if (!expected || expected !== secret) throw ApiError.forbidden('Invalid Telegram webhook secret');
  if (deployment.status !== 'active') return { ignored: true };
  if (!deployment.secret_enc) throw ApiError.badRequest('Telegram bot token missing');

  const message = update?.message ?? update?.edited_message;
  const text: string | undefined = message?.text;
  const chatId = message?.chat?.id;
  if (!text || !chatId) return { ignored: true };

  const conversationId = await resolveExternalConversation(
    deployment.org_id,
    deployment.agent_id,
    'telegram',
    String(chatId),
    message?.chat?.title ?? message?.from?.first_name ?? 'Telegram chat',
  );

  const { text: reply, events } = await runAgentTurn({
    orgId: deployment.org_id,
    agentId: deployment.agent_id,
    conversationId,
    userId: null,
    channel: 'telegram',
    userMessage: text,
  });

  const approval = events.find((event) => event.type === 'approval_required');
  const body = approval
    ? `This request needs approval in the ${BRAND.name} dashboard before it can run. A workspace member has been notified.`
    : reply.trim() || 'I could not produce a reply.';

  const token = decryptSecret(deployment.secret_enc);
  const send = await requestJson(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    body: { chat_id: chatId, text: body.slice(0, 4000) },
    timeoutMs: 20000,
  });
  if (!send.ok) {
    const error = send.data?.description ?? `HTTP ${send.status}`;
    await withTenant({ orgId: deployment.org_id }, async (q) => {
      await q.query('UPDATE deployments SET last_error = $2 WHERE id = $1', [deploymentId, String(error).slice(0, 500)]);
    });
    logger.warn('telegram send failed', { deploymentId, error });
  } else {
    await touchDeployment(deploymentId);
  }
  return { ok: true };
}

export async function sendTelegramMessage(orgId: string, agentId: string, chatId: string, text: string) {
  const deployment = await dbOne<any>(
    `SELECT * FROM deployments WHERE org_id = $1 AND agent_id = $2 AND channel = 'telegram'`,
    [orgId, agentId],
  );
  if (!deployment?.secret_enc) throw ApiError.badRequest('This agent has no connected Telegram bot');
  const token = decryptSecret(deployment.secret_enc);
  const response = await requestJson(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    body: { chat_id: chatId, text: text.slice(0, 4000) },
    timeoutMs: 20000,
  });
  if (!response.ok) throw ApiError.upstream(`Telegram refused the message: ${response.data?.description ?? response.status}`);
  await touchDeployment(deployment.id);
  return { ok: true };
}
