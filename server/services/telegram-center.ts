/**
 * Multi-tenant Telegram Integration Center.
 *
 * Security model:
 *  - A bot is resolved from its Telegram bot id recorded at connect time, never
 *    from a Telegram username or a value in the update.
 *  - The webhook secret is compared in constant time before any work happens.
 *  - Every Telegram update is claimed by (bot_id, update_id) so a retry cannot
 *    repeat a sensitive action.
 *  - Account links are created only by consuming a random, hashed, single-use
 *    token inside one transaction.
 *  - Roles and permissions come from the existing Lumo membership tables.
 *  - Bot tokens are encrypted with the existing AES-256-GCM helper and are
 *    never returned to a client.
 */
import { config } from '../config.js';
import { dbOne, dbQuery, withPlatform, withTenant, withTransaction } from '../db/index.js';
import { decryptSecret, encryptJson, encryptSecret, maskSecret, randomToken, sha256, timingSafeEqualString } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';
import { requestJson } from '../lib/http.js';
import { recordAudit } from '../lib/audit.js';
import { hasPermission, type Permission } from '../lib/rbac.js';
import { logger } from '../lib/logger.js';
import { getOrgAvailability } from './org-status.js';
import { resolveExternalConversation } from './conversations.js';
import { runAgentTurn, resumeAfterApproval } from './chat.js';
import {
  ACTION_BY_ID,
  MAX_MENU_ITEMS,
  TELEGRAM_ACTIONS,
  TELEGRAM_BUILTIN_COMMAND_ACTIONS,
  TELEGRAM_COMMAND_CATALOG,
  TELEGRAM_MENU_TEMPLATES,
  callbackData,
  defaultCommands,
  localizeMenuConfig,
  menuConfigForTemplate,
  permissionForMenuItem,
  telegramDeepLink,
  type TelegramActionId,
  type TelegramCommandConfig,
  type TelegramLanguageOverrides,
  type TelegramMenuConfig,
  type TelegramMenuItem,
  type TelegramReplyKeyboardConfig,
  type TelegramTemplateId,
} from '../../shared/telegram.js';
import { TELEGRAM_LANGUAGES, normalizeTelegramLanguage, t } from '../../shared/telegram-i18n.js';
import { isSkillAction, isValidTelegramSkillKey, skillKeyFromAction } from '../../shared/telegram-skills.js';
import { executeTelegramSkill, listTelegramSkills } from './telegram-skills.js';
import { BRAND } from '../../shared/brand.js';

const LINK_TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_ACTIVITY_ROWS = 200;
const MAX_COMMANDS = 30;
const MAX_REPLY_BUTTONS = 12;
const ALLOWED_MEDIA_EXTENSIONS = new Set(['pdf', 'docx', 'xlsx', 'csv', 'txt', 'md', 'json', 'jpg', 'jpeg', 'png', 'tif', 'tiff', 'webp']);
const ALLOWED_MEDIA_MIME = /^(application\/pdf|application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet)|text\/(plain|csv|markdown)|application\/json|image\/(jpeg|png|webp|tiff))$/i;

function apiBase(): string {
  return (process.env.TELEGRAM_API_BASE ?? 'https://api.telegram.org').replace(/\/+$/, '');
}

interface BotRow {
  id: string;
  org_id: string | null;
  agent_id: string | null;
  mode: string;
  telegram_bot_id: string | number;
  username: string;
  display_name: string | null;
  token_enc: string;
  token_hint: string | null;
  webhook_secret_enc: string;
  webhook_secret_hint: string | null;
  webhook_url: string | null;
  webhook_url_override: string | null;
  webhook_status: string;
  webhook_checked_at: string | null;
  status: string;
  default_language: string;
  welcome_message: string | null;
  last_error: string | null;
  last_activity_at: string | null;
  last_success_at: string | null;
  created_at: string;
}

function publicBot(row: any) {
  return {
    id: row.id,
    agentId: row.agent_id,
    agentName: row.agent_name ?? null,
    telegramBotId: String(row.telegram_bot_id),
    username: row.username,
    displayName: row.display_name ?? row.username,
    tokenHint: row.token_hint,
    webhookSecretHint: row.webhook_secret_hint ?? (row.webhook_secret_enc ? '••••' : null),
    defaultLanguage: row.default_language,
    welcomeMessage: row.welcome_message,
    status: row.status,
    enabled: row.status === 'active',
    webhookStatus: row.webhook_status,
    webhookUrl: row.webhook_url,
    webhookUrlOverride: row.webhook_url_override ?? null,
    configuredWebhookUrl: row.webhook_url_override ?? defaultWebhookUrl(row.id),
    webhookCheckedAt: row.webhook_checked_at,
    lastSuccessAt: row.last_success_at ?? null,
    lastError: row.last_error,
    lastActivityAt: row.last_activity_at,
    linkedUsers: Number(row.linked_users ?? 0),
    mode: row.mode ?? 'organization',
    createdAt: row.created_at,
  };
}

async function telegramCall(method: string, token: string, body?: Record<string, unknown>, timeoutMs = 20000) {
  try {
    return await requestJson(`${apiBase()}/bot${token}/${method}`, {
      method: body === undefined ? 'GET' : 'POST',
      body,
      timeoutMs,
    });
  } catch (error) {
    throw ApiError.upstream(`Telegram API ${method} failed: ${(error as Error).message}`);
  }
}

function telegramError(data: any, status: number): string {
  return String(data?.description ?? `HTTP ${status}`);
}

/** Telegram requires HTTPS for webhooks and compares the secret header exactly. */
function defaultWebhookUrl(botId: string): string {
  return `${config.appUrl.replace(/\/+$/, '')}/api/public/telegram-center/${botId}`;
}

const WEBHOOK_SECRET_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

/** Telegram allows 1-256 characters from A-Z, a-z, 0-9, underscore and dash. */
function assertWebhookSecret(raw: string): string {
  const value = raw.trim();
  if (!WEBHOOK_SECRET_PATTERN.test(value)) {
    throw ApiError.badRequest(
      'The webhook secret must be 1 to 256 characters. Use only letters, numbers, "_" and "-".',
    );
  }
  return value;
}

function assertWebhookUrl(raw: string): string {
  const value = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw ApiError.badRequest('Enter a valid webhook URL.');
  }
  if (parsed.protocol !== 'https:') throw ApiError.badRequest('The Telegram webhook URL must use HTTPS.');
  if (value.length > 500) throw ApiError.badRequest('The webhook URL is too long.');
  return value;
}

export async function sendMessage(
  token: string,
  chatId: string | number,
  text: string,
  keyboard?: { text: string; callback_data: string }[][],
  replyKeyboard?: { keyboard: { text: string }[][]; resize_keyboard?: boolean; is_persistent?: boolean },
): Promise<boolean> {
  const response = await telegramCall('sendMessage', token, {
    chat_id: String(chatId),
    text: text.slice(0, 4000),
    ...(replyKeyboard
      ? { reply_markup: replyKeyboard }
      : keyboard?.length
        ? { reply_markup: { inline_keyboard: keyboard } }
        : {}),
  });
  if (!response.data?.ok) {
    logger.warn('telegram sendMessage failed', { description: telegramError(response.data, response.status) });
    return false;
  }
  return true;
}

export async function answerCallback(token: string, callbackQueryId: string, text?: string): Promise<void> {
  await telegramCall('answerCallbackQuery', token, {
    callback_query_id: callbackQueryId,
    ...(text ? { text: text.slice(0, 180) } : {}),
  }).catch(() => {});
}

async function logActivity(
  orgId: string | null,
  botId: string,
  entry: {
    telegramUserId?: string | number | null;
    actorUserId?: string | null;
    action: string;
    status?: 'ok' | 'denied' | 'error';
    detail?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  await dbQuery(
    `INSERT INTO telegram_activity_logs (org_id, bot_id, telegram_user_id, actor_user_id, action, status, detail, metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      orgId,
      botId,
      entry.telegramUserId == null ? null : String(entry.telegramUserId),
      entry.actorUserId ?? null,
      entry.action,
      entry.status ?? 'ok',
      entry.detail?.slice(0, 500) ?? null,
      JSON.stringify(entry.metadata ?? {}),
    ],
  ).catch((error) => logger.warn('telegram activity log failed', { error: (error as Error).message }));
}

/* --------------------------------- bots ---------------------------------- */

const BOT_QUERY = `
  SELECT b.*, a.name AS agent_name,
    (SELECT COUNT(*)::int FROM telegram_user_links l WHERE l.bot_id = b.id AND l.status = 'active') AS linked_users
  FROM telegram_bots b
  LEFT JOIN agents a ON a.id = b.agent_id`;

export async function listBots(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `${BOT_QUERY} WHERE b.org_id = $1 AND b.status <> 'disconnected' ORDER BY b.created_at DESC`,
      [orgId],
    );
    return rows.map(publicBot);
  });
}

export async function getBotRow(orgId: string, botId: string): Promise<BotRow> {
  const row = await dbOne<BotRow>(
    `SELECT * FROM telegram_bots WHERE id = $1 AND org_id = $2 AND status <> 'disconnected'`,
    [botId, orgId],
  );
  if (!row) throw ApiError.notFound('Telegram bot not found');
  return row;
}

export async function getBotDetail(orgId: string, botId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(`${BOT_QUERY} WHERE b.id = $1 AND b.org_id = $2 AND b.status <> 'disconnected'`, [
      botId,
      orgId,
    ]);
    if (!rows.length) throw ApiError.notFound('Telegram bot not found');
    const policy = await q.query('SELECT * FROM telegram_access_policies WHERE bot_id = $1', [botId]);
    const menu = await q.query('SELECT * FROM telegram_menus WHERE bot_id = $1 AND agent_id IS NULL LIMIT 1', [botId]);
    const groups = await q.query('SELECT * FROM telegram_groups WHERE bot_id = $1 ORDER BY created_at DESC', [botId]);
    return {
      bot: publicBot(rows[0]),
      policy: policy.rows[0] ?? null,
      menu: menu.rows[0]
        ? {
            id: menu.rows[0].id,
            template: menu.rows[0].template,
            draft: menu.rows[0].draft_config,
            published: menu.rows[0].published_config,
            publishedVersion: menu.rows[0].published_version,
            publishedAt: menu.rows[0].published_at,
          }
        : null,
      groups: groups.rows.map(publicGroup),
    };
  });
}

function publicGroup(row: any) {
  return {
    id: row.id,
    chatId: String(row.chat_id),
    title: row.title,
    status: row.status,
    agentId: row.agent_id,
    approvedAt: row.approved_at,
    createdAt: row.created_at,
  };
}

export async function connectBot(
  orgId: string,
  userId: string,
  input: { agentId: string; botToken: string; displayName?: string | null; welcomeMessage?: string | null; defaultLanguage?: string },
) {
  const token = input.botToken.trim();
  if (!/^\d{5,20}:[A-Za-z0-9_-]{20,}$/.test(token)) {
    throw ApiError.badRequest('That does not look like a Telegram bot token. Copy the full token from @BotFather.');
  }
  const me = await telegramCall('getMe', token);
  if (!me.data?.ok || !me.data?.result?.id) {
    throw ApiError.badRequest(`Telegram rejected the bot token: ${telegramError(me.data, me.status)}`);
  }
  const identity = me.data.result as { id: number; username?: string; first_name?: string };
  if (!identity.username) throw ApiError.badRequest('This Telegram bot has no username. Set one in @BotFather.');
  const telegramBotId = String(identity.id);
  const username = identity.username;
  const displayName = input.displayName?.trim() || identity.first_name || username;

  const existing = await dbOne<{ org_id: string; status: string }>(
    `SELECT org_id, status FROM telegram_bots WHERE telegram_bot_id = $1 AND status <> 'disconnected'`,
    [telegramBotId],
  );
  if (existing) {
    throw ApiError.conflict(
      existing.org_id === orgId
        ? 'This bot is already connected to this workspace'
        : 'This Telegram bot is already connected to another workspace',
    );
  }

  const created = await withTenant({ orgId, userId }, async (q) => {
    const agent = await q.query('SELECT id, name FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [
      input.agentId,
      orgId,
    ]);
    if (!agent.rows.length) throw ApiError.notFound('Agent not found in this workspace');

    const generatedSecret = randomToken(32);
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO telegram_bots
        (org_id, agent_id, telegram_bot_id, username, display_name, token_enc, token_hint,
         webhook_secret_enc, webhook_secret_hint, status, default_language, welcome_message, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',$10,$11,$12)
       RETURNING id`,
      [
        orgId,
        input.agentId,
        telegramBotId,
        username,
        displayName,
        encryptSecret(token),
        maskSecret(token),
        encryptSecret(generatedSecret),
        maskSecret(generatedSecret),
        input.defaultLanguage ?? 'en',
        input.welcomeMessage?.trim() || null,
        userId,
      ],
    );
    const botId = rows[0]!.id;

    const template = 'general' as const;
    const skillRows = await q.query<{ key: string; name: string }>(
      `SELECT t.key, t.name FROM agent_tools at JOIN tools t ON t.id = at.tool_id
       WHERE at.agent_id = $1 AND at.enabled AND t.is_enabled AND (t.org_id = $2 OR t.org_id IS NULL)
       ORDER BY t.name LIMIT 8`,
      [input.agentId, orgId],
    );
    const configJson = menuConfigForTemplate(template, displayName, {
      welcomeMessage: input.welcomeMessage ?? null,
      skills: skillRows.rows.map((row) => ({ key: row.key, name: row.name })),
    });
    const menu = await q.query<{ id: string }>(
      `INSERT INTO telegram_menus (org_id, bot_id, template, draft_config, published_config, published_version, updated_by, published_by, published_at)
       VALUES ($1,$2,$3,$4,$4,1,$5,$5,now()) RETURNING id`,
      [orgId, botId, template, JSON.stringify(configJson), userId],
    );
    await q.query(
      `INSERT INTO telegram_menu_versions (org_id, menu_id, version, config, published_by)
       VALUES ($1,$2,1,$3,$4)`,
      [orgId, menu.rows[0]!.id, JSON.stringify(configJson), userId],
    );
    await q.query(
      `INSERT INTO telegram_access_policies (org_id, bot_id, public_access_enabled, public_rate_limit, allow_groups)
       VALUES ($1,$2,false,20,false)`,
      [orgId, botId],
    );
    // Keep the Integration Center row in step with the live bot so Telegram is
    // shown as connected, not unconfigured, after a bot is linked here.
    await q.query(
      `INSERT INTO integration_credentials
         (org_id, integration_id, name, credentials_enc, status, metadata, created_by, mode, provider, authorized_by, account_label, last_verified_at)
       VALUES ($1,'telegram','default',$2,'connected',$3,$4,'credentials','native',$4,$5,now())
       ON CONFLICT (org_id, integration_id, name) DO UPDATE
         SET credentials_enc = EXCLUDED.credentials_enc, status = 'connected', metadata = EXCLUDED.metadata,
             mode = 'credentials', provider = 'native', account_label = EXCLUDED.account_label,
             last_verified_at = now(), last_error = NULL, revoked_at = NULL, updated_at = now()`,
      [orgId, encryptJson({ bot_token: token }), JSON.stringify({ connectionScope: 'org_workspace' }), userId, `@${username}`],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'telegram.bot_connected',
      resourceType: 'telegram_bot',
      resourceId: botId,
      metadata: { telegramBotId, username, agentId: input.agentId },
    });
    return { id: botId };
  });

  let registration: { ok: boolean; error: string | null; webhookUrl: string };
  try {
    const registered = await registerBotWebhook(orgId, created.id);
    registration = { ...registered, error: null };
  } catch (error) {
    registration = {
      ok: false,
      error: (error as Error).message,
      webhookUrl: defaultWebhookUrl(created.id),
    };
    await dbQuery('UPDATE telegram_bots SET webhook_status = $2, last_error = $3, updated_at = now() WHERE id = $1', [
      created.id,
      'failed',
      registration.error,
    ]);
  }
  await logActivity(orgId, created.id, { actorUserId: userId, action: 'bot.connected', detail: username });
  const bot = await getBotDetail(orgId, created.id);
  return {
    ...bot,
    webhookRegistered: registration.ok,
    webhookError: registration.error,
    webhookUrl: registration.webhookUrl,
  };
}

export async function registerBotWebhook(orgId: string, botId: string, webhookUrl?: string) {
  const bot = await getBotRow(orgId, botId);
  if (!bot.agent_id) throw ApiError.badRequest('Assign an agent before you register the webhook.');
  const token = decryptSecret(bot.token_enc);
  const secret = decryptSecret(bot.webhook_secret_enc);
  const url = webhookUrl ?? bot.webhook_url_override ?? defaultWebhookUrl(bot.id);
  const response = await telegramCall('setWebhook', token, {
    url,
    secret_token: secret,
    allowed_updates: ['message', 'edited_message', 'callback_query', 'my_chat_member'],
    drop_pending_updates: false,
  });
  const ok = Boolean(response.data?.ok);
  let error = ok ? null : telegramError(response.data, response.status);
  let verified = false;

  if (ok) {
    // A successful setWebhook is not proof. Read the real configuration back.
    const info = await telegramCall('getWebhookInfo', token);
    if (!info.data?.ok) {
      error = `Webhook set but getWebhookInfo failed: ${telegramError(info.data, info.status)}`;
    } else {
      const infoUrl = String(info.data?.result?.url ?? '');
      verified = infoUrl === url;
      if (!verified) error = `Telegram reports a different webhook URL (${infoUrl || 'empty'})`;
      if (info.data?.result?.last_error_message) {
        error = `${error ? `${error}. ` : ''}Last delivery error: ${info.data.result.last_error_message}`;
      }
    }
  }

  await dbQuery(
    `UPDATE telegram_bots
     SET webhook_url = $2, webhook_status = $3, webhook_checked_at = now(), last_error = $4, updated_at = now()
     WHERE id = $1 AND org_id = $5`,
    [bot.id, url, verified ? 'registered' : 'failed', error, orgId],
  );
  await logActivity(orgId, bot.id, {
    action: 'webhook.register',
    status: verified ? 'ok' : 'error',
    detail: error ?? url,
  });
  if (!verified) {
    throw ApiError.upstream(
      error ??
        'Telegram did not confirm the webhook. The webhook URL must be a public HTTPS address.',
    );
  }
  return { ok: true, webhookUrl: url };
}

export async function testBot(orgId: string, botId: string) {
  const bot = await getBotRow(orgId, botId);
  const token = decryptSecret(bot.token_enc);
  const me = await telegramCall('getMe', token);
  const info = await telegramCall('getWebhookInfo', token);
  const ok = Boolean(me.data?.ok);
  const infoOk = Boolean(info.data?.ok);
  const telegramUrl = String(info.data?.result?.url ?? '');
  const expected = bot.webhook_url ?? bot.webhook_url_override ?? defaultWebhookUrl(bot.id);
  const webhookMatches = infoOk && telegramUrl === expected;
  const pending = Number(info.data?.result?.pending_update_count ?? 0);
  const lastError = info.data?.result?.last_error_message ?? null;
  const error = ok
    ? infoOk
      ? webhookMatches
        ? lastError
        : `Webhook URL does not match. Telegram has: ${telegramUrl || 'none'}`
      : telegramError(info.data, info.status)
    : telegramError(me.data, me.status);

  await dbQuery(
    `UPDATE telegram_bots SET webhook_status = $2, webhook_checked_at = now(), last_error = $3, updated_at = now()
     WHERE id = $1 AND org_id = $4`,
    [bot.id, webhookMatches ? 'registered' : 'failed', error, orgId],
  );
  await logActivity(orgId, bot.id, {
    action: 'bot.test',
    status: ok && webhookMatches ? 'ok' : 'error',
    detail: error,
  });
  return {
    ok: ok && webhookMatches,
    identity: me.data?.result
      ? {
          id: String(me.data.result.id),
          username: me.data.result.username ?? null,
          firstName: me.data.result.first_name ?? null,
        }
      : null,
    webhook: {
      url: telegramUrl || null,
      expected,
      matches: webhookMatches,
      pendingUpdates: pending,
      lastErrorMessage: lastError,
      lastErrorDate: info.data?.result?.last_error_date ?? null,
    },
    error,
  };
}

export async function rotateBotToken(orgId: string, userId: string, botId: string, newToken: string) {
  const bot = await getBotRow(orgId, botId);
  const token = newToken.trim();
  if (!/^\d{5,20}:[A-Za-z0-9_-]{20,}$/.test(token)) throw ApiError.badRequest('That is not a Telegram bot token.');
  const me = await telegramCall('getMe', token);
  if (!me.data?.ok) throw ApiError.badRequest(`Telegram rejected the new token: ${telegramError(me.data, me.status)}`);
  if (String(me.data.result.id) !== String(bot.telegram_bot_id)) {
    throw ApiError.badRequest('The new token belongs to a different Telegram bot. Refusing to replace the identity.');
  }
  await withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `UPDATE telegram_bots SET token_enc = $2, token_hint = $3, token_updated_at = now(), updated_at = now()
       WHERE id = $1 AND org_id = $4`,
      [bot.id, encryptSecret(token), maskSecret(token), orgId],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'telegram.token_rotated',
      resourceType: 'telegram_bot',
      resourceId: bot.id,
    });
  });
  await logActivity(orgId, bot.id, { actorUserId: userId, action: 'bot.token_rotated' });
  let webhookRegistered = false;
  let webhookError: string | null = null;
  try {
    const result = await registerBotWebhook(orgId, bot.id);
    webhookRegistered = result.ok;
  } catch (error) {
    webhookError = (error as Error).message;
  }
  return { ok: true, tokenHint: maskSecret(token), webhookRegistered, webhookError };
}

/**
 * Saves the configuration fields shown in Integrations -> Telegram -> Configuration.
 * Secrets are encrypted with the existing AES-256-GCM helper and never returned.
 * The webhook is re-registered only when the token, secret or URL changed, so a
 * plain enable/disable change does not call setWebhook again.
 */
export async function updateBotConfiguration(
  orgId: string,
  userId: string,
  botId: string,
  input: { botToken?: string; webhookSecret?: string; webhookUrl?: string | null; enabled?: boolean },
) {
  const bot = await getBotRow(orgId, botId);
  const changed: string[] = [];
  let tokenEnc: string | null = null;
  let tokenHint: string | null = null;
  let secretEnc: string | null = null;
  let secretHint: string | null = null;
  let webhookOverride: string | null = null;

  if (input.botToken !== undefined && input.botToken.trim()) {
    const token = input.botToken.trim();
    if (!/^\d{5,20}:[A-Za-z0-9_-]{20,}$/.test(token)) {
      throw ApiError.badRequest('That does not look like a Telegram bot token. Copy the full token from @BotFather.');
    }
    const me = await telegramCall('getMe', token);
    if (!me.data?.ok || !me.data?.result?.id) {
      throw ApiError.badRequest(`Telegram rejected the bot token: ${telegramError(me.data, me.status)}`);
    }
    if (String(me.data.result.id) !== String(bot.telegram_bot_id)) {
      throw ApiError.badRequest(
        'The new token belongs to a different Telegram bot. Refusing to replace the identity.',
      );
    }
    tokenEnc = encryptSecret(token);
    tokenHint = maskSecret(token);
    changed.push('botToken');
  }
  if (input.webhookSecret !== undefined && input.webhookSecret.trim()) {
    const secret = assertWebhookSecret(input.webhookSecret);
    secretEnc = encryptSecret(secret);
    secretHint = maskSecret(secret);
    changed.push('webhookSecret');
  }
  if (input.webhookUrl !== undefined) {
    const raw = input.webhookUrl?.trim() ?? '';
    webhookOverride = raw ? assertWebhookUrl(raw) : null;
    changed.push('webhookUrl');
  }
  if (input.enabled !== undefined) changed.push('enabled');

  if (!changed.length) throw ApiError.badRequest('Nothing to update.');

  await withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `UPDATE telegram_bots SET
         token_enc = COALESCE($2, token_enc),
         token_hint = COALESCE($3, token_hint),
         token_updated_at = CASE WHEN $2::text IS NULL THEN token_updated_at ELSE now() END,
         webhook_secret_enc = COALESCE($4, webhook_secret_enc),
         webhook_secret_hint = COALESCE($5, webhook_secret_hint),
         webhook_url_override = CASE WHEN $6::boolean THEN $7 ELSE webhook_url_override END,
         status = CASE WHEN $8::boolean THEN $9 ELSE status END,
         updated_at = now()
       WHERE id = $1 AND org_id = $10`,
      [
        bot.id,
        tokenEnc,
        tokenHint,
        secretEnc,
        secretHint,
        input.webhookUrl !== undefined,
        webhookOverride,
        input.enabled !== undefined,
        input.enabled ? 'active' : 'paused',
        orgId,
      ],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'telegram.config_updated',
      resourceType: 'telegram_bot',
      resourceId: bot.id,
      metadata: { fields: changed },
    });
  });
  await logActivity(orgId, bot.id, { actorUserId: userId, action: `config.updated:${changed.join(',')}` });

  let webhookRegistered: boolean | null = null;
  let webhookError: string | null = null;
  const credentialsChanged = tokenEnc !== null || secretEnc !== null || input.webhookUrl !== undefined;
  if (credentialsChanged) {
    try {
      await registerBotWebhook(orgId, bot.id);
      webhookRegistered = true;
    } catch (error) {
      webhookRegistered = false;
      webhookError = (error as Error).message;
    }
  }
  const detail = await getBotDetail(orgId, bot.id);
  return { ok: true, ...detail, webhookRegistered, webhookError };
}

export async function setBotStatus(orgId: string, userId: string, botId: string, status: 'active' | 'paused') {
  const bot = await getBotRow(orgId, botId);
  await withTenant({ orgId, userId }, async (q) => {
    await q.query('UPDATE telegram_bots SET status = $2, updated_at = now() WHERE id = $1 AND org_id = $3', [
      bot.id,
      status,
      orgId,
    ]);
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: status === 'paused' ? 'telegram.bot_paused' : 'telegram.bot_reactivated',
      resourceType: 'telegram_bot',
      resourceId: bot.id,
    });
  });
  await logActivity(orgId, bot.id, { actorUserId: userId, action: `bot.${status}` });
  return { ok: true, status };
}

export async function updateBot(
  orgId: string,
  userId: string,
  botId: string,
  patch: { displayName?: string; welcomeMessage?: string | null; defaultLanguage?: string; agentId?: string },
) {
  const bot = await getBotRow(orgId, botId);
  await withTenant({ orgId, userId }, async (q) => {
    if (patch.agentId) {
      const agent = await q.query('SELECT id FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [
        patch.agentId,
        orgId,
      ]);
      if (!agent.rows.length) throw ApiError.notFound('Agent not found in this workspace');
      await q.query('UPDATE telegram_bots SET agent_id = $2 WHERE id = $1 AND org_id = $3', [
        bot.id,
        patch.agentId,
        orgId,
      ]);
      await recordAudit(q, {
        orgId,
        actorUserId: userId,
        action: 'telegram.agent_assigned',
        resourceType: 'telegram_bot',
        resourceId: bot.id,
        metadata: { agentId: patch.agentId },
      });
    }
    await q.query(
      `UPDATE telegram_bots SET
         display_name = COALESCE($2, display_name),
         welcome_message = $3,
         default_language = COALESCE($4, default_language),
         updated_at = now()
       WHERE id = $1 AND org_id = $5`,
      [
        bot.id,
        patch.displayName?.trim() || null,
        patch.welcomeMessage === undefined ? bot.welcome_message : patch.welcomeMessage?.trim() || null,
        patch.defaultLanguage ?? null,
        orgId,
      ],
    );
    // Keep the published welcome message in step with the bot field.
    if (patch.welcomeMessage !== undefined) {
      const menu = await q.query<any>('SELECT id, draft_config, published_config FROM telegram_menus WHERE bot_id = $1', [
        bot.id,
      ]);
      if (menu.rows.length) {
        const updateConfig = (configValue: any) =>
          configValue ? { ...configValue, welcomeMessage: patch.welcomeMessage?.trim() || configValue.welcomeMessage } : configValue;
        await q.query('UPDATE telegram_menus SET draft_config = $2, published_config = $3, updated_at = now() WHERE id = $1', [
          menu.rows[0].id,
          JSON.stringify(updateConfig(menu.rows[0].draft_config)),
          JSON.stringify(updateConfig(menu.rows[0].published_config)),
        ]);
      }
    }
  });
  await logActivity(orgId, bot.id, { actorUserId: userId, action: 'bot.updated' });
  return getBotDetail(orgId, bot.id);
}

export async function disconnectBot(orgId: string, userId: string, botId: string) {
  const bot = await getBotRow(orgId, botId);
  let remoteError: string | null = null;
  if (bot.status !== 'disconnected') {
    const token = decryptSecret(bot.token_enc);
    const response = await telegramCall('deleteWebhook', token).catch((error) => {
      remoteError = (error as Error).message;
      return null;
    });
    if (response && !response.data?.ok) remoteError = telegramError(response.data, response.status);
  }
  await withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `UPDATE telegram_bots SET status = 'disconnected', disconnected_at = now(), updated_at = now() WHERE id = $1 AND org_id = $2`,
      [bot.id, orgId],
    );
    await q.query(
      `UPDATE telegram_user_links SET status = 'revoked', revoked_at = now(), revoked_by = $2 WHERE bot_id = $1 AND status <> 'revoked'`,
      [bot.id, userId],
    );
    await q.query('UPDATE telegram_account_link_tokens SET consumed_at = now() WHERE bot_id = $1 AND consumed_at IS NULL', [
      bot.id,
    ]);
    await q.query(
      `UPDATE integration_credentials ic SET status = CASE WHEN EXISTS (
         SELECT 1 FROM telegram_bots b WHERE b.org_id = ic.org_id AND b.status <> 'disconnected'
       ) THEN 'connected' ELSE 'unconfigured' END, updated_at = now()
       WHERE ic.org_id = $1 AND ic.integration_id = 'telegram' AND ic.revoked_at IS NULL`,
      [orgId],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'telegram.bot_disconnected',
      resourceType: 'telegram_bot',
      resourceId: bot.id,
    });
  });
  await logActivity(orgId, bot.id, { actorUserId: userId, action: 'bot.disconnected', detail: remoteError });
  return { ok: true, remoteError };
}

/* ------------------------------ account links ----------------------------- */

export async function createLinkToken(orgId: string, userId: string, botId: string, agentId?: string | null) {
  const bot = await getBotRow(orgId, botId);
  if (bot.status !== 'active') throw ApiError.badRequest('Reactivate the bot before you link accounts.');
  if (agentId) {
    const agent = await dbOne('SELECT id FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [agentId, orgId]);
    if (!agent) throw ApiError.notFound('Agent not found in this workspace');
  }
  const raw = randomToken(24);
  const expiresAt = new Date(Date.now() + LINK_TOKEN_TTL_MS);
  await withTenant({ orgId, userId }, async (q) => {
    const member = await q.query(
      `SELECT om.role FROM organization_members om WHERE om.org_id = $1 AND om.user_id = $2 AND om.status = 'active'`,
      [orgId, userId],
    );
    if (!member.rows.length) throw ApiError.forbidden('Only active workspace members can link Telegram.', 'telegram_not_member');
    await q.query(
      `INSERT INTO telegram_account_link_tokens (org_id, bot_id, user_id, agent_id, token_hash, expires_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$3)`,
      [orgId, bot.id, userId, agentId ?? null, sha256(raw), expiresAt.toISOString()],
    );
  });
  await logActivity(orgId, bot.id, {
    actorUserId: userId,
    action: 'link.token_created',
    detail: `expires ${expiresAt.toISOString()}`,
  });
  return {
    token: raw,
    deepLink: telegramDeepLink(bot.username, raw),
    expiresAt: expiresAt.toISOString(),
    botUsername: bot.username,
    agentId: agentId ?? null,
  };
}

/** The platform-managed bot, if the platform owner connected one. */
export async function getPlatformBotRow(): Promise<BotRow | null> {
  return dbOne<BotRow>(
    `SELECT * FROM telegram_bots WHERE mode = 'platform' AND status <> 'disconnected' ORDER BY created_at DESC LIMIT 1`,
  );
}

export async function getPlatformBotInfo(orgId?: string) {
  const bot = await getPlatformBotRow();
  if (!bot) return { available: false as const };
  const agents = orgId
    ? await withTenant({ orgId }, async (q) =>
        (
          await q.query(
            `SELECT id, name, status FROM agents WHERE org_id = $1 AND deleted_at IS NULL AND status = 'active' ORDER BY name`,
            [orgId],
          )
        ).rows,
      )
    : [];
  return {
    available: bot.status === 'active',
    botId: bot.id,
    username: bot.username,
    displayName: bot.display_name ?? bot.username,
    status: bot.status,
    enabled: bot.status === 'active',
    tokenHint: bot.token_hint,
    webhookSecretHint: bot.webhook_secret_hint ?? (bot.webhook_secret_enc ? '••••' : null),
    webhookStatus: bot.webhook_status,
    webhookUrl: bot.webhook_url,
    configuredWebhookUrl: bot.webhook_url_override ?? defaultWebhookUrl(bot.id),
    webhookCheckedAt: bot.webhook_checked_at,
    lastSuccessAt: bot.last_success_at ?? null,
    lastError: bot.last_error,
    agents,
  };
}

/** Admin: connect the single Lumo platform-managed bot. */
export async function connectPlatformBot(
  actorUserId: string,
  botToken: string,
  options: { webhookSecret?: string; webhookUrl?: string | null } = {},
) {
  const token = botToken.trim();
  if (!/^\d{5,20}:[A-Za-z0-9_-]{20,}$/.test(token)) {
    throw ApiError.badRequest('That does not look like a Telegram bot token. Copy the full token from @BotFather.');
  }
  const me = await telegramCall('getMe', token);
  if (!me.data?.ok || !me.data?.result?.id) {
    throw ApiError.badRequest(`Telegram rejected the bot token: ${telegramError(me.data, me.status)}`);
  }
  const identity = me.data.result as { id: number; username?: string; first_name?: string };
  if (!identity.username) throw ApiError.badRequest('This Telegram bot has no username. Set one in @BotFather.');
  const telegramBotId = String(identity.id);
  const existing = await dbOne<{ id: string; mode: string; status: string }>(
    `SELECT id, mode, status FROM telegram_bots WHERE telegram_bot_id = $1 AND status <> 'disconnected'`,
    [telegramBotId],
  );
  if (existing && existing.mode !== 'platform') {
    throw ApiError.conflict('This Telegram bot belongs to a workspace. Use a separate bot for the platform.');
  }
  const activePlatform = await getPlatformBotRow();
  if (activePlatform && activePlatform.id !== existing?.id) {
    throw ApiError.conflict('A platform-managed bot is already connected. Disconnect it first.');
  }
  const providedSecret = options.webhookSecret?.trim() ? assertWebhookSecret(options.webhookSecret) : null;
  const rawSecret = providedSecret ?? randomToken(32);
  const webhookOverride = options.webhookUrl === undefined ? undefined : options.webhookUrl?.trim() ? assertWebhookUrl(options.webhookUrl) : null;
  const displayName = identity.first_name || identity.username;
  let botId: string;
  if (existing) {
    botId = existing.id;
    await dbQuery(
      `UPDATE telegram_bots SET token_enc = $2, token_hint = $3, token_updated_at = now(), username = $4,
         display_name = $5, status = 'active', disconnected_at = NULL,
         webhook_secret_enc = COALESCE($6, webhook_secret_enc),
         webhook_secret_hint = COALESCE($7, webhook_secret_hint),
         webhook_url_override = CASE WHEN $8::boolean THEN $9 ELSE webhook_url_override END,
         updated_at = now() WHERE id = $1`,
      [
        botId,
        encryptSecret(token),
        maskSecret(token),
        identity.username,
        displayName,
        providedSecret ? encryptSecret(providedSecret) : null,
        providedSecret ? maskSecret(providedSecret) : null,
        options.webhookUrl !== undefined,
        webhookOverride ?? null,
      ],
    );
  } else {
    const inserted = await dbQuery<{ id: string }>(
      `INSERT INTO telegram_bots
        (org_id, agent_id, mode, telegram_bot_id, username, display_name, token_enc, token_hint,
         webhook_secret_enc, webhook_secret_hint, webhook_url_override, status, default_language, created_by)
       VALUES (NULL, NULL, 'platform', $1, $2, $3, $4, $5, $6, $7, $8, 'active', 'en', $9)
       RETURNING id`,
      [
        telegramBotId,
        identity.username,
        displayName,
        encryptSecret(token),
        maskSecret(token),
        encryptSecret(rawSecret),
        maskSecret(rawSecret),
        webhookOverride ?? null,
        actorUserId,
      ],
    );
    botId = inserted.rows[0]!.id;
  }
  const menu = await dbOne<{ id: string }>('SELECT id FROM telegram_menus WHERE bot_id = $1 AND agent_id IS NULL', [botId]);
  if (!menu) {
    const configJson = menuConfigForTemplate('general', displayName, {});
    const menuRow = await dbQuery<{ id: string }>(
      `INSERT INTO telegram_menus (org_id, bot_id, agent_id, template, draft_config, published_config, published_version, updated_by, published_by, published_at)
       VALUES (NULL,$1,NULL,'general',$2,$2,1,$3,$3,now()) RETURNING id`,
      [botId, JSON.stringify(configJson), actorUserId],
    );
    await dbQuery(
      `INSERT INTO telegram_menu_versions (org_id, menu_id, version, config, published_by) VALUES (NULL,$1,1,$2,$3)`,
      [menuRow.rows[0]!.id, JSON.stringify(configJson), actorUserId],
    );
  }
  const bot = await dbOne<BotRow>('SELECT * FROM telegram_bots WHERE id = $1', [botId]);
  let webhookRegistered = false;
  let webhookError: string | null = null;
  try {
    const result = await registerPlatformWebhook(bot!);
    webhookRegistered = result.ok;
  } catch (error) {
    webhookError = (error as Error).message;
  }
  await dbQuery(
    `INSERT INTO audit_logs (org_id, actor_user_id, action, resource_type, resource_id, metadata)
     VALUES (NULL,$1,'telegram.platform_bot_connected','telegram_bot',$2,$3)`,
    [actorUserId, botId, JSON.stringify({ telegramBotId, username: identity.username, webhookRegistered })],
  );
  return { ok: true, bot: publicBot(bot!), webhookRegistered, webhookError };
}

async function registerPlatformWebhook(bot: BotRow) {
  const token = decryptSecret(bot.token_enc);
  const secret = decryptSecret(bot.webhook_secret_enc);
  const url = bot.webhook_url_override ?? defaultWebhookUrl(bot.id);
  const response = await telegramCall('setWebhook', token, {
    url,
    secret_token: secret,
    allowed_updates: ['message', 'callback_query', 'my_chat_member'],
    drop_pending_updates: false,
  });
  const ok = Boolean(response.data?.ok);
  let error = ok ? null : telegramError(response.data, response.status);
  let verified = false;
  if (ok) {
    const info = await telegramCall('getWebhookInfo', token);
    if (!info.data?.ok) error = `Webhook set but getWebhookInfo failed: ${telegramError(info.data, info.status)}`;
    else {
      const infoUrl = String(info.data?.result?.url ?? '');
      verified = infoUrl === url;
      if (!verified) error = `Telegram reports a different webhook URL (${infoUrl || 'empty'})`;
    }
  }
  await dbQuery(
    `UPDATE telegram_bots SET webhook_url = $2, webhook_status = $3, webhook_checked_at = now(), last_error = $4, updated_at = now() WHERE id = $1`,
    [bot.id, url, verified ? 'registered' : 'failed', error],
  );
  await syncBotCommands(bot).catch(() => {});
  if (!verified) throw ApiError.upstream(error ?? 'Telegram did not confirm the platform webhook.');
  return { ok: true, webhookUrl: url };
}

export async function testPlatformBot() {
  const bot = await getPlatformBotRow();
  if (!bot) throw ApiError.notFound('No platform-managed bot is connected');
  const token = decryptSecret(bot.token_enc);
  const me = await telegramCall('getMe', token);
  const info = await telegramCall('getWebhookInfo', token);
  const expected = bot.webhook_url ?? bot.webhook_url_override ?? defaultWebhookUrl(bot.id);
  const url = String(info.data?.result?.url ?? '');
  return {
    ok: Boolean(me.data?.ok) && url === expected,
    identity: me.data?.result
      ? { id: String(me.data.result.id), username: me.data.result.username ?? null }
      : null,
    webhook: { url: url || null, expected, matches: url === expected },
  };
}

export async function disconnectPlatformBot(actorUserId: string) {
  const bot = await getPlatformBotRow();
  if (!bot) throw ApiError.notFound('No platform-managed bot is connected');
  const token = decryptSecret(bot.token_enc);
  let remoteError: string | null = null;
  const response = await telegramCall('deleteWebhook', token).catch((error) => {
    remoteError = (error as Error).message;
    return null;
  });
  if (response && !response.data?.ok) remoteError = telegramError(response.data, response.status);
  await dbQuery(
    `UPDATE telegram_bots SET status = 'disconnected', disconnected_at = now(), updated_at = now() WHERE id = $1`,
    [bot.id],
  );
  await dbQuery(
    `UPDATE telegram_user_links SET status = 'revoked', revoked_at = now(), revoked_by = $2 WHERE bot_id = $1 AND status <> 'revoked'`,
    [bot.id, actorUserId],
  );
  await dbQuery(
    `INSERT INTO audit_logs (org_id, actor_user_id, action, resource_type, resource_id, metadata)
     VALUES (NULL,$1,'telegram.platform_bot_disconnected','telegram_bot',$2,'{}'::jsonb)`,
    [actorUserId, bot.id],
  );
  return { ok: true, remoteError };
}

/** Any active workspace member creates a one-time link for the platform bot. */
export async function createPlatformLinkToken(orgId: string, userId: string, agentId?: string | null) {
  const bot = await getPlatformBotRow();
  if (!bot) throw ApiError.notFound('The Lumo platform bot is not available.');
  if (bot.status !== 'active') throw ApiError.badRequest('The platform bot is not active right now.');
  if (agentId) {
    const agent = await dbOne('SELECT id FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [agentId, orgId]);
    if (!agent) throw ApiError.notFound('Agent not found in this workspace');
  }
  const raw = randomToken(24);
  const expiresAt = new Date(Date.now() + LINK_TOKEN_TTL_MS);
  await withTenant({ orgId, userId }, async (q) => {
    const member = await q.query(
      `SELECT om.role FROM organization_members om WHERE om.org_id = $1 AND om.user_id = $2 AND om.status = 'active'`,
      [orgId, userId],
    );
    if (!member.rows.length) throw ApiError.forbidden('Only active workspace members can link Telegram.', 'telegram_not_member');
    await q.query(
      `INSERT INTO telegram_account_link_tokens (org_id, bot_id, user_id, agent_id, token_hash, expires_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$3)`,
      [orgId, bot.id, userId, agentId ?? null, sha256(raw), expiresAt.toISOString()],
    );
  });
  return {
    token: raw,
    deepLink: telegramDeepLink(bot.username, raw),
    expiresAt: expiresAt.toISOString(),
    botUsername: bot.username,
    agentId: agentId ?? null,
  };
}

export async function consumeLinkToken(bot: BotRow, rawToken: string, from: any) {
  const telegramUserId = String(from?.id ?? '');
  if (!/^\d{1,20}$/.test(telegramUserId)) throw ApiError.badRequest('Telegram did not provide a numeric user id.');
  const displayName = [from?.first_name, from?.last_name].filter(Boolean).join(' ').slice(0, 120) || null;
  const username = from?.username ? String(from.username).slice(0, 64) : null;
  const language = normalizeTelegramLanguage(from?.language_code ?? bot.default_language);

  // One transaction with a conditional UPDATE makes concurrent redemption
  // impossible: exactly one caller can move consumed_at from NULL to now().
  return withTransaction(async (q) => {
    const claimed = await q.query<any>(
      `UPDATE telegram_account_link_tokens
       SET consumed_at = now(), consumed_by_telegram_id = $2
       WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now()
       RETURNING id, org_id, bot_id, user_id, agent_id, expires_at`,
      [sha256(rawToken), telegramUserId],
    );
    if (!claimed.rows.length) {
      throw ApiError.badRequest('This link is invalid, already used, or expired. Create a new link from Lumo.');
    }
    const token = claimed.rows[0];
    if (token.bot_id !== bot.id) {
      throw ApiError.forbidden('This link was created for a different Telegram bot.', 'telegram_link_bot_mismatch');
    }
    // An organisation-owned bot only accepts links for its own workspace.
    // The platform bot uses the token's org_id as the target workspace.
    const targetOrgId: string = bot.mode === 'platform' ? token.org_id : bot.org_id!;
    if (bot.mode !== 'platform' && token.org_id !== bot.org_id) {
      throw ApiError.forbidden('This link belongs to a different workspace.', 'telegram_link_workspace_mismatch');
    }
    if (token.agent_id && bot.mode === 'platform') {
      const agent = await q.query('SELECT id FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [
        token.agent_id,
        targetOrgId,
      ]);
      if (!agent.rows.length) {
        throw ApiError.forbidden('The selected agent is not in this workspace.', 'telegram_agent_mismatch');
      }
    }
    const account = await q.query<any>(
      `SELECT u.id, u.status AS user_status, om.status AS membership_status
       FROM users u
       JOIN organization_members om ON om.user_id = u.id AND om.org_id = $2
       WHERE u.id = $1`,
      [token.user_id, targetOrgId],
    );
    if (!account.rows.length || account.rows[0].user_status !== 'active' || account.rows[0].membership_status !== 'active') {
      throw ApiError.forbidden('The Lumo account is not an active member of this workspace.', 'telegram_not_member');
    }
    const link = await q.query<any>(
      `INSERT INTO telegram_user_links
        (org_id, bot_id, telegram_user_id, telegram_username, telegram_display_name, user_id, agent_id, language, status, linked_at, last_seen_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'active',now(),now())
       ON CONFLICT (bot_id, telegram_user_id) DO UPDATE
         SET org_id = EXCLUDED.org_id, user_id = EXCLUDED.user_id, status = 'active', linked_at = now(), last_seen_at = now(),
             agent_id = EXCLUDED.agent_id,
             language = COALESCE(EXCLUDED.language, telegram_user_links.language),
             telegram_username = EXCLUDED.telegram_username,
             telegram_display_name = EXCLUDED.telegram_display_name,
             revoked_at = NULL, revoked_by = NULL
       RETURNING id`,
      [targetOrgId, bot.id, telegramUserId, username, displayName, token.user_id, token.agent_id ?? null, language],
    );
    await q.query(
      `INSERT INTO telegram_activity_logs (org_id, bot_id, telegram_user_id, actor_user_id, action, status, detail)
       VALUES ($1,$2,$3,$4,'link.consumed','ok','Telegram account linked')`,
      [targetOrgId, bot.id, telegramUserId, token.user_id],
    );
    return {
      id: link.rows[0]!.id,
      userId: token.user_id,
      telegramUserId,
      displayName,
      username,
      orgId: targetOrgId,
      agentId: token.agent_id ?? null,
    };
  });
}

export async function listLinkedUsers(orgId: string, botId: string) {
  await getBotRow(orgId, botId);
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT l.id, l.telegram_user_id, l.telegram_username, l.telegram_display_name, l.status,
              l.linked_at, l.last_seen_at, l.revoked_at,
              u.id AS user_id, u.name AS user_name, u.email AS user_email, u.status AS user_status,
              om.role, om.status AS membership_status
       FROM telegram_user_links l
       LEFT JOIN users u ON u.id = l.user_id
       LEFT JOIN organization_members om ON om.user_id = l.user_id AND om.org_id = l.org_id
       WHERE l.org_id = $1 AND l.bot_id = $2
       ORDER BY l.last_seen_at DESC NULLS LAST, l.linked_at DESC
       LIMIT 300`,
      [orgId, botId],
    );
    return rows.map((row: any) => ({
      id: row.id,
      telegramUserId: String(row.telegram_user_id),
      telegramUsername: row.telegram_username,
      telegramDisplayName: row.telegram_display_name,
      status: row.status,
      linkedAt: row.linked_at,
      lastSeenAt: row.last_seen_at,
      userId: row.user_id,
      userName: row.user_name,
      userEmail: row.user_email,
      role: row.role,
      membershipStatus: row.membership_status,
      userStatus: row.user_status,
    }));
  });
}

export async function setLinkStatus(
  orgId: string,
  userId: string,
  botId: string,
  linkId: string,
  status: 'active' | 'suspended' | 'revoked',
) {
  await getBotRow(orgId, botId);
  await withTenant({ orgId, userId }, async (q) => {
    const { rowCount } = await q.query(
      `UPDATE telegram_user_links
       SET status = $3, revoked_at = CASE WHEN $3 = 'revoked' THEN now() ELSE NULL END, revoked_by = $4
       WHERE id = $1 AND org_id = $2 AND bot_id = $5`,
      [linkId, orgId, status, userId, botId],
    );
    if (!rowCount) throw ApiError.notFound('Telegram link not found');
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: `telegram.link_${status}`,
      resourceType: 'telegram_link',
      resourceId: linkId,
    });
  });
  await logActivity(orgId, botId, { actorUserId: userId, action: `link.${status}` });
  return { ok: true, status };
}

export async function unlinkSelf(orgId: string, userId: string, botId: string) {
  await getBotRow(orgId, botId);
  const result = await withTenant({ orgId, userId }, async (q) =>
    q.query(
      `UPDATE telegram_user_links SET status = 'revoked', revoked_at = now(), revoked_by = $3
       WHERE org_id = $1 AND bot_id = $2 AND user_id = $3 AND status <> 'revoked'`,
      [orgId, botId, userId],
    ),
  );
  await logActivity(orgId, botId, { actorUserId: userId, action: 'link.self_unlinked' });
  return { ok: true, removed: result.rowCount };
}

/* --------------------------------- menus ---------------------------------- */

function validateMenuConfig(input: unknown): TelegramMenuConfig {
  const raw = input as any;
  if (!raw || typeof raw !== 'object') throw ApiError.badRequest('Menu configuration is missing');
  if (!TELEGRAM_MENU_TEMPLATES.some((template) => template.id === raw.template)) {
    throw ApiError.badRequest('Unknown menu template');
  }
  if (!Array.isArray(raw.items) || raw.items.length === 0) throw ApiError.badRequest('A menu needs at least one item');
  if (raw.items.length > MAX_MENU_ITEMS) throw ApiError.badRequest(`A menu can hold at most ${MAX_MENU_ITEMS} items`);
  const seen = new Set<string>();
  const items: TelegramMenuItem[] = raw.items.map((item: any) => {
    const actionKey = String(item?.action ?? '');
    const builtin = ACTION_BY_ID[actionKey as TelegramActionId];
    const skillKey = skillKeyFromAction(actionKey);
    if (!builtin && !skillKey) throw ApiError.badRequest(`Unknown menu action: ${actionKey}`);
    if (skillKey && !isValidTelegramSkillKey(skillKey)) throw ApiError.badRequest(`Unknown menu action: ${actionKey}`);
    const dedupeKey = builtin ? builtin.id : actionKey;
    if (seen.has(dedupeKey)) throw ApiError.badRequest(`Duplicate menu action: ${dedupeKey}`);
    seen.add(dedupeKey);
    const label = String(item?.label ?? builtin?.label ?? skillKey ?? '').trim().slice(0, 40);
    if (!label) throw ApiError.badRequest('Every menu item needs a label');
    const roles = Array.isArray(item?.roles)
      ? [...new Set(item.roles.map(String).filter((role: string) => ['owner', 'admin', 'agent_manager', 'member', 'viewer'].includes(role)))]
      : [];
    return {
      id: builtin ? builtin.id : actionKey,
      action: builtin ? builtin.id : actionKey,
      label,
      enabled: item?.enabled !== false,
      // Permission always comes from the server-side action table. A client
      // cannot raise or lower it.
      permission: permissionForMenuItem(builtin ? builtin.id : actionKey),
      ...(item?.category ? { category: String(item.category).trim().slice(0, 40) } : {}),
      ...(roles.length ? { roles } : {}),
      ...(skillKey ? { skillKey } : {}),
    };
  });

  const itemIds = new Set(items.map((item) => item.id));

  // Commands: renameable, enable/disable. The action is always from the
  // server-side catalogue, so a renamed command cannot point to a fake handler.
  const rawCommands = raw.commands === undefined ? defaultCommands(raw.template) : raw.commands;
  if (!Array.isArray(rawCommands)) throw ApiError.badRequest('Commands must be a list');
  if (rawCommands.length > MAX_COMMANDS) throw ApiError.badRequest(`A menu can hold at most ${MAX_COMMANDS} commands`);
  const seenCommands = new Set<string>();
  const commands: TelegramCommandConfig[] = rawCommands.map((entry: any) => {
    const command = String(entry?.command ?? '').trim().toLowerCase().replace(/^\//, '');
    if (!/^[a-z][a-z0-9_]{0,30}$/.test(command)) throw ApiError.badRequest(`Invalid Telegram command: ${String(entry?.command)}`);
    if (seenCommands.has(command)) throw ApiError.badRequest(`Duplicate command: /${command}`);
    seenCommands.add(command);
    const action = String(entry?.action ?? command);
    const builtinCommand = (TELEGRAM_BUILTIN_COMMAND_ACTIONS as readonly string[]).includes(action);
    if (!builtinCommand && !ACTION_BY_ID[action as TelegramActionId]) {
      throw ApiError.badRequest(`Unknown command action: ${action}`);
    }
    const fallback = TELEGRAM_COMMAND_CATALOG.find((catalogEntry) => catalogEntry.action === action);
    const description = String(entry?.description ?? fallback?.description ?? 'Command').trim().slice(0, 120);
    return { command, description, action, enabled: entry?.enabled !== false };
  });

  const rawReply = raw.replyKeyboard;
  let replyKeyboard: TelegramReplyKeyboardConfig;
  if (rawReply && typeof rawReply === 'object') {
    const allowed = Array.isArray(rawReply.itemIds)
      ? rawReply.itemIds.map(String).filter((id: string) => itemIds.has(id)).slice(0, MAX_REPLY_BUTTONS)
      : [];
    replyKeyboard = { enabled: rawReply.enabled === true, itemIds: allowed };
  } else {
    replyKeyboard = { enabled: false, itemIds: items.slice(0, 6).map((item) => item.id) };
  }

  const localized: Partial<Record<string, TelegramLanguageOverrides>> = {};
  if (raw.localized && typeof raw.localized === 'object') {
    for (const language of TELEGRAM_LANGUAGES) {
      const entry = (raw.localized as any)[language];
      if (!entry || typeof entry !== 'object') continue;
      const overrides: TelegramLanguageOverrides = {};
      if (entry.welcomeMessage) overrides.welcomeMessage = String(entry.welcomeMessage).slice(0, 1000);
      if (entry.helpMessage) overrides.helpMessage = String(entry.helpMessage).slice(0, 1500);
      if (entry.defaultResponse) overrides.defaultResponse = String(entry.defaultResponse).slice(0, 800);
      if (entry.labels && typeof entry.labels === 'object') {
        const labels: Record<string, string> = {};
        for (const [itemId, label] of Object.entries(entry.labels)) {
          if (itemIds.has(itemId) && typeof label === 'string' && label.trim()) labels[itemId] = label.trim().slice(0, 40);
        }
        if (Object.keys(labels).length) overrides.labels = labels;
      }
      if (entry.commandDescriptions && typeof entry.commandDescriptions === 'object') {
        const commandDescriptions: Record<string, string> = {};
        for (const [command, description] of Object.entries(entry.commandDescriptions)) {
          if (seenCommands.has(command) && typeof description === 'string' && description.trim()) {
            commandDescriptions[command] = description.trim().slice(0, 120);
          }
        }
        if (Object.keys(commandDescriptions).length) overrides.commandDescriptions = commandDescriptions;
      }
      if (Object.keys(overrides).length) localized[language] = overrides;
    }
  }

  return {
    template: raw.template as TelegramTemplateId,
    welcomeMessage: String(raw.welcomeMessage ?? '').slice(0, 1000),
    helpMessage: String(raw.helpMessage ?? '').slice(0, 1500),
    defaultResponse: String(raw.defaultResponse ?? '').slice(0, 800),
    items,
    commands,
    replyKeyboard,
    localized,
  };
}

interface MenuRow {
  id: string;
  template: string;
  draft_config: TelegramMenuConfig;
  published_config: TelegramMenuConfig | null;
  published_version: number;
  published_at: string | null;
  agent_id: string | null;
}

const NO_AGENT = '00000000-0000-0000-0000-000000000000';

async function findMenuRow(botId: string, agentId?: string | null): Promise<MenuRow | null> {
  return dbOne<MenuRow>(
    `SELECT id, template, draft_config, published_config, published_version, published_at, agent_id
     FROM telegram_menus WHERE bot_id = $1 AND COALESCE(agent_id, '${NO_AGENT}'::uuid) = COALESCE($2::uuid, '${NO_AGENT}'::uuid)`,
    [botId, agentId ?? null],
  );
}

async function derivedMenuConfig(bot: BotRow, agentId?: string | null): Promise<TelegramMenuConfig> {
  const base = await findMenuRow(bot.id, null);
  const template = (base?.template as TelegramTemplateId) ?? 'general';
  let skills: { key: string; name: string }[] = [];
  if (agentId) {
    const rows = await dbQuery<{ key: string; name: string }>(
      `SELECT t.key, t.name FROM agent_tools at JOIN tools t ON t.id = at.tool_id
       WHERE at.agent_id = $1 AND at.enabled AND t.is_enabled AND (t.org_id = $2 OR t.org_id IS NULL)
       ORDER BY t.name LIMIT 8`,
      [agentId, bot.org_id],
    );
    skills = rows.rows;
  }
  return menuConfigForTemplate(template, bot.display_name ?? bot.username, {
    welcomeMessage: bot.welcome_message,
    skills,
  });
}

async function ensureMenuRow(orgId: string | null, userId: string | null, bot: BotRow, agentId?: string | null): Promise<MenuRow> {
  const existing = await findMenuRow(bot.id, agentId);
  if (existing) return existing;
  const configJson = await derivedMenuConfig(bot, agentId);
  const inserted = await dbQuery<{ id: string }>(
    `INSERT INTO telegram_menus (org_id, bot_id, agent_id, template, draft_config, published_config, published_version, updated_by, published_by, published_at)
     VALUES ($1,$2,$3,$4,$5,$5,1,$6,$6,now()) RETURNING id`,
    [orgId, bot.id, agentId ?? null, configJson.template, JSON.stringify(configJson), userId],
  );
  const id = inserted.rows[0]!.id;
  await dbQuery(
    `INSERT INTO telegram_menu_versions (org_id, menu_id, version, config, published_by) VALUES ($1,$2,1,$3,$4)`,
    [orgId, id, JSON.stringify(configJson), userId],
  );
  return {
    id,
    template: configJson.template,
    draft_config: configJson,
    published_config: configJson,
    published_version: 1,
    published_at: new Date().toISOString(),
    agent_id: agentId ?? null,
  };
}

export async function getMenu(orgId: string, botId: string, agentId?: string | null) {
  const bot = await getBotRow(orgId, botId);
  if (agentId) {
    const agent = await dbOne('SELECT id FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [agentId, orgId]);
    if (!agent) throw ApiError.notFound('Agent not found in this workspace');
  }
  return withTenant({ orgId }, async (q) => {
    const existing = await findMenuRow(bot.id, agentId ?? null);
    const derived = existing ? null : await derivedMenuConfig(bot, agentId ?? null);
    const row = existing ?? {
      id: null as unknown as string,
      template: derived!.template,
      draft_config: derived!,
      published_config: derived!,
      published_version: 1,
      published_at: null as string | null,
      agent_id: agentId ?? null,
    };
    const versions = existing
      ? await q.query<any>(
          `SELECT version, published_at FROM telegram_menu_versions WHERE menu_id = $1 ORDER BY version DESC LIMIT 20`,
          [existing.id],
        )
      : { rows: [{ version: 1, published_at: null }] };
    return {
      menu: {
        id: existing?.id ?? null,
        agentId: agentId ?? null,
        persisted: Boolean(existing),
        template: row.template,
        draft: row.draft_config,
        published: row.published_config,
        publishedVersion: row.published_version,
        publishedAt: row.published_at,
        versions: versions.rows.map((version: any) => ({
          version: version.version,
          publishedAt: version.published_at,
        })),
      },
      actions: TELEGRAM_ACTIONS,
      templates: TELEGRAM_MENU_TEMPLATES,
      commands: TELEGRAM_COMMAND_CATALOG,
      languages: TELEGRAM_LANGUAGES,
    };
  });
}

export async function saveMenu(orgId: string, userId: string, botId: string, input: unknown, agentId?: string | null) {
  const bot = await getBotRow(orgId, botId);
  if (agentId) {
    const agent = await dbOne('SELECT id FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [agentId, orgId]);
    if (!agent) throw ApiError.notFound('Agent not found in this workspace');
  }
  const config = validateMenuConfig(input);
  const row = await ensureMenuRow(orgId, userId, bot, agentId ?? null);
  await withTenant({ orgId, userId }, async (q) => {
    const { rowCount } = await q.query(
      `UPDATE telegram_menus SET draft_config = $3, template = $4, updated_by = $2, updated_at = now()
       WHERE org_id = $1 AND id = $5`,
      [orgId, userId, JSON.stringify(config), config.template, row.id],
    );
    if (!rowCount) throw ApiError.notFound('Menu not found');
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'telegram.menu_draft_saved',
      resourceType: 'telegram_menu',
      resourceId: row.id,
      metadata: { items: config.items.length, agentId: agentId ?? null },
    });
  });
  return getMenu(orgId, botId, agentId);
}

export async function publishMenu(orgId: string, userId: string, botId: string, agentId?: string | null) {
  const bot = await getBotRow(orgId, botId);
  const ensured = await ensureMenuRow(orgId, userId, bot, agentId ?? null);
  const result = await withTenant({ orgId, userId }, async (q) => {
    const menu = await q.query<any>('SELECT * FROM telegram_menus WHERE id = $1 FOR UPDATE', [ensured.id]);
    if (!menu.rows.length) throw ApiError.notFound('Menu not found');
    const row = menu.rows[0];
    const config = validateMenuConfig(row.draft_config);
    const latest = await q.query<{ max: number }>(
      'SELECT COALESCE(MAX(version), 0)::int AS max FROM telegram_menu_versions WHERE menu_id = $1',
      [row.id],
    );
    const nextVersion = Math.max(Number(row.published_version ?? 0), Number(latest.rows[0]?.max ?? 0)) + 1;
    await q.query(
      `INSERT INTO telegram_menu_versions (org_id, menu_id, version, config, published_by)
       VALUES ($1,$2,$3,$4,$5)`,
      [orgId, row.id, nextVersion, JSON.stringify(config), userId],
    );
    await q.query(
      `UPDATE telegram_menus
       SET published_config = $2, published_version = $3, published_by = $4, published_at = now(), updated_at = now()
       WHERE id = $1`,
      [row.id, JSON.stringify(config), nextVersion, userId],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'telegram.menu_published',
      resourceType: 'telegram_menu',
      resourceId: row.id,
      metadata: { version: nextVersion, agentId: agentId ?? null },
    });
    return { version: nextVersion };
  });
  await logActivity(orgId, bot.id, {
    actorUserId: userId,
    action: 'menu.published',
    detail: `v${result.version}${agentId ? ` agent ${agentId}` : ''}`,
  });
  // Telegram command lists are bot-wide. Only the default menu sets them.
  if (!agentId) await syncBotCommands(bot).catch(() => {});
  return { ok: true, version: result.version, ...(await getMenu(orgId, botId, agentId)) };
}

export async function restoreMenuVersion(orgId: string, userId: string, botId: string, version: number, agentId?: string | null) {
  const bot = await getBotRow(orgId, botId);
  const row = await findMenuRow(bot.id, agentId ?? null);
  if (!row) throw ApiError.notFound('Menu not found');
  await withTenant({ orgId, userId }, async (q) => {
    const stored = await q.query<any>(
      'SELECT config FROM telegram_menu_versions WHERE menu_id = $1 AND version = $2',
      [row.id, version],
    );
    if (!stored.rows.length) throw ApiError.notFound('Menu version not found');
    const config = validateMenuConfig(stored.rows[0].config);
    await q.query('UPDATE telegram_menus SET draft_config = $2, template = $3, updated_by = $4, updated_at = now() WHERE id = $1', [
      row.id,
      JSON.stringify(config),
      config.template,
      userId,
    ]);
  });
  return publishMenu(orgId, userId, botId, agentId);
}

/** Preview a menu (saved draft or a proposed config) for a role and language. */
export async function previewMenu(
  orgId: string,
  botId: string,
  input: { agentId?: string | null; config?: unknown; role?: string; language?: string; chatType?: string },
) {
  const bot = await getBotRow(orgId, botId);
  let config: TelegramMenuConfig;
  if (input.config !== undefined) config = validateMenuConfig(input.config);
  else config = (await getMenu(orgId, botId, input.agentId)).menu.draft;
  const roles = ['owner', 'admin', 'agent_manager', 'member', 'viewer'];
  const publicPreview = input.role === 'public';
  const role = roles.includes(input.role ?? '') ? input.role! : publicPreview ? null : 'owner';
  const language = normalizeTelegramLanguage(input.language ?? 'en');
  const identity: TelegramIdentity = {
    telegramUserId: '0',
    chatId: '0',
    linked: !publicPreview,
    publicMode: publicPreview,
    role,
    userId: null,
    displayName: 'Preview',
    chatType: input.chatType === 'group' ? 'supergroup' : 'private',
    linkStatus: publicPreview ? null : 'active',
    orgId,
    agentId: input.agentId ?? bot.agent_id ?? null,
    language,
  };
  const localized = localizeMenuConfig(config, language);
  return {
    language,
    text: localized.welcomeMessage,
    inlineKeyboard: menuKeyboard(localized, identity),
    replyKeyboard: replyKeyboardFor(localized, identity),
    commands: (localized.commands ?? []).filter((command) => command.enabled),
    items: allowedMenuItems(localized, identity),
  };
}

export async function syncBotCommands(bot: BotRow, configOverride?: TelegramMenuConfig) {
  const token = decryptSecret(bot.token_enc);
  let config = configOverride;
  if (!config) {
    const row = await findMenuRow(bot.id, null);
    config = (row?.published_config ?? row?.draft_config) as TelegramMenuConfig | undefined;
  }
  const configured = (config?.commands ?? defaultCommands('general'))
    .filter((command) => command.enabled)
    .slice(0, 100)
    .map((command) => ({ command: command.command, description: (command.description || command.command).slice(0, 256) }));
  const commands = configured.length ? configured : defaultCommands('general').map((c) => ({ command: c.command, description: c.description }));
  const response = await telegramCall('setMyCommands', token, {
    commands,
    scope: { type: 'default' },
  });
  return { ok: Boolean(response.data?.ok), commands };
}

/* --------------------------- access policy, groups ------------------------ */

export async function getPolicy(orgId: string, botId: string) {
  await getBotRow(orgId, botId);
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM telegram_access_policies WHERE org_id = $1 AND bot_id = $2', [
      orgId,
      botId,
    ]);
    return rows[0] ?? null;
  });
}

export async function updatePolicy(
  orgId: string,
  userId: string,
  botId: string,
  input: { publicAccessEnabled?: boolean; publicRateLimit?: number; allowGroups?: boolean; publicAgentNote?: string | null },
) {
  await getBotRow(orgId, botId);
  await withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `INSERT INTO telegram_access_policies
        (org_id, bot_id, public_access_enabled, public_rate_limit, allow_groups, public_agent_note)
       VALUES ($1,$2,COALESCE($3,false),COALESCE($4,20),COALESCE($5,false),$6)
       ON CONFLICT (bot_id) DO UPDATE SET
         public_access_enabled = COALESCE($3, telegram_access_policies.public_access_enabled),
         public_rate_limit = COALESCE($4, telegram_access_policies.public_rate_limit),
         allow_groups = COALESCE($5, telegram_access_policies.allow_groups),
         public_agent_note = $6,
         updated_at = now()`,
      [
        orgId,
        botId,
        input.publicAccessEnabled ?? null,
        input.publicRateLimit ?? null,
        input.allowGroups ?? null,
        input.publicAgentNote === undefined ? null : input.publicAgentNote,
      ],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'telegram.access_policy_updated',
      resourceType: 'telegram_bot',
      resourceId: botId,
      metadata: { ...input },
    });
  });
  await logActivity(orgId, botId, { actorUserId: userId, action: 'policy.updated' });
  return getPolicy(orgId, botId);
}

export async function listGroups(orgId: string, botId: string) {
  await getBotRow(orgId, botId);
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      'SELECT * FROM telegram_groups WHERE org_id = $1 AND bot_id = $2 ORDER BY created_at DESC',
      [orgId, botId],
    );
    return rows.map(publicGroup);
  });
}

export async function upsertGroup(
  orgId: string,
  userId: string,
  botId: string,
  input: { chatId: string; title?: string | null; status: 'pending' | 'allowed' | 'blocked'; agentId?: string | null },
) {
  await getBotRow(orgId, botId);
  if (!/^-?\d{1,20}$/.test(input.chatId)) throw ApiError.badRequest('Group chat id must be a Telegram numeric id');
  await withTenant({ orgId, userId }, async (q) => {
    if (input.agentId) {
      const agent = await q.query('SELECT id FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [
        input.agentId,
        orgId,
      ]);
      if (!agent.rows.length) throw ApiError.notFound('Agent not found');
    }
    await q.query(
      `INSERT INTO telegram_groups (org_id, bot_id, chat_id, title, status, agent_id, approved_by, approved_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (bot_id, chat_id) DO UPDATE SET
         title = COALESCE(EXCLUDED.title, telegram_groups.title),
         status = EXCLUDED.status,
         agent_id = EXCLUDED.agent_id,
         approved_by = CASE WHEN EXCLUDED.status = 'allowed' THEN EXCLUDED.approved_by ELSE telegram_groups.approved_by END,
         approved_at = CASE WHEN EXCLUDED.status = 'allowed' THEN now() ELSE telegram_groups.approved_at END`,
      [
        orgId,
        botId,
        input.chatId,
        input.title?.slice(0, 200) ?? null,
        input.status,
        input.agentId ?? null,
        input.status === 'allowed' ? userId : null,
        input.status === 'allowed' ? new Date().toISOString() : null,
      ],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: `telegram.group_${input.status}`,
      resourceType: 'telegram_group',
      resourceId: input.chatId,
    });
  });
  await logActivity(orgId, botId, { actorUserId: userId, action: `group.${input.status}`, detail: input.chatId });
  return listGroups(orgId, botId);
}

export async function deleteGroup(orgId: string, userId: string, botId: string, groupId: string) {
  await getBotRow(orgId, botId);
  await withTenant({ orgId, userId }, async (q) => {
    await q.query('DELETE FROM telegram_groups WHERE id = $1 AND org_id = $2 AND bot_id = $3', [groupId, orgId, botId]);
  });
  return listGroups(orgId, botId);
}

/* -------------------------------- overview -------------------------------- */

export async function overview(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const stats = await q.query<any>(
      `SELECT
         (SELECT COUNT(*)::int FROM telegram_bots WHERE org_id = $1 AND status <> 'disconnected') AS bots,
         (SELECT COUNT(*)::int FROM telegram_bots WHERE org_id = $1 AND status = 'active') AS active_bots,
         (SELECT COUNT(*)::int FROM telegram_bots WHERE org_id = $1 AND (status = 'error' OR webhook_status = 'failed') AND status <> 'disconnected') AS unhealthy_bots,
         (SELECT COUNT(*)::int FROM telegram_user_links WHERE org_id = $1 AND status = 'active') AS linked_users,
         (SELECT COUNT(*)::int FROM telegram_user_links WHERE org_id = $1 AND status = 'suspended') AS suspended_users,
         (SELECT COUNT(*)::int FROM telegram_activity_logs WHERE org_id = $1) AS activity_events,
         (SELECT COUNT(*)::int FROM telegram_webhook_events WHERE org_id = $1 AND status IN ('failed','dead')) AS failed_events,
         (SELECT COUNT(*)::int FROM telegram_activity_logs WHERE org_id = $1 AND status = 'error') AS processing_errors,
         (SELECT COUNT(*)::int FROM conversations c WHERE c.org_id = $1 AND c.channel = 'telegram'
            AND c.last_message_at >= now() - interval '7 days') AS active_conversations,
         (SELECT COUNT(*)::int FROM messages m JOIN conversations c ON c.id = m.conversation_id
            WHERE c.org_id = $1 AND c.channel = 'telegram' AND m.role = 'user') AS telegram_messages,
         (SELECT COUNT(DISTINCT b.agent_id)::int FROM telegram_bots b WHERE b.org_id = $1 AND b.agent_id IS NOT NULL) AS assigned_agents`,
      [orgId],
    );
    const recent = await q.query<any>(
      `SELECT l.id, l.action, l.status, l.detail, l.created_at, l.telegram_user_id,
              b.username AS bot_username
       FROM telegram_activity_logs l JOIN telegram_bots b ON b.id = l.bot_id
       WHERE l.org_id = $1 ORDER BY l.created_at DESC LIMIT 12`,
      [orgId],
    );
    const bots = await q.query<any>(
      `${BOT_QUERY} WHERE b.org_id = $1 AND b.status <> 'disconnected' ORDER BY b.created_at DESC LIMIT 20`,
      [orgId],
    );
    const row = stats.rows[0] ?? {};
    return {
      stats: {
        bots: row.bots ?? 0,
        activeBots: row.active_bots ?? 0,
        unhealthyBots: row.unhealthy_bots ?? 0,
        linkedUsers: row.linked_users ?? 0,
        suspendedUsers: row.suspended_users ?? 0,
        activityEvents: row.activity_events ?? 0,
        failedEvents: row.failed_events ?? 0,
        processingErrors: row.processing_errors ?? 0,
        activeConversations: row.active_conversations ?? 0,
        telegramMessages: row.telegram_messages ?? 0,
        assignedAgents: row.assigned_agents ?? 0,
      },
      recentActivity: recent.rows.map((entry: any) => ({
        id: entry.id,
        action: entry.action,
        status: entry.status,
        detail: entry.detail,
        botUsername: entry.bot_username,
        telegramUserId: entry.telegram_user_id == null ? null : String(entry.telegram_user_id),
        createdAt: entry.created_at,
      })),
      bots: bots.rows.map(publicBot),
    };
  });
}

export async function listActivity(orgId: string, botId: string | null, limit = 100) {
  return withTenant({ orgId }, async (q) => {
    const params: unknown[] = [orgId];
    let where = 'l.org_id = $1';
    if (botId) {
      params.push(botId);
      where += ` AND l.bot_id = $${params.length}`;
    }
    params.push(Math.min(Math.max(limit, 1), MAX_ACTIVITY_ROWS));
    const { rows } = await q.query(
      `SELECT l.id, l.bot_id, l.action, l.status, l.detail, l.metadata, l.telegram_user_id, l.created_at,
              b.username AS bot_username
       FROM telegram_activity_logs l JOIN telegram_bots b ON b.id = l.bot_id
       WHERE ${where} ORDER BY l.created_at DESC LIMIT $${params.length}`,
      params,
    );
    return rows.map((row: any) => ({
      id: row.id,
      botId: row.bot_id,
      botUsername: row.bot_username,
      action: row.action,
      status: row.status,
      detail: row.detail,
      telegramUserId: row.telegram_user_id == null ? null : String(row.telegram_user_id),
      createdAt: row.created_at,
    }));
  });
}

export async function listConversations(orgId: string, botId: string) {
  const bot = await getBotRow(orgId, botId);
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT c.id, c.title, c.status, c.last_message_at, c.created_at, a.name AS agent_name,
              (SELECT COUNT(*)::int FROM messages m WHERE m.conversation_id = c.id) AS message_count
       FROM conversations c LEFT JOIN agents a ON a.id = c.agent_id
       WHERE c.org_id = $1 AND c.channel = 'telegram' AND c.external_ref LIKE $2
       ORDER BY c.last_message_at DESC NULLS LAST LIMIT 100`,
      [orgId, `tc_bot_${bot.id}_%`],
    );
    return rows.map((row: any) => ({
      id: row.id,
      title: row.title,
      status: row.status,
      agentName: row.agent_name,
      messageCount: row.message_count,
      lastMessageAt: row.last_message_at,
      createdAt: row.created_at,
    }));
  });
}

/* --------------------------- webhook processing --------------------------- */

interface TelegramIdentity {
  telegramUserId: string;
  chatId: string;
  linked: boolean;
  publicMode: boolean;
  role: string | null;
  userId: string | null;
  displayName: string | null;
  chatType: string;
  linkStatus: string | null;
  orgId: string | null;
  agentId: string | null;
  language: string;
}

const publicRates = new Map<string, { count: number; windowStart: number }>();

function allowPublicRate(botId: string, telegramUserId: string, limit: number): boolean {
  const key = `${botId}:${telegramUserId}`;
  const now = Date.now();
  const entry = publicRates.get(key);
  if (!entry || now - entry.windowStart > 60_000) {
    publicRates.set(key, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count += 1;
  return true;
}

async function resolveIdentity(bot: BotRow, chat: any, from: any): Promise<TelegramIdentity> {
  const telegramUserId = String(from?.id ?? '');
  const chatId = String(chat?.id ?? '');
  const chatType = String(chat?.type ?? 'private');
  const policy = bot.org_id
    ? await dbOne<any>('SELECT * FROM telegram_access_policies WHERE bot_id = $1 AND org_id = $2', [bot.id, bot.org_id])
    : null;
  const link = await dbOne<any>(
    `SELECT l.*, u.status AS user_status, om.role, om.status AS membership_status
     FROM telegram_user_links l
     LEFT JOIN users u ON u.id = l.user_id
     LEFT JOIN organization_members om ON om.user_id = l.user_id AND om.org_id = l.org_id
     WHERE l.bot_id = $1 AND l.telegram_user_id = $2`,
    [bot.id, telegramUserId],
  );
  const linked = Boolean(
    link &&
      link.status === 'active' &&
      link.user_id &&
      link.user_status === 'active' &&
      link.membership_status === 'active',
  );
  if (link) {
    await dbQuery('UPDATE telegram_user_links SET last_seen_at = now() WHERE id = $1', [link.id]).catch(() => {});
  }
  return {
    telegramUserId,
    chatId,
    chatType,
    linked,
    publicMode: !linked && chatType === 'private' && Boolean(policy?.public_access_enabled),
    role: linked ? link.role : null,
    userId: linked ? link.user_id : null,
    displayName: [from?.first_name, from?.last_name].filter(Boolean).join(' ') || null,
    linkStatus: link?.status ?? null,
    orgId: linked ? (link.org_id as string) : bot.org_id,
    agentId: linked ? ((link.agent_id as string | null) ?? bot.agent_id) : bot.agent_id,
    language: normalizeTelegramLanguage(link?.language ?? from?.language_code ?? bot.default_language),
  };
}

function menuItemAllowed(item: TelegramMenuItem, identity: TelegramIdentity): boolean {
  if (!item.enabled) return false;
  if (item.roles && item.roles.length && (!identity.role || !item.roles.includes(identity.role))) return false;
  if (identity.publicMode) return item.permission === null && (item.action === 'chat' || item.action === 'help');
  if (!identity.linked) return false;
  if (identity.chatType !== 'private' && ['approvals', 'documents', 'scan_document', 'scan_code'].includes(item.action)) {
    return false;
  }
  const permission = item.permission ?? permissionForMenuItem(item.action);
  return !permission || hasPermission(identity.role as any, permission as Permission);
}

function allowedMenuItems(configValue: TelegramMenuConfig, identity: TelegramIdentity) {
  return configValue.items.filter((item) => menuItemAllowed(item, identity));
}

function menuKeyboard(configValue: TelegramMenuConfig, identity: TelegramIdentity) {
  const items = allowedMenuItems(configValue, identity);
  const rows: { text: string; callback_data: string }[][] = [];
  for (let index = 0; index < items.length; index += 2) {
    rows.push(
      items.slice(index, index + 2).map((item) => ({
        text: item.label.slice(0, 60),
        callback_data: callbackData(item.action).slice(0, 64),
      })),
    );
  }
  return rows;
}

function replyKeyboardFor(
  configValue: TelegramMenuConfig,
  identity: TelegramIdentity,
): { keyboard: { text: string }[][]; resize_keyboard: boolean; is_persistent: boolean } | null {
  const reply = configValue.replyKeyboard;
  if (!reply?.enabled) return null;
  const items = allowedMenuItems(configValue, identity).filter((item) => reply.itemIds.includes(item.id));
  if (!items.length) return null;
  const rows: { text: string }[][] = [];
  for (let index = 0; index < items.length; index += 2) {
    rows.push(items.slice(index, index + 2).map((item) => ({ text: item.label.slice(0, 40) })));
  }
  return { keyboard: rows, resize_keyboard: true, is_persistent: true };
}

async function publishedMenu(bot: BotRow, agentId?: string | null): Promise<TelegramMenuConfig> {
  if (agentId) {
    const agentRow = await findMenuRow(bot.id, agentId);
    const agentConfig = agentRow?.published_config ?? agentRow?.draft_config;
    if (agentConfig) return agentConfig as TelegramMenuConfig;
  }
  const row = await findMenuRow(bot.id, null);
  const menuValue = row?.published_config ?? row?.draft_config;
  if (menuValue) return menuValue as TelegramMenuConfig;
  return derivedMenuConfig(bot, agentId ?? bot.agent_id ?? null);
}

function actionAllowed(itemAction: string, identity: TelegramIdentity): boolean {
  if (identity.publicMode) return itemAction === 'chat' || itemAction === 'help';
  if (!identity.linked) return false;
  if (identity.chatType !== 'private' && ['approvals', 'documents', 'scan_document', 'scan_code'].includes(itemAction)) {
    return false;
  }
  if (isSkillAction(itemAction) && !skillKeyFromAction(itemAction)) return false;
  const permission = permissionForMenuItem(itemAction);
  if (isSkillAction(itemAction) && !permission) return false;
  return !permission || hasPermission(identity.role as any, permission as Permission);
}

async function notifyUnlinked(bot: BotRow, chatId: string, language: string) {
  const token = decryptSecret(bot.token_enc);
  await sendMessage(
    token,
    chatId,
    `${t(language, 'link.notLinked')}\n\n${BRAND.name}: Integrations → Telegram.`,
  );
}

async function sendMenu(bot: BotRow, identity: TelegramIdentity, configValue: TelegramMenuConfig, prefix?: string) {
  const token = decryptSecret(bot.token_enc);
  const localized = localizeMenuConfig(configValue, identity.language);
  const intro = identity.publicMode
    ? t(identity.language, 'menu.publicAccess')
    : t(identity.language, 'menu.signedIn', {
        name: identity.displayName ?? 'Telegram user',
        role: identity.role ? ` · ${identity.role.replace('_', ' ')}` : '',
      });
  const text = `${prefix ? `${prefix}\n\n` : ''}${localized.welcomeMessage || bot.welcome_message || t(identity.language, 'menu.choose')}\n\n${intro}`;
  const replyKeyboard = replyKeyboardFor(localized, identity);
  if (replyKeyboard) {
    await sendMessage(token, identity.chatId, text, undefined, replyKeyboard);
    await sendMessage(
      token,
      identity.chatId,
      localized.defaultResponse || t(identity.language, 'menu.choose'),
      menuKeyboard(localized, identity),
    );
    return;
  }
  await sendMessage(token, identity.chatId, text, menuKeyboard(localized, identity));
}

async function resolveAgentId(bot: BotRow, identity: TelegramIdentity): Promise<string | null> {
  const direct = identity.agentId ?? bot.agent_id;
  if (direct) return direct;
  const orgId = identity.orgId;
  if (!orgId) return null;
  const row = await dbOne<{ id: string }>(
    `SELECT id FROM agents WHERE org_id = $1 AND status = 'active' AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 1`,
    [orgId],
  );
  return row?.id ?? null;
}

function approvalRecipient(argumentsValue: any): string {
  const args = argumentsValue && typeof argumentsValue === 'object' ? argumentsValue : {};
  const candidate = args.recipient ?? args.to ?? args.email ?? args.url ?? args.website ?? args.amount ?? args.phone ?? args.chatId;
  if (candidate === undefined || candidate === null) return '—';
  const textValue = typeof candidate === 'string' ? candidate : JSON.stringify(candidate);
  return textValue.slice(0, 160);
}

async function sendApprovalRequest(
  bot: BotRow,
  identity: TelegramIdentity,
  input: { executionId: string; toolKey?: string; args?: unknown; reason?: string },
) {
  const orgId = identity.orgId;
  const token = decryptSecret(bot.token_enc);
  const row = orgId
    ? await dbOne<any>('SELECT tool_key, arguments, approval_expires_at, status FROM tool_executions WHERE id = $1 AND org_id = $2', [
        input.executionId,
        orgId,
      ])
    : null;
  const toolKey = row?.tool_key ?? input.toolKey ?? 'unknown_action';
  const args = row?.arguments ?? input.args ?? {};
  const purpose =
    input.reason && input.reason.trim().length > 4
      ? input.reason
      : typeof (args as any)?.purpose === 'string'
        ? (args as any).purpose
        : 'Action requested by your assistant.';
  const expires = row?.approval_expires_at ? new Date(row.approval_expires_at).toLocaleString() : null;
  const text = [
    'Your agent wants to perform the following action:',
    '',
    `Action: ${toolKey}`,
    `Recipient: ${approvalRecipient(args)}`,
    `Purpose: ${String(purpose).slice(0, 300)}`,
    ...(expires ? [`Expires: ${expires}`] : []),
    '',
    'Approve or reject this action.',
  ].join('\n');
  const keyboard = [
    [
      { text: 'Approve', callback_data: `tc:approve:${input.executionId}`.slice(0, 64) },
      { text: 'Reject', callback_data: `tc:reject:${input.executionId}`.slice(0, 64) },
    ],
    [{ text: 'View details', callback_data: `tc:approval_view:${input.executionId}`.slice(0, 64) }],
  ];
  await sendMessage(token, identity.chatId, text, keyboard);
}

async function executeAgent(bot: BotRow, identity: TelegramIdentity, text: string) {
  const token = decryptSecret(bot.token_enc);
  const orgId = identity.orgId;
  if (!orgId) {
    await sendMessage(token, identity.chatId, t(identity.language, 'link.notLinked'));
    return;
  }
  const agentId = await resolveAgentId(bot, identity);
  if (!agentId) {
    await sendMessage(token, identity.chatId, t(identity.language, 'agent.none'));
    return;
  }
  const conversationId = await resolveExternalConversation(
    orgId,
    agentId,
    'telegram',
    `tc_bot_${bot.id}_${identity.chatId}`,
    identity.chatType === 'private' ? `Telegram · ${identity.displayName ?? identity.telegramUserId}` : 'Telegram group',
  );
  const { text: reply, events } = await runAgentTurn({
    orgId,
    agentId,
    conversationId,
    userId: identity.userId,
    channel: 'telegram',
    userMessage: text,
    // Public users never receive the agent's internal tools.
    ...(identity.publicMode ? { allowedToolKeys: [] } : {}),
  });
  const approval = events?.find((event: any) => event?.type === 'approval_required') as any;
  if (approval?.executionId) {
    await sendApprovalRequest(bot, identity, {
      executionId: String(approval.executionId),
      toolKey: approval.tool ?? approval.toolKey,
      args: approval.arguments,
      reason: approval.reason,
    });
    await logActivity(orgId, bot.id, {
      telegramUserId: identity.telegramUserId,
      actorUserId: identity.userId,
      action: 'approval.requested',
      detail: String(approval.tool ?? approval.toolKey ?? ''),
      metadata: { executionId: approval.executionId },
    });
    await dbQuery('UPDATE telegram_bots SET last_activity_at = now() WHERE id = $1', [bot.id]);
    return;
  }
  await sendMessage(token, identity.chatId, reply?.trim() || t(identity.language, 'agent.noReply'));
  await dbQuery('UPDATE telegram_bots SET last_activity_at = now() WHERE id = $1', [bot.id]);
}

async function sendDocumentList(bot: BotRow, identity: TelegramIdentity) {
  const orgId = identity.orgId;
  const token = decryptSecret(bot.token_enc);
  if (!orgId) {
    await sendMessage(token, identity.chatId, t(identity.language, 'link.notLinked'));
    return;
  }
  const docs = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT name, status, created_at FROM ocr_documents WHERE org_id = $1 ORDER BY created_at DESC LIMIT 10`,
      [orgId],
    );
    return rows;
  });
  if (!docs.length) {
    await sendMessage(token, identity.chatId, 'No documents are stored in this workspace yet.');
    return;
  }
  const text =
    `Recent documents (${docs.length}):\n\n` +
    docs
      .map((doc: any, index: number) => `${index + 1}. ${doc.name} · ${doc.status} · ${new Date(doc.created_at).toLocaleDateString()}`)
      .join('\n');
  await sendMessage(token, identity.chatId, text);
}

async function sendHistory(bot: BotRow, identity: TelegramIdentity) {
  const orgId = identity.orgId;
  const token = decryptSecret(bot.token_enc);
  if (!orgId) return;
  const rows = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT action, status, detail, created_at FROM telegram_activity_logs
       WHERE org_id = $1 AND bot_id = $2 AND telegram_user_id = $3
       ORDER BY created_at DESC LIMIT 10`,
      [orgId, bot.id, identity.telegramUserId],
    );
    return rows;
  });
  if (!rows.length) {
    await sendMessage(token, identity.chatId, 'No recent activity for your account.');
    return;
  }
  await sendMessage(
    token,
    identity.chatId,
    `Your recent activity:\n\n${rows
      .map((row: any) => `• ${row.action} · ${row.status}${row.detail ? ` · ${row.detail}` : ''}`)
      .join('\n')}`,
  );
}

async function sendApprovals(bot: BotRow, identity: TelegramIdentity) {
  const orgId = identity.orgId;
  const token = decryptSecret(bot.token_enc);
  if (!orgId) {
    await sendMessage(token, identity.chatId, t(identity.language, 'link.notLinked'));
    return;
  }
  const approvals = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT id, tool_key, arguments, created_at, approval_expires_at FROM tool_executions
       WHERE org_id = $1 AND status = 'pending_approval'
         AND (approval_expires_at IS NULL OR approval_expires_at > now())
       ORDER BY created_at DESC LIMIT 5`,
      [orgId],
    );
    return rows;
  });
  if (!approvals.length) {
    await sendMessage(token, identity.chatId, 'No pending approvals.');
    return;
  }
  const keyboard = approvals.flatMap((approval: any) => [
    [
      { text: `Approve ${String(approval.tool_key).slice(0, 20)}`, callback_data: `tc:approve:${approval.id}`.slice(0, 60) },
      { text: 'Reject', callback_data: `tc:reject:${approval.id}`.slice(0, 64) },
    ],
    [{ text: 'View details', callback_data: `tc:approval_view:${approval.id}`.slice(0, 64) }],
  ]);
  await sendMessage(
    token,
    identity.chatId,
    `Pending approvals (${approvals.length}):\n\n${approvals
      .map(
        (approval: any) =>
          `• ${approval.tool_key} · recipient ${approvalRecipient(approval.arguments)} · ${new Date(approval.created_at).toLocaleString()}`,
      )
      .join('\n')}`,
    keyboard,
  );
}

async function sendSkillsList(bot: BotRow, identity: TelegramIdentity) {
  const token = decryptSecret(bot.token_enc);
  const orgId = identity.orgId;
  if (!orgId) {
    await sendMessage(token, identity.chatId, t(identity.language, 'link.notLinked'));
    return;
  }
  const agentId = await resolveAgentId(bot, identity);
  if (!agentId) {
    await sendMessage(token, identity.chatId, t(identity.language, 'agent.none'));
    return;
  }
  const { skills, categories } = await listTelegramSkills(orgId, bot.id, agentId);
  const visible = skills.filter(
    (skill) =>
      skill.enabled &&
      skill.available &&
      (!skill.roleVisibility.length || (identity.role !== null && skill.roleVisibility.includes(identity.role))),
  );
  if (!visible.length) {
    await sendMessage(token, identity.chatId, 'No skills are enabled for the assigned agent yet.');
    return;
  }
  const grouped = new Map<string, typeof visible>();
  for (const skill of visible) {
    const list = grouped.get(skill.category) ?? [];
    list.push(skill);
    grouped.set(skill.category, list);
  }
  const lines: string[] = [`Skills (${visible.length}):`];
  for (const [category, entries] of grouped) {
    lines.push('', categories[category as keyof typeof categories] ?? category);
    for (const skill of entries) {
      const label = skill.label ?? skill.name;
      const usage = skill.source === 'agent_tool' ? ` · /run ${skill.skillKey} {json}` : '';
      lines.push(`• ${label}${usage}${skill.approvalRequired ? ' · needs approval' : ''}`);
    }
  }
  await sendMessage(token, identity.chatId, lines.join('\n').slice(0, 4000));
}

async function sendAutomations(bot: BotRow, identity: TelegramIdentity) {
  const token = decryptSecret(bot.token_enc);
  const orgId = identity.orgId;
  if (!orgId) return;
  const data = await withTenant({ orgId }, async (q) => {
    const workflows = await q.query<{ name: string; is_enabled: boolean }>(
      'SELECT name, is_enabled FROM workflows WHERE org_id = $1 ORDER BY created_at DESC LIMIT 10',
      [orgId],
    );
    const runs = await q.query<any>(
      `SELECT e.status, e.started_at, w.name FROM workflow_executions e
       JOIN workflows w ON w.id = e.workflow_id
       WHERE e.org_id = $1 ORDER BY e.started_at DESC LIMIT 5`,
      [orgId],
    );
    return { workflows: workflows.rows, runs: runs.rows };
  });
  if (!data.workflows.length) {
    await sendMessage(token, identity.chatId, 'No workflows are configured in this workspace yet.');
    return;
  }
  const lines = [
    `Automations (${data.workflows.length}):`,
    ...data.workflows.map((workflow: any) => `• ${workflow.name} ${workflow.is_enabled ? '· enabled' : '· disabled'}`),
  ];
  if (data.runs.length) {
    lines.push('', 'Recent runs:');
    for (const run of data.runs) lines.push(`• ${run.name} · ${run.status} · ${new Date(run.started_at).toLocaleString()}`);
  }
  await sendMessage(token, identity.chatId, lines.join('\n').slice(0, 4000));
}

async function sendIntegrations(bot: BotRow, identity: TelegramIdentity) {
  const token = decryptSecret(bot.token_enc);
  const orgId = identity.orgId;
  if (!orgId) return;
  const rows = await withTenant({ orgId }, async (q) => {
    const result = await q.query<any>(
      `SELECT i.name, i.category, ic.status AS connection_status
       FROM integrations i
       LEFT JOIN integration_credentials ic ON ic.integration_id = i.id AND ic.org_id = $1
       WHERE i.is_available ORDER BY i.sort_order, i.name LIMIT 25`,
      [orgId],
    );
    return result.rows;
  });
  if (!rows.length) {
    await sendMessage(token, identity.chatId, 'No integration catalogue is available.');
    return;
  }
  const connected = rows.filter((row: any) => row.connection_status === 'connected');
  const notConnected = rows.filter((row: any) => row.connection_status !== 'connected').slice(0, 10);
  const lines = [`Integrations — connected: ${connected.length}`];
  if (connected.length) lines.push('', ...connected.map((row: any) => `• ${row.name}`));
  if (notConnected.length) lines.push('', 'Not connected:', ...notConnected.map((row: any) => `• ${row.name}`));
  await sendMessage(token, identity.chatId, lines.join('\n').slice(0, 4000));
}

async function sendNotificationPreferences(bot: BotRow, identity: TelegramIdentity) {
  const token = decryptSecret(bot.token_enc);
  const orgId = identity.orgId;
  if (!orgId) {
    await sendMessage(token, identity.chatId, t(identity.language, 'link.notLinked'));
    return;
  }
  await dbQuery(
    `INSERT INTO telegram_notification_preferences (org_id, bot_id, telegram_user_id, user_id)
     VALUES ($1,$2,$3,$4) ON CONFLICT (bot_id, telegram_user_id) DO NOTHING`,
    [orgId, bot.id, identity.telegramUserId, identity.userId],
  );
  const prefs = await dbOne<any>(
    'SELECT approvals, workflow_updates, automation_failures, reminders FROM telegram_notification_preferences WHERE bot_id = $1 AND telegram_user_id = $2',
    [bot.id, identity.telegramUserId],
  );
  const fields: { key: string; label: string }[] = [
    { key: 'approvals', label: 'Approval requests' },
    { key: 'workflow_updates', label: 'Workflow updates' },
    { key: 'automation_failures', label: 'Automation failures' },
    { key: 'reminders', label: 'Reminders' },
  ];
  const keyboard = fields.map((field) => [
    {
      text: `${prefs?.[field.key] ? '✅' : '⭕'} ${field.label}`,
      callback_data: `tc:notif_toggle:${field.key}`.slice(0, 64),
    },
  ]);
  await sendMessage(
    token,
    identity.chatId,
    'Telegram notifications for your linked account. Tap a row to turn it on or off.',
    keyboard,
  );
}

async function executeSkillAndReply(bot: BotRow, identity: TelegramIdentity, skillKey: string, args: Record<string, unknown>) {
  const token = decryptSecret(bot.token_enc);
  const orgId = identity.orgId;
  const agentId = await resolveAgentId(bot, identity);
  if (!orgId || !agentId) {
    await sendMessage(token, identity.chatId, agentId ? t(identity.language, 'link.notLinked') : t(identity.language, 'agent.none'));
    return;
  }
  if (!actionAllowed(`skill:${skillKey}`, identity)) {
    await sendMessage(token, identity.chatId, t(identity.language, 'access.denied'));
    await logActivity(orgId, bot.id, {
      telegramUserId: identity.telegramUserId,
      actorUserId: identity.userId,
      action: `skill.${skillKey}`,
      status: 'denied',
    });
    return;
  }
  const { skills } = await listTelegramSkills(orgId, bot.id, agentId);
  const skill = skills.find((entry) => entry.skillKey === skillKey && entry.source === 'agent_tool');
  if (!skill || !skill.enabled) {
    await sendMessage(token, identity.chatId, 'This skill is not enabled for the assigned agent.');
    return;
  }
  if (skill.roleVisibility.length && (!identity.role || !skill.roleVisibility.includes(identity.role))) {
    await sendMessage(token, identity.chatId, t(identity.language, 'access.denied'));
    return;
  }
  if (!skill.available) {
    await sendMessage(token, identity.chatId, `${skill.name} is not available: ${skill.availabilityNote ?? 'requirements are missing.'}`);
    return;
  }
  if (!identity.linked) {
    await sendMessage(token, identity.chatId, t(identity.language, 'link.notLinked'));
    return;
  }
  const outcome = await executeTelegramSkill(orgId, agentId, identity.userId, null, skillKey, args);
  if (outcome.status === 'pending_approval' && outcome.executionId) {
    await sendApprovalRequest(bot, identity, {
      executionId: outcome.executionId,
      toolKey: skillKey,
      args,
      reason: `Run the ${skill.name} skill from Telegram.`,
    });
  } else if (outcome.status === 'success') {
    await sendMessage(token, identity.chatId, `${skill.name}:\n${outcome.message}`.slice(0, 4000));
  } else {
    await sendMessage(token, identity.chatId, `${skill.name} failed: ${outcome.message}`.slice(0, 4000));
  }
  await logActivity(orgId, bot.id, {
    telegramUserId: identity.telegramUserId,
    actorUserId: identity.userId,
    action: `skill.${skillKey}`,
    status: outcome.status === 'error' ? 'error' : 'ok',
    detail: outcome.status,
    metadata: { executionId: outcome.executionId },
  });
}

async function handleSkillSelected(bot: BotRow, identity: TelegramIdentity, skillKey: string) {
  const token = decryptSecret(bot.token_enc);
  const orgId = identity.orgId;
  const agentId = await resolveAgentId(bot, identity);
  if (!identity.linked || !actionAllowed(`skill:${skillKey}`, identity)) {
    await sendMessage(token, identity.chatId, t(identity.language, 'access.denied'));
    return;
  }
  if (!orgId || !agentId) {
    await sendMessage(token, identity.chatId, agentId ? t(identity.language, 'link.notLinked') : t(identity.language, 'agent.none'));
    return;
  }
  const { skills } = await listTelegramSkills(orgId, bot.id, agentId);
  const skill = skills.find((entry) => entry.skillKey === skillKey && entry.source === 'agent_tool');
  if (!skill || !skill.enabled) {
    await sendMessage(token, identity.chatId, 'This skill is not enabled for the assigned agent.');
    return;
  }
  if (skill.roleVisibility.length && (!identity.role || !skill.roleVisibility.includes(identity.role))) {
    await sendMessage(token, identity.chatId, t(identity.language, 'access.denied'));
    return;
  }
  if (!skill.available) {
    await sendMessage(token, identity.chatId, `${skill.name} is not available: ${skill.availabilityNote ?? 'requirements are missing.'}`);
    return;
  }
  const schema = skill.inputSchema ?? {};
  const properties = Object.keys(schema.properties ?? {});
  if (!properties.length) {
    await executeSkillAndReply(bot, identity, skillKey, {});
    return;
  }
  const required: string[] = Array.isArray(schema.required) ? schema.required.map(String) : [];
  const lines = [
    `Skill: ${skill.label ?? skill.name}`,
    skill.description,
    '',
    'Inputs:',
    ...properties.slice(0, 12).map((property) => {
      const definition = schema.properties?.[property] ?? {};
      return `• ${property} (${definition.type ?? 'value'})${required.includes(property) ? ' — required' : ''}`;
    }),
    '',
    `Send /run ${skillKey} {json arguments}`,
    `Example: /run ${skillKey} {${properties
      .slice(0, 3)
      .map((property) => `"${property}":"value"`)
      .join(',')}}`,
  ];
  await sendMessage(token, identity.chatId, lines.join('\n').slice(0, 4000));
}

async function handleRunCommand(bot: BotRow, identity: TelegramIdentity, text: string): Promise<void> {
  const token = decryptSecret(bot.token_enc);
  const match = text.trim().match(/^\/run(?:@\w+)?\s+([a-zA-Z0-9_:]+)(?:\s+([\s\S]*))?$/);
  if (!match) {
    await sendMessage(token, identity.chatId, 'Usage: /run <skill_key> {"argument":"value"}');
    return;
  }
  const skillKey = match[1]!.toLowerCase();
  if (!isValidTelegramSkillKey(skillKey)) {
    await sendMessage(token, identity.chatId, 'That is not a valid skill key. Send /skills to see skills.');
    return;
  }
  let args: Record<string, unknown> = {};
  const rawArgs = (match[2] ?? '').trim();
  if (rawArgs) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
      args = parsed as Record<string, unknown>;
    } catch {
      await sendMessage(token, identity.chatId, 'Arguments must be a JSON object. Example: /run current_time {"timezone":"UTC"}');
      return;
    }
  }
  await executeSkillAndReply(bot, identity, skillKey, args);
}

async function handleLinkStart(bot: BotRow, identity: TelegramIdentity, payload: string, from: any) {
  const token = decryptSecret(bot.token_enc);
  try {
    await consumeLinkToken(bot, payload, from);
    // Reload identity from the new link so the menu shows real permissions.
    const refreshed = await resolveIdentity(bot, { id: Number(identity.chatId), type: identity.chatType }, from);
    await sendMessage(token, identity.chatId, 'Your Telegram account is now linked to your Lumo account.');
    const menuValue = await publishedMenu(bot, refreshed.agentId);
    await sendMenu(bot, refreshed, menuValue);
    await dbQuery('UPDATE telegram_bots SET last_activity_at = now() WHERE id = $1', [bot.id]);
    await logActivity(refreshed.orgId ?? bot.org_id, bot.id, {
      telegramUserId: identity.telegramUserId,
      actorUserId: refreshed.userId,
      action: 'link.consumed',
    });
  } catch (error) {
    await sendMessage(token, identity.chatId, (error as Error).message);
    await logActivity(identity.orgId ?? bot.org_id, bot.id, {
      telegramUserId: identity.telegramUserId,
      action: 'link.denied',
      status: 'denied',
      detail: (error as Error).message,
    });
  }
}

async function handleCommand(bot: BotRow, identity: TelegramIdentity, text: string, from: any): Promise<boolean> {
  const command = (text.split(/\s+/)[0]?.toLowerCase() ?? '').split('@')[0] ?? '';
  const token = decryptSecret(bot.token_enc);
  const menuValue = await publishedMenu(bot, identity.agentId);
  const localized = localizeMenuConfig(menuValue, identity.language);

  const runBuiltinCommand = async (action: string): Promise<void> => {
    if (action === 'start' || action === 'menu') {
      if (!identity.linked && !identity.publicMode) {
        await notifyUnlinked(bot, identity.chatId, identity.language);
        return;
      }
      await sendMenu(bot, identity, menuValue);
      return;
    }
    if (action === 'help') {
      await sendMessage(token, identity.chatId, localized.helpMessage || 'Use /start to see the menu.');
      return;
    }
    if (action === 'stop') {
      await sendMessage(token, identity.chatId, t(identity.language, 'stop.nothing'));
      return;
    }
    if (action === 'status') {
      const state = identity.linked
        ? `Linked to your Lumo account · role: ${(identity.role ?? 'unknown').replace('_', ' ')}\nWorkspace bot: @${bot.username}`
        : identity.publicMode
          ? 'Public access. No Lumo account is linked, and internal tools are not available.'
          : 'Not linked. Create a one-time link in Integrations → Telegram.';
      await sendMessage(token, identity.chatId, state);
      return;
    }
    if (action === 'unlink') {
      if (!identity.linked || !identity.userId) {
        await sendMessage(token, identity.chatId, 'This Telegram account is not linked.');
        return;
      }
      const orgId = identity.orgId ?? bot.org_id;
      if (orgId) await unlinkSelf(orgId, identity.userId, bot.id);
      await sendMessage(token, identity.chatId, 'Your Telegram account is unlinked. Send /start with a new link to reconnect.');
      return;
    }
    if (ACTION_BY_ID[action as TelegramActionId]) {
      await runAction(bot, identity, action, menuValue);
    }
  };

  if (command === '/start') {
    const payload = text.split(/\s+/)[1];
    if (payload) {
      await handleLinkStart(bot, identity, payload, from);
      return true;
    }
    await runBuiltinCommand('start');
    return true;
  }
  if (command === '/menu') {
    await runBuiltinCommand('menu');
    return true;
  }
  if (command === '/help') {
    await runBuiltinCommand('help');
    return true;
  }
  if (command === '/status') {
    await runBuiltinCommand('status');
    return true;
  }
  if (command === '/unlink') {
    await runBuiltinCommand('unlink');
    return true;
  }
  if (command === '/stop') {
    await runBuiltinCommand('stop');
    return true;
  }
  if (command.startsWith('/')) {
    const name = command.slice(1);
    const configured = (localized.commands ?? defaultCommands(localized.template)).find(
      (entry) => entry.enabled && entry.command === name,
    );
    if (!configured) return false;
    const builtinAction = (TELEGRAM_BUILTIN_COMMAND_ACTIONS as readonly string[]).includes(configured.action);
    if (builtinAction) await runBuiltinCommand(configured.action);
    else await runAction(bot, identity, configured.action, menuValue);
    return true;
  }
  return false;
}

async function runAction(bot: BotRow, identity: TelegramIdentity, action: string, menuOverride?: TelegramMenuConfig): Promise<void> {
  const token = decryptSecret(bot.token_enc);
  const configValue = menuOverride ?? (await publishedMenu(bot, identity.agentId));
  const localized = localizeMenuConfig(configValue, identity.language);
  const item = configValue.items.find((entry) => entry.action === action);
  const orgId = identity.orgId ?? bot.org_id;

  if (isSkillAction(action)) {
    const key = skillKeyFromAction(action);
    if (!key) {
      await sendMessage(token, identity.chatId, 'Unknown menu action. Send /start to refresh the menu.');
      return;
    }
    if (item?.roles?.length && (!identity.role || !item.roles.includes(identity.role))) {
      await sendMessage(token, identity.chatId, t(identity.language, 'access.denied'));
      await logActivity(orgId, bot.id, {
        telegramUserId: identity.telegramUserId,
        actorUserId: identity.userId,
        action: `action.skill:${key}`,
        status: 'denied',
      });
      return;
    }
    if (!actionAllowed(action, identity)) {
      await sendMessage(token, identity.chatId, t(identity.language, 'access.denied'));
      await logActivity(orgId, bot.id, {
        telegramUserId: identity.telegramUserId,
        actorUserId: identity.userId,
        action: `action.skill:${key}`,
        status: 'denied',
      });
      return;
    }
    await handleSkillSelected(bot, identity, key);
    return;
  }

  const actionId = action as TelegramActionId;
  if (!ACTION_BY_ID[actionId]) {
    await sendMessage(token, identity.chatId, 'Unknown menu action. Send /start to refresh the menu.');
    return;
  }
  if (item?.roles?.length && (!identity.role || !item.roles.includes(identity.role))) {
    await sendMessage(token, identity.chatId, t(identity.language, 'access.denied'));
    await logActivity(orgId, bot.id, {
      telegramUserId: identity.telegramUserId,
      actorUserId: identity.userId,
      action: `action.${actionId}`,
      status: 'denied',
    });
    return;
  }
  if (!actionAllowed(actionId, identity)) {
    await sendMessage(token, identity.chatId, t(identity.language, 'access.denied'));
    await logActivity(orgId, bot.id, {
      telegramUserId: identity.telegramUserId,
      actorUserId: identity.userId,
      action: `action.${actionId}`,
      status: 'denied',
    });
    return;
  }
  await logActivity(orgId, bot.id, {
    telegramUserId: identity.telegramUserId,
    actorUserId: identity.userId,
    action: `action.${actionId}`,
  });

  switch (actionId) {
    case 'help':
      await sendMessage(token, identity.chatId, localized.helpMessage || 'Use /start to see the menu.');
      return;
    case 'settings':
      await sendMessage(
        token,
        identity.chatId,
        identity.linked
          ? `Linked to your Lumo account.\nRole: ${(identity.role ?? 'unknown').replace('_', ' ')}\nWorkspace bot: @${bot.username}\nLanguage: ${identity.language}`
          : 'Public access. No Lumo account is linked.',
      );
      return;
    case 'documents':
      await sendDocumentList(bot, identity);
      return;
    case 'history':
      await sendHistory(bot, identity);
      return;
    case 'approvals':
      await sendApprovals(bot, identity);
      return;
    case 'skills':
      await sendSkillsList(bot, identity);
      return;
    case 'automations':
      await sendAutomations(bot, identity);
      return;
    case 'integrations':
      await sendIntegrations(bot, identity);
      return;
    case 'notifications':
      await sendNotificationPreferences(bot, identity);
      return;
    default:
      await sendMessage(token, identity.chatId, ACTION_BY_ID[actionId].prompt || localized.defaultResponse);
  }
}

async function downloadTelegramFile(bot: BotRow, fileId: string): Promise<{ buffer: Buffer; mimeType: string; filename: string }> {
  const token = decryptSecret(bot.token_enc);
  const info = await telegramCall('getFile', token, { file_id: fileId });
  if (!info.data?.ok || !info.data?.result?.file_path) {
    throw ApiError.upstream(`Telegram could not return the file: ${telegramError(info.data, info.status)}`);
  }
  const path = String(info.data.result.file_path);
  const response = await fetch(`${apiBase()}/file/bot${token}/${path}`);
  if (!response.ok) throw ApiError.upstream(`File download failed with HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > config.maxUploadBytes) throw ApiError.badRequest('The file is larger than the workspace upload limit.');
  return {
    buffer,
    mimeType: response.headers.get('content-type') ?? 'application/octet-stream',
    filename: path.split('/').pop() ?? 'telegram-file',
  };
}

async function scanAttachment(bot: BotRow, identity: TelegramIdentity, message: any): Promise<string | null> {
  const token = decryptSecret(bot.token_enc);
  const orgId = identity.orgId;
  if (!orgId) {
    await sendMessage(token, identity.chatId, t(identity.language, 'link.notLinked'));
    return null;
  }
  const media = message?.document ?? (message?.photos ? message.photos[message.photos.length - 1] : null);
  if (!media?.file_id) return '';
  const filename = String(message?.document?.file_name ?? 'telegram-photo.jpg');
  const extension = (filename.split('.').pop() ?? '').toLowerCase();
  const mimeType = String(message?.document?.mime_type ?? (message?.photos ? 'image/jpeg' : ''));
  const allowed = (mimeType && ALLOWED_MEDIA_MIME.test(mimeType)) || ALLOWED_MEDIA_EXTENSIONS.has(extension);
  if (!allowed) {
    await sendMessage(token, identity.chatId, t(identity.language, 'media.unsupported'));
    await logActivity(orgId, bot.id, {
      telegramUserId: identity.telegramUserId,
      action: 'media.rejected',
      status: 'denied',
      detail: `${mimeType || 'unknown'} ${extension || ''}`.trim().slice(0, 120),
    });
    return null;
  }
  const size = Number(message?.document?.file_size ?? media.file_size ?? 0);
  if (size && size > config.maxUploadBytes) {
    await sendMessage(
      token,
      identity.chatId,
      `The file is larger than the workspace upload limit (${Math.round(config.maxUploadBytes / 1024 / 1024)} MB).`,
    );
    return null;
  }
  await sendMessage(token, identity.chatId, 'File received. Extracting its real contents…');
  try {
    const downloaded = await downloadTelegramFile(bot, media.file_id);
    const ocr = await import('./ocr/index.js');
    const document = await ocr.createDocument(orgId, identity.userId, {
      name: filename,
      mimeType: mimeType || downloaded.mimeType,
      buffer: downloaded.buffer,
      source: 'telegram',
    });
    await ocr.processDocumentJob(orgId, document.id);
    const detail = await ocr.getDocument(orgId, document.id);
    const text = detail.pages.map((page: any) => page.text).filter(Boolean).join('\n\n').slice(0, 6000);
    const codes = (detail.codes ?? []).map((code: any) => `${code.format}: ${code.text}`).join('\n');
    if (!text && !codes) {
      return `[Document] "${filename}" was received and stored, but no text or code could be extracted. Say this honestly and ask for a clearer file.`;
    }
    return `[Document: ${filename}]\n${text}${codes ? `\n\n[Detected codes]\n${codes}` : ''}`;
  } catch (error) {
    return `[Document] The file was received but could not be processed: ${(error as Error).message}. Tell the user this plainly.`;
  }
}

async function handleCallback(bot: BotRow, update: any) {
  const cq = update.callback_query;
  const token = decryptSecret(bot.token_enc);
  const message = cq?.message;
  const chat = message?.chat ?? cq?.from;
  const from = cq?.from;
  const identity = await resolveIdentity(bot, chat, from);
  await answerCallback(token, String(cq?.id ?? ''));
  if (identity.linkStatus === 'suspended') {
    await sendMessage(token, identity.chatId, t(identity.language, 'access.suspended'));
    return;
  }
  if (identity.linked && identity.orgId) {
    const availability = await getOrgAvailability(identity.orgId);
    if (!availability.active) {
      await sendMessage(token, identity.chatId, t(identity.language, 'access.workspaceUnavailable'));
      return;
    }
  }
  const data = String(cq?.data ?? '');
  const parts = data.split(':');
  if (parts[0] !== 'tc') {
    await sendMessage(token, identity.chatId, 'This button belongs to an older menu. Send /start to refresh.');
    return;
  }
  const action = parts[1] ?? '';
  const orgId = identity.orgId ?? bot.org_id;

  if (action === 'approve' || action === 'reject') {
    if (!identity.linked || !identity.orgId || !actionAllowed('approvals', identity)) {
      await sendMessage(token, identity.chatId, t(identity.language, 'approval.denied'));
      await logActivity(orgId, bot.id, {
        telegramUserId: identity.telegramUserId,
        action: `approval.${action}`,
        status: 'denied',
      });
      return;
    }
    const executionId = parts[2] ?? '';
    if (!/^[0-9a-f-]{36}$/i.test(executionId)) {
      await sendMessage(token, identity.chatId, 'That approval reference is not valid.');
      return;
    }
    // One decision per execution, enforced by a unique index. A double tap or
    // a duplicated callback can never run the action twice.
    const claimed = await dbQuery<{ id: string }>(
      `INSERT INTO telegram_approval_decisions (org_id, bot_id, execution_id, telegram_user_id, actor_user_id, decision)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (execution_id) DO NOTHING RETURNING id`,
      [identity.orgId, bot.id, executionId, identity.telegramUserId, identity.userId, action === 'approve' ? 'approved' : 'rejected'],
    );
    if (!claimed.rows.length) {
      await sendMessage(token, identity.chatId, t(identity.language, 'approval.alreadyHandled'));
      await logActivity(identity.orgId, bot.id, {
        telegramUserId: identity.telegramUserId,
        actorUserId: identity.userId,
        action: `approval.${action}.duplicate`,
        status: 'denied',
        detail: executionId,
      });
      return;
    }
    try {
      const result = await resumeAfterApproval(identity.orgId, executionId, action === 'approve', identity.userId);
      await sendMessage(token, identity.chatId, result.message);
      await logActivity(identity.orgId, bot.id, {
        telegramUserId: identity.telegramUserId,
        actorUserId: identity.userId,
        action: `approval.${action}`,
        detail: executionId,
      });
    } catch (error) {
      const errorMessage = (error as Error).message;
      await sendMessage(
        token,
        identity.chatId,
        /expired/i.test(errorMessage) ? t(identity.language, 'approval.expired') : `Approval failed: ${errorMessage}`,
      );
      await logActivity(identity.orgId, bot.id, {
        telegramUserId: identity.telegramUserId,
        actorUserId: identity.userId,
        action: `approval.${action}`,
        status: 'error',
        detail: `${executionId}: ${errorMessage}`.slice(0, 400),
      });
    }
    return;
  }

  if (action === 'approval_view') {
    if (!identity.linked || !identity.orgId || !actionAllowed('approvals', identity)) {
      await sendMessage(token, identity.chatId, t(identity.language, 'approval.denied'));
      return;
    }
    const executionId = parts[2] ?? '';
    if (!/^[0-9a-f-]{36}$/i.test(executionId)) {
      await sendMessage(token, identity.chatId, 'That approval reference is not valid.');
      return;
    }
    const execution = await dbOne<any>(
      'SELECT tool_key, arguments, status, created_at, approval_expires_at FROM tool_executions WHERE id = $1 AND org_id = $2',
      [executionId, identity.orgId],
    );
    if (!execution) {
      await sendMessage(token, identity.chatId, 'Approval not found in this workspace.');
      return;
    }
    const lines = [
      `Approval details (${executionId})`,
      '',
      `Action: ${execution.tool_key}`,
      `Status: ${execution.status}`,
      `Requested: ${new Date(execution.created_at).toLocaleString()}`,
      ...(execution.approval_expires_at ? [`Expires: ${new Date(execution.approval_expires_at).toLocaleString()}`] : []),
      '',
      'Arguments:',
      JSON.stringify(execution.arguments ?? {}, null, 2).slice(0, 1800),
    ];
    await sendMessage(token, identity.chatId, lines.join('\n').slice(0, 4000));
    return;
  }

  if (action === 'notif_toggle') {
    const field = parts[2] ?? '';
    const fields = ['approvals', 'workflow_updates', 'automation_failures', 'reminders'];
    if (!identity.linked || !identity.orgId || !fields.includes(field)) {
      await sendMessage(token, identity.chatId, t(identity.language, 'access.denied'));
      return;
    }
    await dbQuery(
      `INSERT INTO telegram_notification_preferences (org_id, bot_id, telegram_user_id, user_id)
       VALUES ($1,$2,$3,$4) ON CONFLICT (bot_id, telegram_user_id) DO NOTHING`,
      [identity.orgId, bot.id, identity.telegramUserId, identity.userId],
    );
    await dbQuery(
      `UPDATE telegram_notification_preferences SET ${field} = NOT ${field}, updated_at = now()
       WHERE bot_id = $1 AND telegram_user_id = $2`,
      [bot.id, identity.telegramUserId],
    );
    await sendNotificationPreferences(bot, identity);
    return;
  }

  if (action === 'skill') {
    const skillKey = parts[2] ?? '';
    if (!isValidTelegramSkillKey(skillKey)) {
      await sendMessage(token, identity.chatId, 'Unknown menu action. Send /start to refresh the menu.');
      return;
    }
    await runAction(bot, identity, `skill:${skillKey}`, await publishedMenu(bot, identity.agentId));
    return;
  }

  if (!ACTION_BY_ID[action as TelegramActionId]) {
    await sendMessage(token, identity.chatId, 'Unknown menu action. Send /start to refresh the menu.');
    return;
  }
  await runAction(bot, identity, action, await publishedMenu(bot, identity.agentId));
}

async function handleMessage(bot: BotRow, update: any) {
  // Edited messages are never executed again. A Telegram edit is a new update
  // id for the same message, and re-running it would duplicate actions.
  const message = update?.message;
  if (!message) return;
  const chat = message.chat;
  const from = message.from;
  const identity = await resolveIdentity(bot, chat, from);
  const token = decryptSecret(bot.token_enc);
  const orgId = identity.orgId ?? bot.org_id;

  if (identity.linkStatus === 'suspended') {
    await sendMessage(token, identity.chatId, t(identity.language, 'access.suspended'));
    return;
  }
  if (identity.linked && identity.orgId) {
    const availability = await getOrgAvailability(identity.orgId);
    if (!availability.active) {
      await sendMessage(token, identity.chatId, t(identity.language, 'access.workspaceUnavailable'));
      return;
    }
  }
  if (!identity.linked && !identity.publicMode) {
    if (typeof message.text === 'string' && message.text.startsWith('/start')) {
      await handleCommand(bot, identity, message.text, from);
      return;
    }
    await notifyUnlinked(bot, identity.chatId, identity.language);
    return;
  }

  if (identity.chatType !== 'private') {
    const group = await dbOne<any>('SELECT status FROM telegram_groups WHERE bot_id = $1 AND chat_id = $2', [
      bot.id,
      identity.chatId,
    ]);
    const policy = await dbOne<any>('SELECT allow_groups FROM telegram_access_policies WHERE bot_id = $1', [bot.id]);
    if (!policy?.allow_groups || group?.status !== 'allowed') {
      await sendMessage(token, identity.chatId, t(identity.language, 'group.notEnabled'));
      return;
    }
    if (!identity.linked) {
      await sendMessage(token, identity.chatId, t(identity.language, 'group.linkFirst'));
      return;
    }
  }

  if (identity.publicMode) {
    const policy = await dbOne<any>('SELECT public_rate_limit FROM telegram_access_policies WHERE bot_id = $1', [bot.id]);
    if (!allowPublicRate(bot.id, identity.telegramUserId, Number(policy?.public_rate_limit ?? 20))) {
      await sendMessage(token, identity.chatId, 'Public access rate limit reached. Try again in a minute.');
      return;
    }
  } else if (identity.linked) {
    if (!allowPublicRate(bot.id, identity.telegramUserId, config.telegram.userRateLimit)) {
      await sendMessage(token, identity.chatId, t(identity.language, 'access.rateLimited'));
      return;
    }
  }

  const text = typeof message.text === 'string' ? message.text : typeof message.caption === 'string' ? message.caption : '';
  if (text && (await handleCommand(bot, identity, text, from))) {
    await logActivity(orgId, bot.id, { telegramUserId: identity.telegramUserId, action: 'command', detail: text.slice(0, 40) });
    return;
  }

  if (text && /^\/run(?:@\w+)?(\s|$)/i.test(text.trim())) {
    await handleRunCommand(bot, identity, text);
    await logActivity(orgId, bot.id, { telegramUserId: identity.telegramUserId, actorUserId: identity.userId, action: 'skill.run', detail: text.slice(0, 80) });
    return;
  }

  if (text) {
    const menuValue = await publishedMenu(bot, identity.agentId);
    const localized = localizeMenuConfig(menuValue, identity.language);
    const replyItems = allowedMenuItems(localized, identity).filter((item) =>
      (localized.replyKeyboard?.itemIds ?? []).includes(item.id),
    );
    const matched = replyItems.find((item) => item.label.trim().toLowerCase() === text.trim().toLowerCase());
    if (matched) {
      await runAction(bot, identity, matched.action, menuValue);
      await logActivity(orgId, bot.id, {
        telegramUserId: identity.telegramUserId,
        actorUserId: identity.userId,
        action: 'reply_button',
        detail: matched.action,
      });
      return;
    }
  }

  if (message.voice || message.audio) {
    if (!actionAllowed('voice', identity)) {
      await sendMessage(token, identity.chatId, t(identity.language, 'access.denied'));
      return;
    }
    const agentId = await resolveAgentId(bot, identity);
    if (!orgId || !agentId) {
      await sendMessage(token, identity.chatId, agentId ? t(identity.language, 'link.notLinked') : t(identity.language, 'agent.none'));
      return;
    }
    const fileId = message.voice?.file_id ?? message.audio?.file_id;
    if (!fileId) return;
    const { processVoiceMessage } = await import('./telegram-menu.js');
    await processVoiceMessage(
      {
        deploymentId: bot.id,
        orgId,
        agentId,
        botToken: token,
        chatId: identity.chatId,
        userId: identity.userId,
      },
      fileId,
      message.voice?.duration ?? message.audio?.duration,
    );
    await logActivity(orgId, bot.id, { telegramUserId: identity.telegramUserId, action: 'voice' });
    return;
  }

  if (message.video || message.video_note) {
    await sendMessage(token, identity.chatId, t(identity.language, 'media.unsupported'));
    await logActivity(orgId, bot.id, { telegramUserId: identity.telegramUserId, action: 'media.rejected', status: 'denied', detail: 'video' });
    return;
  }

  if (message.document || message.photos) {
    if (!actionAllowed('scan_document', identity)) {
      await sendMessage(token, identity.chatId, t(identity.language, 'access.denied'));
      return;
    }
    const context = await scanAttachment(bot, identity, message);
    if (context === null) return;
    await executeAgent(bot, identity, [text, context].filter(Boolean).join('\n\n'));
    await logActivity(orgId, bot.id, { telegramUserId: identity.telegramUserId, action: 'scan' });
    return;
  }

  if (text) {
    await executeAgent(bot, identity, text);
    await logActivity(orgId, bot.id, { telegramUserId: identity.telegramUserId, action: 'message' });
    return;
  }

  await sendMessage(token, identity.chatId, t(identity.language, 'replyFallback'));
}

export interface WebhookReceipt {
  ok: true;
  duplicate?: boolean;
  ignored?: boolean;
  accepted?: boolean;
}

/** Verifies the webhook, claims the update id, and returns quickly. */
export async function receiveWebhook(botId: string, secret: string, update: any): Promise<WebhookReceipt> {
  const bot = await dbOne<BotRow>('SELECT * FROM telegram_bots WHERE id = $1', [botId]);
  if (!bot) throw ApiError.notFound('Unknown Telegram webhook');
  const expected = bot.webhook_secret_enc ? decryptSecret(bot.webhook_secret_enc) : '';
  if (!expected || !secret || !timingSafeEqualString(secret, expected)) {
    throw ApiError.forbidden('Invalid Telegram webhook secret.', 'webhook_secret_invalid');
  }
  if (
    !update ||
    typeof update !== 'object' ||
    Array.isArray(update) ||
    !Number.isInteger(Number(update.update_id)) ||
    Number(update.update_id) < 0
  ) {
    throw ApiError.badRequest('Malformed Telegram update.');
  }
  if (bot.status !== 'active') return { ok: true, ignored: true };
  if (bot.org_id) {
    const availability = await getOrgAvailability(bot.org_id);
    if (!availability.active) return { ok: true, ignored: true };
  }

  const updateId = Number(update?.update_id);
  const kind = update?.callback_query
    ? 'callback_query'
    : update?.message?.voice || update?.message?.audio
      ? 'voice'
      : update?.message?.document || update?.message?.photo
        ? 'file'
        : update?.message?.text
          ? 'message'
          : 'other';
  // The payload is stored only while an event is unprocessed so a failed
  // delivery can be retried. It is cleared as soon as the event succeeds.
  const payload = update && typeof update === 'object' ? JSON.stringify(update) : null;

  let eventId: string | null = null;
  if (Number.isFinite(updateId)) {
    const claimed = await dbQuery<{ id: string }>(
      `INSERT INTO telegram_webhook_events (org_id, bot_id, update_id, kind, status, payload)
       VALUES ($1,$2,$3,$4,'pending',$5)
       ON CONFLICT (bot_id, update_id) DO NOTHING
       RETURNING id`,
      [bot.org_id, bot.id, updateId, kind, payload],
    );
    if (!claimed.rows.length) return { ok: true, duplicate: true };
    eventId = claimed.rows[0]!.id;
  } else {
    const created = await dbQuery<{ id: string }>(
      `INSERT INTO telegram_webhook_events (org_id, bot_id, update_id, kind, status, payload)
       VALUES ($1,$2,NULL,$3,'pending',$4) RETURNING id`,
      [bot.org_id, bot.id, kind, payload],
    );
    eventId = created.rows[0]!.id;
  }

  const jobsEnabled = process.env.TELEGRAM_WEBHOOK_SYNC !== '1';
  if (jobsEnabled) {
    setImmediate(() => {
      void processEvent(bot.id, eventId!, update).catch((error) =>
        logger.warn('telegram webhook background processing failed', { error: (error as Error).message }),
      );
    });
    return { ok: true, accepted: true };
  }
  await processEvent(bot.id, eventId, update);
  return { ok: true, accepted: true };
}

/** Processes one claimed webhook event. Exported so tests can await it. */
export async function processEvent(botId: string, eventId: string, update: any): Promise<void> {
  const bot = await dbOne<BotRow>('SELECT * FROM telegram_bots WHERE id = $1', [botId]);
  if (!bot) return;
  try {
    await dbQuery('UPDATE telegram_webhook_events SET attempts = attempts + 1 WHERE id = $1', [eventId]);
    if (update?.callback_query) await handleCallback(bot, update);
    else await handleMessage(bot, update);
    await dbQuery(
      `UPDATE telegram_webhook_events
       SET status = 'processed', processed_at = now(), error = NULL, payload = NULL, next_attempt_at = NULL
       WHERE id = $1`,
      [eventId],
    );
    await dbQuery('UPDATE telegram_bots SET last_activity_at = now(), last_success_at = now() WHERE id = $1', [bot.id]);
  } catch (error) {
    const message = (error as Error).message.slice(0, 800);
    const row = await dbOne<{ attempts: number }>('SELECT attempts FROM telegram_webhook_events WHERE id = $1', [eventId]);
    const attempts = Number(row?.attempts ?? 1);
    const maxAttempts = config.telegram.retryMaxAttempts;
    const willRetry = attempts < maxAttempts;
    const delaySeconds = Math.min(30 * Math.max(attempts, 1), 900);
    await dbQuery(
      `UPDATE telegram_webhook_events
       SET status = $2, error = $3, processed_at = now(),
           next_attempt_at = CASE WHEN $4 THEN now() + ($5 || ' seconds')::interval ELSE NULL END
       WHERE id = $1`,
      [eventId, willRetry ? 'failed' : 'dead', message, willRetry, String(delaySeconds)],
    );
    await dbQuery('UPDATE telegram_bots SET last_error = $2 WHERE id = $1', [bot.id, message]).catch(() => {});
    await logActivity(bot.org_id, bot.id, {
      action: 'webhook.processing_error',
      status: 'error',
      detail: message,
    });
    logger.warn('telegram event failed', { botId, eventId, error: message });
    throw error;
  }
}

/** Retries failed webhook events whose backoff has elapsed. */
export async function retryFailedTelegramEvents(limit = 20): Promise<{ retried: number; processed: number }> {
  const maxAttempts = config.telegram.retryMaxAttempts;
  const { rows } = await dbQuery<any>(
    `SELECT e.id, e.bot_id, e.payload
     FROM telegram_webhook_events e
     JOIN telegram_bots b ON b.id = e.bot_id
     WHERE e.status = 'failed' AND e.attempts < $1 AND e.payload IS NOT NULL
       AND (e.next_attempt_at IS NULL OR e.next_attempt_at <= now())
       AND b.status = 'active'
     ORDER BY e.next_attempt_at ASC NULLS FIRST, e.received_at ASC
     LIMIT $2`,
    [maxAttempts, limit],
  );
  let processed = 0;
  for (const row of rows) {
    const claimed = await dbQuery<{ id: string }>(
      `UPDATE telegram_webhook_events SET status = 'pending' WHERE id = $1 AND status = 'failed' RETURNING id`,
      [row.id],
    );
    if (!claimed.rows.length) continue;
    try {
      await processEvent(row.bot_id, row.id, row.payload);
      processed += 1;
    } catch {
      // processEvent has already marked the row as failed or dead.
    }
  }
  return { retried: rows.length, processed };
}

/* ---------------------------- platform owner ----------------------------- */

export async function platformBots(search?: string) {
  return withPlatform(async (q) => {
    const params: unknown[] = [];
    let where = 'b.status <> \'disconnected\'';
    if (search) {
      params.push(`%${search}%`);
      where += ` AND (b.username ILIKE $1 OR o.name ILIKE $1 OR b.display_name ILIKE $1)`;
    }
    const { rows } = await q.query(
      `SELECT b.id, b.org_id, b.username, b.display_name, b.status, b.webhook_status, b.webhook_url,
              b.last_error, b.last_activity_at, b.created_at, b.mode, o.name AS org_name,
              (SELECT COUNT(*)::int FROM telegram_user_links l WHERE l.bot_id = b.id AND l.status = 'active') AS linked_users,
              (SELECT COUNT(*)::int FROM telegram_webhook_events e WHERE e.bot_id = b.id AND e.status IN ('failed','dead')) AS failed_events
       FROM telegram_bots b
       LEFT JOIN organizations o ON o.id = b.org_id
       WHERE ${where}
       ORDER BY b.created_at DESC LIMIT 200`,
      params,
    );
    return rows.map((row: any) => ({
      id: row.id,
      orgId: row.org_id,
      orgName: row.org_name ?? 'Platform',
      mode: row.mode ?? 'organization',
      username: row.username,
      displayName: row.display_name,
      status: row.status,
      webhookStatus: row.webhook_status,
      webhookUrl: row.webhook_url,
      lastError: row.last_error,
      lastActivityAt: row.last_activity_at,
      linkedUsers: Number(row.linked_users ?? 0),
      failedEvents: Number(row.failed_events ?? 0),
      createdAt: row.created_at,
    }));
  });
}

export async function platformSetBotStatus(botId: string, actorUserId: string, status: 'active' | 'paused' | 'disconnected') {
  const bot = await dbOne<BotRow>('SELECT * FROM telegram_bots WHERE id = $1', [botId]);
  if (!bot) throw ApiError.notFound('Telegram bot not found');
  await dbQuery(`UPDATE telegram_bots SET status = $2, updated_at = now() WHERE id = $1`, [botId, status]);
  if (status === 'disconnected') {
    await dbQuery(
      `UPDATE telegram_user_links SET status = 'revoked', revoked_at = now() WHERE bot_id = $1 AND status <> 'revoked'`,
      [botId],
    );
  }
  await dbQuery(
    `INSERT INTO audit_logs (org_id, actor_user_id, action, resource_type, resource_id, metadata)
     VALUES ($1,$2,$3,'telegram_bot',$4,$5)`,
    [bot.org_id, actorUserId, `telegram.platform_${status}`, botId, JSON.stringify({ status })],
  );
  await logActivity(bot.org_id, botId, { actorUserId, action: `platform.${status}` });
  return { ok: true, status };
}

export async function platformEvents(status?: string) {
  return withPlatform(async (q) => {
    const params: unknown[] = [];
    let where = '1 = 1';
    if (status) {
      params.push(status);
      where += ` AND e.status = $1`;
    }
    const { rows } = await q.query(
      `SELECT e.id, e.bot_id, e.update_id, e.kind, e.status, e.attempts, e.error, e.received_at, e.processed_at,
              b.username, o.name AS org_name
       FROM telegram_webhook_events e
       JOIN telegram_bots b ON b.id = e.bot_id
       LEFT JOIN organizations o ON o.id = e.org_id
       WHERE ${where}
       ORDER BY e.received_at DESC LIMIT 200`,
      params,
    );
    return rows;
  });
}
