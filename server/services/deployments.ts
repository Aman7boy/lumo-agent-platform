import { config } from '../config.js';
import { dbOne, dbQuery, withTenant } from '../db/index.js';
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
function telegramApiBase(): string {
  return (process.env.TELEGRAM_API_BASE ?? 'https://api.telegram.org').replace(/\/+$/, '');
}

export async function connectTelegram(orgId: string, userId: string, agentId: string, botToken: string) {
  const token = botToken.trim();
  if (!token) throw ApiError.badRequest('Bot token is required');
  const me = await requestJson(`${telegramApiBase()}/bot${token}/getMe`, { timeoutMs: 15000 });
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
  const response = await requestJson(`${telegramApiBase()}/bot${token}/setWebhook`, {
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
  await requestJson(`${telegramApiBase()}/bot${token}/deleteWebhook`, { timeoutMs: 15000 }).catch(() => {});
}

export async function handleTelegramUpdate(deploymentId: string, secret: string, update: any) {
  const deployment = await dbOne<any>('SELECT * FROM deployments WHERE id = $1 AND channel = $2', [deploymentId, 'telegram']);
  if (!deployment) throw ApiError.notFound('Deployment not found');
  const expected = deployment.config?.webhook_secret;
  if (!expected || expected !== secret) throw ApiError.forbidden('Invalid Telegram webhook secret.', 'webhook_secret_invalid');
  if (deployment.status !== 'active') return { ignored: true };
  if (!deployment.secret_enc) throw ApiError.badRequest('Telegram bot token missing');

  // Suspension stops Telegram processing for the whole workspace.
  const org = await dbOne<{ status: string; deletion_status: string }>(
    'SELECT status, deletion_status FROM organizations WHERE id = $1',
    [deployment.org_id],
  );
  if (!org || org.status !== 'active' || org.deletion_status !== 'none') {
    return { ignored: true, reason: 'workspace_unavailable' };
  }

  // --- Telegram interactive menu handling ---
  // Route callback queries and /start command to the menu system before
  // running the agent. This keeps the existing agent flow for all other messages.
  const botToken = decryptSecret(deployment.secret_enc);
  const telegramMenu = await import('./telegram-menu.js').catch(() => null);

  // Handle callback_query (inline button press).
  if (update?.callback_query && telegramMenu) {
    const cq = update.callback_query;
    const cqChatId = String(cq?.message?.chat?.id ?? '');
    const cqData = String(cq?.data ?? '');
    const cqId = String(cq?.id ?? '');
    if (cqChatId && cqData) {
      const ctx = {
        deploymentId,
        orgId: deployment.org_id,
        agentId: deployment.agent_id,
        botToken,
        chatId: cqChatId,
        userId: null,
      };
      await telegramMenu.handleCallbackQuery(ctx, cqId, cqData);
      return { ok: true, handled: 'callback_query' };
    }
  }

  const message = update?.message ?? update?.edited_message;
  const incomingText: string | undefined = message?.text;

  // Handle /start command - show main menu.
  if (incomingText === '/start' && telegramMenu) {
    const chatId = String(message?.chat?.id ?? '');
    if (chatId) {
      const ctx = {
        deploymentId,
        orgId: deployment.org_id,
        agentId: deployment.agent_id,
        botToken,
        chatId,
        userId: null,
      };
      await telegramMenu.handleStart(ctx);
      // Claim update_id for dedup.
      if (typeof update?.update_id === 'number') {
        await dbQuery(
          `INSERT INTO telegram_update_receipts (org_id, deployment_id, update_id) VALUES ($1, $2, $3)
           ON CONFLICT (deployment_id, update_id) DO NOTHING`,
          [deployment.org_id, deploymentId, update.update_id],
        );
      }
      return { ok: true, handled: 'start_menu' };
    }
  }

  // Handle /help command.
  if (incomingText === '/help' && telegramMenu) {
    const chatId = String(message?.chat?.id ?? '');
    if (chatId) {
      const ctx = {
        deploymentId,
        orgId: deployment.org_id,
        agentId: deployment.agent_id,
        botToken,
        chatId,
        userId: null,
      };
      await telegramMenu.handleMenuCallback(ctx, 'help');
      if (typeof update?.update_id === 'number') {
        await dbQuery(
          `INSERT INTO telegram_update_receipts (org_id, deployment_id, update_id) VALUES ($1, $2, $3)
           ON CONFLICT (deployment_id, update_id) DO NOTHING`,
          [deployment.org_id, deploymentId, update.update_id],
        );
      }
      return { ok: true, handled: 'help_menu' };
    }
  }

  // Handle voice messages - STT transcription before agent turn
  if ((message?.voice || message?.audio) && telegramMenu) {
    const chatId = String(message?.chat?.id ?? '');
    const fileId = message?.voice?.file_id ?? message?.audio?.file_id;
    const duration = message?.voice?.duration ?? message?.audio?.duration;
    if (chatId && fileId) {
      const ctx = {
        deploymentId,
        orgId: deployment.org_id,
        agentId: deployment.agent_id,
        botToken,
        chatId,
        userId: null,
      };
      await telegramMenu.processVoiceMessage(ctx, fileId, duration);
      // Claim update_id for dedup.
      if (typeof update?.update_id === 'number') {
        await dbQuery(
          `INSERT INTO telegram_update_receipts (org_id, deployment_id, update_id) VALUES ($1, $2, $3)
           ON CONFLICT (deployment_id, update_id) DO NOTHING`,
          [deployment.org_id, deploymentId, update.update_id],
        );
      }
      return { ok: true, handled: 'voice_stt' };
    }
  }

  // Telegram retries redeliver the same update. Claiming the update_id first
  // makes a duplicate retry a no-op instead of a second agent turn.
  const updateId = update?.update_id;
  if (typeof updateId === 'number') {
    const claim = await dbQuery(
      `INSERT INTO telegram_update_receipts (org_id, deployment_id, update_id) VALUES ($1, $2, $3)
       ON CONFLICT (deployment_id, update_id) DO NOTHING`,
      [deployment.org_id, deploymentId, updateId],
    );
    if (!claim.rowCount) return { ignored: true, reason: 'duplicate_update' };
  }

  // Identify the message (for regular text) or the top-level message in media messages.
  // (already extracted above for menu routing)
  // Media group / album support: use the first message in the group.
  const mediaGroupId = update?.message?.media_group_id ?? update?.edited_message?.media_group_id;
  if (mediaGroupId && message && message.message_id !== mediaGroupId) {
    // This is not the first message in the group; skip processing to avoid duplicates.
    // The first message will be processed when it arrives.
    return { ignored: true, reason: 'media_group_not_first' };
  }

  // --- Extract common fields regardless of message type ---
  const chatId = message?.chat?.id;
  const sender = message?.from ?? message?.sender ?? {};
  const senderId = String(sender?.id ?? '');
  const senderFirstName = sender?.first_name;
  const senderLastName = sender?.last_name;
  const senderUsername = sender?.username;
  const chatTitle = message?.chat?.title;
  const date = message?.date;

  // --- Persist message / attachment metadata ---
  // Determine the primary content type and relevant attachment info.
  let attachmentInfo = extractTelegramAttachmentInfo(message, mediaGroupId);

  // For text messages without media, still create a minimal attachment record.
  if (!attachmentInfo && message?.text) {
    await withTenant({ orgId: deployment.org_id }, async (q) => {
      await q.query(
        `INSERT INTO telegram_attachments
         (org_id, conversation_id, message_id, telegram_file_id, telegram_unique_id, 
          original_filename, mime_type, file_size_bytes, file_category, storage_object_key, 
          processing_status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          deployment.org_id,
          null,
          message.message_id,
          null,
          null,
          null,
          null,
          null,
          null,
          'pending',
          null,
        ],
      );
    });
  }

  // Extracted Telegram document content is attached to the same agent turn, so
  // the reply is grounded in the real scan instead of a filename only.
  let telegramDocumentContext = '';

  // Resolve or create the conversation based on chat identifier.
  const conversationId = await resolveExternalConversation(
    deployment.org_id,
    deployment.agent_id,
    'telegram',
    String(chatId),
    chatTitle ?? senderFirstName ?? 'Telegram chat',
  );

  // Persist the message attachment record with full metadata.
  if (attachmentInfo) {
    const attachmentId = await withTenant({ orgId: deployment.org_id }, async (q) => {
      const { rows } = await q.query<{ id: string }>(
        `INSERT INTO telegram_attachments
         (org_id, conversation_id, message_id, telegram_file_id, telegram_unique_id, 
          original_filename, mime_type, file_size_bytes, file_category, storage_object_key, 
          processing_status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         RETURNING id`,
        [
          deployment.org_id,
          conversationId,
          message.message_id,
          attachmentInfo.telegramFileId,
          attachmentInfo.telegramUniqueId,
          attachmentInfo.originalFilename,
          attachmentInfo.mimeType,
          attachmentInfo.fileSizeBytes,
          attachmentInfo.fileCategory,
          attachmentInfo.storageObjectKey,
          'pending',
          null,
        ],
      );
      return rows[0]?.id ?? null;
    });

    // Supported attachments are scanned automatically by default. The file is
    // downloaded, validated, stored privately, processed and the extracted
    // content is handed to the same agent turn below.
    const extractable = attachmentInfo.fileCategory === 'document' || attachmentInfo.fileCategory === 'image';
    if (extractable && attachmentInfo.telegramFileId && attachmentId) {
      await sendTelegramChatMessage(deployment, chatId, 'Document received. Scanning and extracting its contents…');
      try {
        const { ingestTelegramAttachment } = await import('./ocr/index.js');
        const scanned = await ingestTelegramAttachment({
          orgId: deployment.org_id,
          deploymentId,
          fileId: String(attachmentInfo.telegramFileId),
          filename: attachmentInfo.originalFilename ?? `${attachmentInfo.fileCategory}-${message.message_id}`,
          mimeType: attachmentInfo.mimeType ?? 'application/octet-stream',
          attachmentId,
          messageId: String(message.message_id),
          chatId: chatId ? String(chatId) : null,
        });
        if (scanned) telegramDocumentContext = scanned.context;
      } catch (error) {
        telegramDocumentContext = `[Document] The file was received but could not be scanned: ${(error as Error).message}. Explain this honestly to the user and suggest a clearer photo or a supported format.`;
      }
    }
  }

  // --- Handle different message types ---
  // Text message (with optional caption)
  const text: string | undefined = message?.text;
  const caption: string | undefined = message?.caption;

  // Photo message
  const photos = message?.photos;
  // Document message
  const document = message?.document;
  // Video message
  const video = message?.video;
  // Video note message
  const video_note = message?.video_note;
  // Audio message
  const audio = message?.audio;
  // Voice message
  const voice = message?.voice;
  // Animation/GIF
  const animation = message?.animation;
  // Sticker
  const sticker = message?.sticker;
  // Contact
  const contact = message?.contact;
  // Location
  const location = message?.location;
  // New forward_date for forwarded messages
  const forwardInfo = message?.forward_info;

  // If there's no text and no supported media type, ignore this update.
  const hasSupportedContent = !!(
    text || photos || document || video || video_note || audio || voice || animation || sticker || contact || location
  );
  if (!hasSupportedContent) return { ignored: true };

  // --- Run the agent turn with appropriate user message content ---
  // For non-text messages, we pass a structured description so the agent
  // knows what type of content was received.
  const userMessageContent = [
    buildTelegramUserMessage(
      { text, caption, photos, document, video, video_note, audio, voice, animation, sticker, contact, location },
      mediaGroupId
    ),
    telegramDocumentContext,
  ]
    .filter(Boolean)
    .join('\n\n');

  const { text: reply, events } = await runAgentTurn({
    orgId: deployment.org_id,
    agentId: deployment.agent_id,
    conversationId,
    userId: null,
    channel: 'telegram',
    userMessage: userMessageContent,
  });

  const approval = events.find((event) => event.type === 'approval_required');
  // Determine the reply based on what type of content was received.
  let body: string;
  if (approval) {
    body = `This request needs approval in the ${BRAND.name} dashboard before it can run. A workspace member has been notified.`;
  } else if (text) {
    body = (reply ?? '').trim() || 'I could not produce a reply.';
  } else {
    // Non-text media: summarize what was received and let the agent reply.
    body = reply ?? summarizeTelegramContent(
      { text, caption, photos, document, video, video_note, audio, voice, animation, sticker, contact, location },
      mediaGroupId
    );
  }

  // --- Send the response back to Telegram ---
  const token = decryptSecret(deployment.secret_enc);
  // Determine the chat ID to reply in: use the original message's chat.
  const replyChatId = chatId ?? (message?.forward_from?.chat?.id ?? null);
  if (replyChatId) {
    // For media groups, we may need to send to the original chat.
    const sendMethod = determineTelegramSendMethod(
      { text, caption, photos, document, video, video_note, audio, voice, animation, sticker, contact, location },
      mediaGroupId
    );
    await sendTelegramResponse(token, replyChatId, body, sendMethod);
  }
  else {
    // Fallback: try to send to the chat ID from the message.
    if (chatId) {
      await sendTelegramMessage(deployment.orgId, deployment.agentId, chatId, String(body).slice(0, 4000));
    }
  }

  await touchDeployment(deploymentId);
  return { ok: true };
}

async function sendTelegramChatMessage(deployment: any, chatId: unknown, text: string) {
  if (!chatId || !deployment?.secret_enc) return;
  const token = decryptSecret(deployment.secret_enc);
  await requestJson(`${telegramApiBase()}/bot${token}/sendMessage`, {
    method: 'POST',
    body: { chat_id: String(chatId), text: text.slice(0, 3900) },
    timeoutMs: 20000,
  }).catch(() => {});
}

export async function sendTelegramMessage(orgId: string, agentId: string, chatId: string, text: string) {
  const deployment = await dbOne<any>(
    `SELECT * FROM deployments WHERE org_id = $1 AND agent_id = $2 AND channel = 'telegram'`,
    [orgId, agentId],
  );
  if (!deployment?.secret_enc) throw ApiError.badRequest('This agent has no connected Telegram bot');
  const token = decryptSecret(deployment.secret_enc);
  const response = await requestJson(`${telegramApiBase()}/bot${token}/sendMessage`, {
    method: 'POST',
    body: { chat_id: chatId, text: text.slice(0, 4000) },
    timeoutMs: 20000,
  });
  if (!response.ok) throw ApiError.upstream(`Telegram refused the message: ${response.data?.description ?? response.status}`);
  await touchDeployment(deployment.id);
  return { ok: true };
}

/** Extract attachment info from a Telegram message (any type). */
function extractTelegramAttachmentInfo(
  message: any,
  mediaGroupId?: string | number,
): { telegramFileId: number | null; telegramUniqueId: string | null; originalFilename: string | null; mimeType: string | null; fileSizeBytes: number | null; fileCategory: string | null; storageObjectKey: string | null } {
  // Photo message
  if (message?.photos && message?.photos.length) {
    const photo = message.photos[message.photos.length - 1]; // highest resolution
    return {
      telegramFileId: photo.file_id ?? null,
      telegramUniqueId: photo.file_unique_id ?? null,
      originalFilename: null,
      mimeType: photo.mime_type ?? 'image/' + (photo.file_unique_id ? guessImageType(photo.file_unique_id) : 'jpeg'),
      fileSizeBytes: photo.file_size ?? null,
      fileCategory: 'image',
      storageObjectKey: `telegram/photo/${message.message_id}/${photo.file_unique_id}`, // will be generated on download
    };
  }

  // Document message
  if (message?.document) {
    const doc = message.document;
    const fileName = doc.file_name ?? null;
    // Validate MIME type and filename for security
    let mimeType = doc.mime_type;
    if (mimeType) {
      // Whitelist safe MIME types
      const safeTypes = ['application/pdf', 'image/', 'video/', 'audio/', 'text/'];
      const isSafe = safeTypes.some((st) => mimeType.startsWith(st));
      if (!isSafe) mimeType = 'application/octet-stream';
    }
    // Validate filename for path traversal
    let fileNameSafe = fileName;
    if (fileNameSafe) {
      fileNameSafe = fileNameSafe.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 255);
      if (!fileNameSafe) fileNameSafe = null;
    }
    return {
      telegramFileId: doc.file_id ?? null,
      telegramUniqueId: doc.file_unique_id ?? null,
      originalFilename: fileNameSafe,
      mimeType: mimeType ?? 'application/octet-stream',
      fileSizeBytes: doc.file_size ?? null,
      fileCategory: 'document',
      storageObjectKey: `telegram/document/${doc.file_unique_id}/${fileNameSafe ?? 'unnamed'}`, // will be generated on download
    };
  }

  // Video message
  if (message?.video) {
    const vid = message.video;
    return {
      telegramFileId: vid.file_id ?? null,
      telegramUniqueId: vid.file_unique_id ?? null,
      originalFilename: null,
      mimeType: vid.mime_type ?? 'video/mp4',
      fileSizeBytes: vid.file_size ?? null,
      fileCategory: 'video',
      storageObjectKey: `telegram/video/${vid.file_unique_id}`, // will be generated on download
    };
  }

  // Video note message
  if (message?.video_note) {
    const note = message.video_note;
    return {
      telegramFileId: note.file_id ?? null,
      telegramUniqueId: note.file_unique_id ?? null,
      originalFilename: null,
      mimeType: note.mime_type ?? 'video/mp4',
      fileSizeBytes: note.file_size ?? null,
      fileCategory: 'video_note',
      storageObjectKey: `telegram/videonote/${note.file_unique_id}`, // will be generated on download
    };
  }

  // Audio message
  if (message?.audio) {
    const aud = message.audio;
    return {
      telegramFileId: aud.file_id ?? null,
      telegramUniqueId: aud.file_unique_id ?? null,
      originalFilename: null,
      mimeType: aud.mime_type ?? 'audio/mp3',
      fileSizeBytes: aud.file_size ?? null,
      fileCategory: 'audio',
      storageObjectKey: `telegram/audio/${aud.file_unique_id}`, // will be generated on download
    };
  }

  // Voice message
  if (message?.voice) {
    const vox = message.voice;
    return {
      telegramFileId: vox.file_id ?? null,
      telegramUniqueId: vox.file_unique_id ?? null,
      originalFilename: null,
      mimeType: vox.mime_type ?? 'audio/ogg',
      fileSizeBytes: vox.file_size ?? null,
      fileCategory: 'voice',
      storageObjectKey: `telegram/voice/${vox.file_unique_id}`, // will be generated on download
    };
  }

  // Animation/GIF
  if (message?.animation) {
    const anim = message.animation;
    return {
      telegramFileId: anim.file_id ?? null,
      telegramUniqueId: anim.file_unique_id ?? null,
      originalFilename: null,
      mimeType: anim.mime_type ?? 'image/gif',
      fileSizeBytes: anim.file_size ?? null,
      fileCategory: 'animation',
      storageObjectKey: `telegram/animation/${anim.file_unique_id}`, // will be generated on download
    };
  }

  // Sticker
  if (message?.sticker) {
    const sticker = message.sticker;
    return {
      telegramFileId: sticker.file_id ?? null,
      telegramUniqueId: sticker.file_unique_id ?? null,
      originalFilename: null,
      mimeType: sticker.mime_type ?? 'application/sticker',
      fileSizeBytes: sticker.file_size ?? null,
      fileCategory: 'sticker',
      storageObjectKey: `telegram/sticker/${sticker.file_unique_id}`, // will be generated on download
    };
  }

  // Contact message
  if (message?.contact) {
    const cnt = message.contact;
    return {
      telegramFileId: null,
      telegramUniqueId: null,
      originalFilename: null,
      mimeType: null,
      fileSizeBytes: null,
      fileCategory: 'contact',
      storageObjectKey: `telegram/contact/${cnt.user_id}`, // metadata only
    };
  }

  // Location message
  if (message?.location) {
    const loc = message.location;
    return {
      telegramFileId: null,
      telegramUniqueId: null,
      originalFilename: null,
      mimeType: null,
      fileSizeBytes: null,
      fileCategory: 'location',
      storageObjectKey: `telegram/location/${loc.latitude},${loc.longitude}`, // metadata only
    };
  }

  // Fallback: return a minimal pending record.
  return {
    telegramFileId: null,
    telegramUniqueId: null,
    originalFilename: null,
    mimeType: null,
    fileSizeBytes: null,
    fileCategory: 'unknown',
    storageObjectKey: null,
  };
}

/** Guess image MIME type from file_unique_id pattern (best-effort). */
function guessImageType(uniqueId: string): string {
  // Telegram file_unique_id patterns can hint at the type, but we default to jpeg.
  // This is only used as a fallback when mime_type is missing.
  return 'jpeg';
}

/** Build a human-readable summary of Telegram user message content for the AI agent. */
function buildTelegramUserMessage(
  content: {
    text?: string;
    caption?: string;
    photos?: any[];
    document?: any;
    video?: any;
    video_note?: any;
    audio?: any;
    voice?: any;
    animation?: any;
    sticker?: any;
    contact?: any;
    location?: any;
  },
  mediaGroupId?: string | number,
): string {
  const parts: string[] = [];
  if (content.text) parts.push(`Text: ${content.text}`);
  if (content.caption) parts.push(`Caption: ${content.caption}`);
  if (content.photos && content.photos.length) parts.push(`Photo(s): ${content.photos.length} image(s)`);
  if (content.document) parts.push(`Document: ${content.document.file_name ?? 'unnamed'} (${content.document.file_size ?? '?'} bytes)`);
  if (content.video) parts.push(`Video: ${content.video.file_size ?? '?'} bytes`);
  if (content.video_note) parts.push(`Video note: ${content.video_note.file_size ?? '?'} bytes`);
  if (content.audio) parts.push(`Audio: ${content.audio.file_size ?? '?'} bytes`);
  if (content.voice) parts.push(`Voice: ${content.voice.file_size ?? '?'} bytes`);
  if (content.animation) parts.push(`Animation/GIF: ${content.animation.file_size ?? '?'} bytes`);
  if (content.sticker) parts.push(`Sticker`);
  if (content.contact) parts.push(`Contact: ${content.contact.first_name ?? 'unknown'}${content.contact.last_name ? ' ' + content.contact.last_name : ''}`);
  if (content.location) parts.push(`Location: lat=${content.location.latitude}, lon=${content.location.longitude}`);
  return parts.join(' · ');
}

/** Summarize Telegram content for agent replies on non-text messages. */
function summarizeTelegramContent(
  content: {
    text?: string;
    caption?: string;
    photos?: any[];
    document?: any;
    video?: any;
    video_note?: any;
    audio?: any;
    voice?: any;
    animation?: any;
    sticker?: any;
    contact?: any;
    location?: any;
  },
  mediaGroupId?: string | number,
): string {
  const parts: string[] = [];
  if (content.text) parts.push(content.text);
  if (content.caption) parts.push(content.caption);
  if (content.photos && content.photos.length) parts.push(`${content.photos.length} photo(s)`);
  if (content.document) parts.push(`Document: ${content.document.file_name ?? 'unnamed'}`);
  if (content.video) parts.push(`Video (${content.video.file_size ?? '?'} bytes)`);
  if (content.video_note) parts.push(`Video note (${content.video_note.file_size ?? '?'} bytes)`);
  if (content.audio) parts.push(`Audio (${content.audio.file_size ?? '?'} bytes)`);
  if (content.voice) parts.push(`Voice (${content.voice.file_size ?? '?'} bytes)`);
  if (content.animation) parts.push(`Animation/GIF (${content.animation.file_size ?? '?'} bytes)`);
  if (content.contact) parts.push('Contact');
  if (content.location) parts.push('Location');
  return parts.join('; ') || 'Received media content';
}

/** Determine the Telegram API method to use for sending a response. */
function determineTelegramSendMethod(
  content: { text?: string; caption?: string; photos?: any[]; document?: any; video?: any; video_note?: any; audio?: any; voice?: any; animation?: any; sticker?: any; contact?: any; location?: any },
  mediaGroupId?: string | number,
): { method: string; params: Record<string, unknown> } {
  const photos = content.photos;
  const document = content.document;
  const video = content.video;
  const video_note = content.video_note;
  const audio = content.audio;
  const voice = content.voice;
  const animation = content.animation;

  // Media group / album
  if (mediaGroupId !== undefined) {
    return {
      method: 'sendMediaGroup',
      params: {
        chat_id: content.text ? (content.text.match(/^\d+$/) ? content.text : undefined) : undefined,
        media_group_id: String(mediaGroupId),
      },
    };
  }

  // Document
  if (document) {
    return {
      method: 'sendDocument',
      params: {
        chat_id: content.text ? (content.text.match(/^\d+$/) ? content.text : undefined) : undefined,
        document: document.file_id,
        filename: document.file_name ?? undefined,
        caption: content.caption ?? undefined,
      },
    };
  }

  // Video
  if (video) {
    return {
      method: 'sendVideo',
      params: {
        chat_id: content.text ? (content.text.match(/^\d+$/) ? content.text : undefined) : undefined,
        video: video.file_id,
        caption: content.caption ?? undefined,
      },
    };
  }

  // Video note
  if (video_note) {
    return {
      method: 'sendVideoNote',
      params: {
        chat_id: content.text ? (content.text.match(/^\d+$/) ? content.text : undefined) : undefined,
        video_note: video_note.file_id,
      },
    };
  }

  // Audio
  if (audio) {
    return {
      method: 'sendAudio',
      params: {
        chat_id: content.text ? (content.text.match(/^\d+$/) ? content.text : undefined) : undefined,
        audio: audio.file_id,
        caption: content.caption ?? undefined,
      },
    };
  }

  // Voice
  if (voice) {
    return {
      method: 'sendVoice',
      params: {
        chat_id: content.text ? (content.text.match(/^\d+$/) ? content.text : undefined) : undefined,
        voice: voice.file_id,
      },
    };
  }

  // Animation/GIF
  if (animation) {
    return {
      method: 'sendAnimation',
      params: {
        chat_id: content.text ? (content.text.match(/^\d+$/) ? content.text : undefined) : undefined,
        animation: animation.file_id,
      },
    };
  }

  // Sticker
  if (content.sticker) {
    return {
      method: 'sendSticker',
      params: {
        chat_id: content.text ? (content.text.match(/^\d+$/) ? content.text : undefined) : undefined,
        sticker: content.sticker.file_id,
      },
    };
  }

  // Contact
  if (content.contact) {
    return {
      method: 'contact',
      params: {
        phone_number: content.contact.phone_number,
        first_name: content.contact.first_name,
        last_name: content.contact.last_name ?? undefined,
      },
    };
  }

  // Location
  if (content.location) {
    return {
      method: 'location',
      params: {
        latitude: content.location.latitude,
        longitude: content.location.longitude,
      },
    };
  }

  // Text message (default)
  return {
    method: 'sendMessage',
    params: {
      chat_id: content.text ? (content.text.match(/^\d+$/) ? content.text : undefined) : undefined,
      text: content.text ?? '',
    },
  };
}

/** Send a response back to Telegram using the appropriate API method. */
async function sendTelegramResponse(
  token: string,
  chatId: string,
  text: string,
  sendMethod: { method: string; params: Record<string, unknown> },
) {
  const method = sendMethod.method;
  const params: Record<string, unknown> = {
    chat_id: sendMethod.params.chat_id,
  };
  // Add method-specific parameters
  for (const [key, value] of Object.entries(sendMethod.params)) {
    if (key !== 'chat_id') params[key] = value;
  }
  // Truncate text for methods that support caption/annotations
  const finalText = String(text).slice(0, 4000);
  // Some methods use caption instead of text
  if (method === 'sendDocument' || method === 'sendPhoto' || method === 'sendVideo' || method === 'sendAnimation') {
    // The params already include the media and caption; we just need text for simple cases.
  }
  try {
    await requestJson(`${telegramApiBase()}/bot${token}/${method}`, {
      method: 'POST',
      body: params,
      timeoutMs: 20000,
    });
  } catch (error) {
    logger.warn('telegram response send failed', { method, chatId, error: (error as Error).message });
  }
}
