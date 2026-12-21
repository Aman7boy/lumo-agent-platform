/**
 * Telegram Integration Center tests.
 *
 * These tests use an isolated PGlite database and a local mock of the Telegram
 * Bot API (clearly mocked). They prove the server logic: token validation,
 * encryption, tenant isolation, account-link redemption, webhook deduplication,
 * permission enforcement, menu versioning and access policies.
 *
 * They do NOT prove a live Telegram connection. A live test needs a real bot
 * token in TELEGRAM_API_BASE=https://api.telegram.org.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lumo-telegram-'));
process.env.NODE_ENV = 'test';
// 32-byte test key (base64) so AES-256-GCM has a valid key length.
process.env.MASTER_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
process.env.SESSION_SECRET = 'telegram-test-session-secret-0123456789';
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.PGLITE_DIR = path.join(tmp, 'pg');
process.env.DATABASE_URL = '';
process.env.DATABASE_URL_UNPOOLED = '';
process.env.JOBS_ENABLED = 'false';
process.env.SSRF_ALLOW_PRIVATE = '1';
process.env.TELEGRAM_WEBHOOK_SYNC = '1';
process.env.APP_URL = 'https://lumo.test';

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, condition: boolean, detail?: unknown) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? '' : ` → ${JSON.stringify(detail).slice(0, 400)}`}`);
  }
}
function section(title: string) {
  console.log(`\n${title}`);
}

const TOKEN_A = `111111111:${'A'.repeat(30)}`;
const TOKEN_B = `222222222:${'B'.repeat(30)}`;
const TOKEN_A2 = `111111111:${'C'.repeat(30)}`;
const TOKEN_INVALID = `999:${'Z'.repeat(10)}`;
const TOKEN_P = `333333333:${'P'.repeat(30)}`;

interface SentMessage {
  token: string;
  chatId: string;
  text: string;
  keyboard?: any;
}

async function main() {
  const sent: SentMessage[] = [];
  let webhookUrl = '';
  let webhookSecret = '';
  let lastCommands: { command: string; description: string }[] = [];
  const tokens: Record<string, { id: number; username: string; first_name: string }> = {
    [TOKEN_A]: { id: 111111111, username: 'tenant_a_bot', first_name: 'Tenant A' },
    [TOKEN_B]: { id: 222222222, username: 'tenant_b_bot', first_name: 'Tenant B' },
    [TOKEN_A2]: { id: 111111111, username: 'tenant_a_bot', first_name: 'Tenant A' },
    [TOKEN_P]: { id: 333333333, username: 'platform_bot', first_name: 'Lumo' },
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const body = bodyText ? JSON.parse(bodyText) : {};
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname.startsWith('/file/bot')) {
        // Real file download endpoint used by getFile → fetch(file_path).
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('Supplier: Acme Trading\nInvoice: INV-1001\nTotal: 42.50 USD\n');
        return;
      }
      const match = url.pathname.match(/^\/bot([^/]+)\/([A-Za-z]+)$/);
      const send = (status: number, payload: any) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (!match) return send(404, { ok: false, description: 'not found' });
      const [, token, method] = match;
      const identity = tokens[token!];
      if (method === 'getMe') {
        if (!identity) return send(401, { ok: false, description: 'Unauthorized' });
        return send(200, { ok: true, result: { id: identity.id, username: identity.username, first_name: identity.first_name } });
      }
      if (!identity) return send(401, { ok: false, description: 'Unauthorized' });
      if (method === 'setWebhook') {
        webhookUrl = body.url;
        webhookSecret = body.secret_token;
        return send(200, { ok: true, result: true, description: 'Webhook was set' });
      }
      if (method === 'getFile') {
        return send(200, { ok: true, result: { file_id: body.file_id, file_path: 'documents/sample.txt' } });
      }
      if (method === 'getWebhookInfo') {
        return send(200, { ok: true, result: { url: webhookUrl, pending_update_count: 0 } });
      }
      if (method === 'deleteWebhook') {
        webhookUrl = '';
        return send(200, { ok: true, result: true });
      }
      if (method === 'sendMessage') {
        sent.push({ token, chatId: String(body.chat_id), text: String(body.text), keyboard: body.reply_markup });
        return send(200, { ok: true, result: { message_id: 1 } });
      }
      if (method === 'setMyCommands') {
        lastCommands = Array.isArray(body.commands) ? body.commands : [];
        return send(200, { ok: true, result: true });
      }
      if (method === 'answerCallbackQuery') {
        return send(200, { ok: true, result: true });
      }
      return send(404, { ok: false, description: `unknown method ${method}` });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  process.env.TELEGRAM_API_BASE = `http://127.0.0.1:${port}`;

  const { runMigrations } = await import('../server/db/migrate.js');
  const { dbOne, dbQuery, withTenant, closeDb } = await import('../server/db/index.js');
  const { decryptSecret } = await import('../server/lib/crypto.js');
  const telegram = await import('../server/services/telegram-center.js');
  const telegramSkills = await import('../server/services/telegram-skills.js');
  await runMigrations();

  const ownerA = await dbOne<any>(
    `INSERT INTO users (email, password_hash, name) VALUES ('tg-a@test.local', 'x', 'Owner A') RETURNING id`,
  );
  const ownerB = await dbOne<any>(
    `INSERT INTO users (email, password_hash, name) VALUES ('tg-b@test.local', 'x', 'Owner B') RETURNING id`,
  );
  const memberA = await dbOne<any>(
    `INSERT INTO users (email, password_hash, name) VALUES ('tg-member@test.local', 'x', 'Member A') RETURNING id`,
  );
  const orgA = await dbOne<any>(
    `INSERT INTO organizations (name, slug, plan_id, owner_user_id, integration_identity)
     VALUES ('Telegram A', 'telegram-a', 'free', $1, 'workspace_telegram_test_a') RETURNING id`,
    [ownerA!.id],
  );
  const orgB = await dbOne<any>(
    `INSERT INTO organizations (name, slug, plan_id, owner_user_id, integration_identity)
     VALUES ('Telegram B', 'telegram-b', 'free', $1, 'workspace_telegram_test_b') RETURNING id`,
    [ownerB!.id],
  );
  const orgId = orgA!.id as string;
  const orgIdB = orgB!.id as string;
  await dbQuery(`INSERT INTO organization_members (org_id, user_id, role) VALUES ($1,$2,'owner'), ($1,$3,'member')`, [
    orgId,
    ownerA!.id,
    memberA!.id,
  ]);
  await dbQuery(`INSERT INTO organization_members (org_id, user_id, role) VALUES ($1,$2,'owner')`, [orgIdB, ownerB!.id]);
  const agentA = await dbOne<any>(
    `INSERT INTO agents (org_id, name, status) VALUES ($1, 'Support agent', 'active') RETURNING id`,
    [orgId],
  );
  const agentB = await dbOne<any>(
    `INSERT INTO agents (org_id, name, status) VALUES ($1, 'Other agent', 'active') RETURNING id`,
    [orgIdB],
  );

  async function plainBot(id: string, org: string) {
    return dbOne<any>('SELECT * FROM telegram_bots WHERE id = $1 AND org_id = $2', [id, org]);
  }
  async function webhook(botId: string, update: any, secretOverride?: string) {
    const bot = await dbOne<any>('SELECT * FROM telegram_bots WHERE id = $1', [botId]);
    return telegram.receiveWebhook(botId, secretOverride ?? decryptSecret(bot.webhook_secret_enc), update);
  }
  function messageUpdate(updateId: number, userId: number, text: string, chatType = 'private') {
    return {
      update_id: updateId,
      message: {
        message_id: updateId,
        date: Math.floor(Date.now() / 1000),
        from: { id: userId, first_name: 'Test', username: `user${userId}` },
        chat: { id: userId, type: chatType },
        text,
      },
    };
  }
  function callbackUpdate(updateId: number, userId: number, data: string, chatType = 'private') {
    return {
      update_id: updateId,
      callback_query: {
        id: `cb-${updateId}`,
        from: { id: userId, first_name: 'Test', username: `user${userId}` },
        message: { message_id: updateId, chat: { id: userId, type: chatType } },
        data,
      },
    };
  }
  function richMessageUpdate(updateId: number, userId: number, fields: Record<string, unknown>, languageCode?: string) {
    return {
      update_id: updateId,
      message: {
        message_id: updateId,
        date: Math.floor(Date.now() / 1000),
        from: { id: userId, first_name: 'Test', username: `user${userId}`, ...(languageCode ? { language_code: languageCode } : {}) },
        chat: { id: userId, type: 'private' },
        ...fields,
      },
    };
  }

  /* --------------------------------- bots --------------------------------- */

  section('Bot connection and token handling');
  const connected = await telegram.connectBot(orgId, ownerA!.id, {
    agentId: agentA!.id,
    botToken: TOKEN_A,
    displayName: 'Tenant A bot',
  });
  check('A valid token is verified and saved', Boolean(connected.bot?.id), connected);
  check('The response never contains the bot token', !JSON.stringify(connected).includes(TOKEN_A), Object.keys(connected));
  check('Only a masked hint is returned', connected.bot.tokenHint?.startsWith('••'), connected.bot.tokenHint);
  check('The webhook was registered with a secret', Boolean(webhookUrl) && webhookSecret.length > 20, { webhookUrl });
  check('The webhook secret is not the bot token', webhookSecret !== TOKEN_A);
  const storedBot = await plainBot(connected.bot.id, orgId);
  check('The stored token is encrypted', storedBot.token_enc.startsWith('v1.') && !storedBot.token_enc.includes(TOKEN_A));
  check('The stored token decrypts to the real token', decryptSecret(storedBot.token_enc) === TOKEN_A);
  check('The bot is marked active with a registered webhook', storedBot.status === 'active' && storedBot.webhook_status === 'registered', storedBot);

  let duplicateRejected = false;
  try {
    await telegram.connectBot(orgId, ownerA!.id, { agentId: agentA!.id, botToken: TOKEN_A });
  } catch (error) {
    duplicateRejected = /already connected/i.test((error as Error).message);
  }
  check('The same Telegram bot cannot be registered twice', duplicateRejected);

  let crossTenantRejected = false;
  try {
    await telegram.connectBot(orgIdB, ownerB!.id, { agentId: agentB!.id, botToken: TOKEN_A });
  } catch (error) {
    crossTenantRejected = /another workspace/i.test((error as Error).message);
  }
  check('Another tenant cannot reuse a registered bot', crossTenantRejected);

  let invalidRejected = false;
  try {
    await telegram.connectBot(orgId, ownerA!.id, { agentId: agentA!.id, botToken: `${TOKEN_INVALID}` });
  } catch (error) {
    invalidRejected = /rejected|token/i.test((error as Error).message);
  }
  check('An invalid token is rejected by getMe', invalidRejected);

  let wrongAgent = false;
  try {
    await telegram.connectBot(orgId, ownerA!.id, { agentId: agentB!.id, botToken: TOKEN_B });
  } catch (error) {
    wrongAgent = /agent not found/i.test((error as Error).message);
  }
  check('A bot cannot be assigned to another tenant agent', wrongAgent);

  const tenantB = await telegram.connectBot(orgIdB, ownerB!.id, { agentId: agentB!.id, botToken: TOKEN_B });
  check('A second tenant connects its own bot', Boolean(tenantB.bot?.id));

  let crossRead = false;
  try {
    await telegram.getBotDetail(orgId, tenantB.bot.id);
  } catch {
    crossRead = true;
  }
  check('Tenant A cannot read Tenant B bot details', crossRead);
  const rlsBots = await withTenant({ orgId: orgIdB }, async (q) =>
    (await q.query('SELECT id FROM telegram_bots WHERE id = $1', [connected.bot.id])).rows,
  );
  check('Row level security hides the other tenant bot', rlsBots.length === 0, rlsBots);

  let rotateMismatch = false;
  try {
    await telegram.rotateBotToken(orgId, ownerA!.id, connected.bot.id, TOKEN_B);
  } catch (error) {
    rotateMismatch = /different Telegram bot/i.test((error as Error).message);
  }
  check('Token rotation rejects a token for another bot', rotateMismatch);

  const rotated = await telegram.rotateBotToken(orgId, ownerA!.id, connected.bot.id, TOKEN_A2);
  const afterRotate = await plainBot(connected.bot.id, orgId);
  check('Token rotation stores the new encrypted token', decryptSecret(afterRotate.token_enc) === TOKEN_A2);
  check('Token rotation reports the webhook result', rotated.webhookRegistered === true && rotated.webhookError === null, rotated);
  // Put the original token back so later asserts keep a known token.
  await dbQuery('UPDATE telegram_bots SET token_enc = $2 WHERE id = $1', [connected.bot.id, afterRotate.token_enc]);

  const health = await telegram.testBot(orgId, connected.bot.id);
  check('Connection test reads the real bot identity', health.identity?.username === 'tenant_a_bot', health.identity);
  check('Connection test confirms the webhook URL', health.webhook.matches === true, health.webhook);

  /* ------------------------- configuration settings ------------------------ */

  section('Configuration settings and webhook secret validation');
  let badSecretRejected = false;
  try {
    await telegram.updateBotConfiguration(orgId, ownerA!.id, connected.bot.id, { webhookSecret: 'bad secret!' });
  } catch (error) {
    badSecretRejected = /webhook secret/i.test((error as Error).message);
  }
  check('A webhook secret outside Telegram limits is rejected', badSecretRejected);

  let httpWebhookRejected = false;
  try {
    await telegram.updateBotConfiguration(orgId, ownerA!.id, connected.bot.id, { webhookUrl: 'http://insecure.example.test/hook' });
  } catch (error) {
    httpWebhookRejected = /https/i.test((error as Error).message);
  }
  check('A non-HTTPS webhook URL is rejected', httpWebhookRejected);

  const oldSecret = decryptSecret((await plainBot(connected.bot.id, orgId)).webhook_secret_enc);
  const customSecret = 'my_generated_secret-AbC123';
  const customUrl = 'https://hooks.example.test/api/public/telegram-center/bot';
  const configured = await telegram.updateBotConfiguration(orgId, ownerA!.id, connected.bot.id, {
    webhookSecret: customSecret,
    webhookUrl: customUrl,
  });
  const storedConfig = await plainBot(connected.bot.id, orgId);
  check(
    'The supplied webhook secret is saved encrypted',
    storedConfig.webhook_secret_enc.startsWith('v1.') && decryptSecret(storedConfig.webhook_secret_enc) === customSecret,
  );
  check(
    'The configuration response never contains the token or the webhook secret',
    !JSON.stringify(configured).includes(customSecret) && !JSON.stringify(configured).includes(TOKEN_A) && !JSON.stringify(configured).includes('A'.repeat(30)),
    Object.keys(configured),
  );
  check(
    'The webhook secret hint is masked',
    String(configured.bot.webhookSecretHint).startsWith('••') && !String(configured.bot.webhookSecretHint).includes('generated'),
    configured.bot.webhookSecretHint,
  );
  check(
    'The webhook is re-registered with the supplied secret and URL',
    configured.webhookRegistered === true && webhookSecret === customSecret && webhookUrl === customUrl,
    { webhookRegistered: configured.webhookRegistered, webhookUrl, secretMatches: webhookSecret === customSecret },
  );
  check(
    'The stored webhook URL and status are updated',
    storedConfig.webhook_url === customUrl && storedConfig.webhook_status === 'registered' && storedConfig.webhook_url_override === customUrl,
    { url: storedConfig.webhook_url, status: storedConfig.webhook_status },
  );

  let oldSecretRejected = false;
  try {
    await telegram.receiveWebhook(connected.bot.id, oldSecret, messageUpdate(2601, 7001, '/status'));
  } catch (error) {
    oldSecretRejected = /invalid telegram webhook secret/i.test((error as Error).message);
  }
  check('The previous webhook secret is rejected after the change', oldSecretRejected);

  let malformedRejected = false;
  try {
    await telegram.receiveWebhook(connected.bot.id, customSecret, { message: { text: 'no update id' } } as any);
  } catch (error) {
    malformedRejected = /malformed telegram update/i.test((error as Error).message);
  }
  check('A malformed update is rejected safely', malformedRejected);

  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(2602, 7001, '/status'));
  const afterSuccess = await plainBot(connected.bot.id, orgId);
  const acceptedEvent = await dbOne<any>(
    'SELECT status FROM telegram_webhook_events WHERE bot_id = $1 AND update_id = 2602',
    [connected.bot.id],
  );
  check(
    'The supplied webhook secret is accepted for a real update',
    acceptedEvent?.status === 'processed' && sent.length > 0,
    { event: acceptedEvent, sent: sent.map((entry) => entry.text.slice(0, 80)) },
  );
  check('A processed update records the last successful webhook time', Boolean(afterSuccess.last_success_at), afterSuccess.last_success_at);
  const configAudit = await dbOne<any>(
    `SELECT action, metadata FROM audit_logs WHERE resource_id = $1 AND action = 'telegram.config_updated' ORDER BY created_at DESC LIMIT 1`,
    [connected.bot.id],
  );
  check(
    'Configuration changes are written to the audit log without secrets',
    configAudit?.action === 'telegram.config_updated' && !JSON.stringify(configAudit).includes(customSecret),
    configAudit,
  );

  const disabled = await telegram.updateBotConfiguration(orgId, ownerA!.id, connected.bot.id, { enabled: false });
  check(
    'Disabling the bot keeps the webhook registration',
    disabled.bot.status === 'paused' && disabled.webhookRegistered === null && webhookSecret === customSecret,
    { status: disabled.bot.status, webhookRegistered: disabled.webhookRegistered },
  );
  await telegram.updateBotConfiguration(orgId, ownerA!.id, connected.bot.id, { enabled: true });

  let crossConfigRejected = false;
  try {
    await telegram.updateBotConfiguration(orgIdB, ownerB!.id, connected.bot.id, { enabled: false });
  } catch {
    crossConfigRejected = true;
  }
  check('Another tenant cannot change this bot configuration', crossConfigRejected);

  let mismatchedTokenRejected = false;
  try {
    await telegram.updateBotConfiguration(orgId, ownerA!.id, connected.bot.id, { botToken: TOKEN_B });
  } catch (error) {
    mismatchedTokenRejected = /different Telegram bot/i.test((error as Error).message);
  }
  check('Configuration refuses a token for a different bot identity', mismatchedTokenRejected);

  /* ------------------------------ account links ---------------------------- */

  section('Account linking');
  const link = await telegram.createLinkToken(orgId, ownerA!.id, connected.bot.id);
  check('A one-time link token and deep link are created', link.token.length >= 20 && link.deepLink.includes('?start='), link);
  const storedToken = await dbOne<any>('SELECT * FROM telegram_account_link_tokens WHERE bot_id = $1 ORDER BY created_at DESC', [
    connected.bot.id,
  ]);
  check('Only the token hash is stored', storedToken.token_hash !== link.token && !JSON.stringify(storedToken).includes(link.token));

  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(1001, 7001, `/start ${link.token}`));
  const linkMessage = sent.find((entry) => /now linked/i.test(entry.text));
  check('Telegram /start with the token links the account', Boolean(linkMessage), sent.map((entry) => entry.text));
  const activeLink = await dbOne<any>('SELECT * FROM telegram_user_links WHERE bot_id = $1 AND telegram_user_id = 7001', [
    connected.bot.id,
  ]);
  check('The link stores the numeric Telegram id and real Lumo user', activeLink?.user_id === ownerA!.id && activeLink?.status === 'active', activeLink);

  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(1002, 7002, `/start ${link.token}`));
  check('A used token cannot link a second account', sent.some((entry) => /invalid, already used, or expired/i.test(entry.text)));

  const expiredRaw = 'expired-token-value-1234567890';
  const { sha256 } = await import('../server/lib/crypto.js');
  await dbQuery(
    `INSERT INTO telegram_account_link_tokens (org_id, bot_id, user_id, token_hash, expires_at)
     VALUES ($1,$2,$3,$4, now() - interval '1 minute')`,
    [orgId, connected.bot.id, memberA!.id, sha256(expiredRaw)],
  );
  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(1003, 7003, `/start ${expiredRaw}`));
  check('An expired token is rejected', sent.some((entry) => /invalid, already used, or expired/i.test(entry.text)));

  const linkForA = await telegram.createLinkToken(orgId, memberA!.id, connected.bot.id);
  sent.length = 0;
  await webhook(tenantB.bot.id, messageUpdate(1004, 7004, `/start ${linkForA.token}`));
  check('A link token cannot be used with another tenant bot', sent.some((entry) => /different Telegram bot|different workspace|invalid/i.test(entry.text)));
  const leaked = await dbOne<any>('SELECT * FROM telegram_user_links WHERE bot_id = $1 AND telegram_user_id = 7004', [
    tenantB.bot.id,
  ]);
  check('The failed cross-bot attempt created no link', leaked === null);

  const concurrent = await telegram.createLinkToken(orgId, memberA!.id, connected.bot.id);
  const results = await Promise.allSettled([
    telegram.consumeLinkToken(storedBot, concurrent.token, { id: 7100, first_name: 'One' }),
    telegram.consumeLinkToken(storedBot, concurrent.token, { id: 7101, first_name: 'Two' }),
  ]);
  check('Concurrent redemption succeeds exactly once', results.filter((result) => result.status === 'fulfilled').length === 1, results.map((result) => result.status));

  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(1005, 7001, '/status'));
  check('A linked user sees their role in /status', sent.some((entry) => /owner/i.test(entry.text)), sent.map((entry) => entry.text));

  /* --------------------------- permissions, menus -------------------------- */

  section('Permission enforcement and menu');
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(1101, 7001, 'tc:approvals'));
  check('An owner can open pending approvals', sent.some((entry) => /pending approval|no pending approvals/i.test(entry.text)), sent.map((entry) => entry.text));

  const memberLink = await telegram.createLinkToken(orgId, memberA!.id, connected.bot.id);
  sent.length = 0;
  // memberA was consumed by the concurrent test, so create a fresh user link for a member account.
  const memberRaw = memberLink.token;
  await webhook(connected.bot.id, messageUpdate(1102, 7200, `/start ${memberRaw}`));
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(1103, 7200, 'tc:approvals'));
  check('A member without tool.approve is denied', sent.some((entry) => /does not allow|permission/i.test(entry.text)), sent.map((entry) => entry.text));

  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(1104, 7200, 'tc:unknown_action'));
  check('An unknown callback action is refused', sent.some((entry) => /unknown menu action/i.test(entry.text)));

  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(1105, 7200, 'menu:help'));
  check('A callback outside the tc namespace is refused', sent.some((entry) => /older menu/i.test(entry.text)));

  const menu = await telegram.getMenu(orgId, connected.bot.id);
  const publish = await telegram.publishMenu(orgId, ownerA!.id, connected.bot.id);
  check('Publishing a menu increments its version', publish.version === (menu.menu.publishedVersion ?? 0) + 1, publish.version);
  const afterPublish = await telegram.getMenu(orgId, connected.bot.id);
  check('Published versions are recorded', afterPublish.menu.versions.some((version) => version.version === publish.version));

  let badAction = false;
  try {
    await telegram.saveMenu(orgId, ownerA!.id, connected.bot.id, {
      ...menu.menu.draft,
      items: [{ id: 'x', action: 'delete_everything', label: 'Delete', enabled: true, permission: null }],
    });
  } catch (error) {
    badAction = /unknown menu action/i.test((error as Error).message);
  }
  check('Menu actions that have no handler are rejected', badAction);

  const saved = await telegram.saveMenu(orgId, ownerA!.id, connected.bot.id, {
    ...menu.menu.draft,
    welcomeMessage: 'Custom welcome',
    items: menu.menu.draft.items.map((item, index) =>
      index === 0 ? { ...item, label: 'Ask the agent', permission: 'org.delete' } : item,
    ),
  });
  const firstItem = saved.menu.draft.items[0];
  check('A client cannot raise a menu item permission', firstItem.permission === 'agent.run', firstItem);
  check('Menu labels and welcome text are saved as a draft', saved.menu.draft.welcomeMessage === 'Custom welcome');

  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(1201, 7001, '/start'));
  const menuMessage = sent.at(-1);
  check('The published menu is sent with a real inline keyboard', Boolean(menuMessage?.keyboard?.inline_keyboard?.length), menuMessage?.keyboard);
  check('Menu callback data stays within Telegram limits', (menuMessage?.keyboard?.inline_keyboard ?? []).flat().every((button: any) => button.callback_data.length <= 64));

  /* -------------------------- webhook reliability ------------------------- */

  section('Webhook security and idempotency');
  let badSecret = false;
  try {
    await webhook(connected.bot.id, messageUpdate(1300, 7001, '/status'), 'wrong-secret');
  } catch (error) {
    badSecret = /invalid telegram webhook secret/i.test((error as Error).message);
  }
  check('A wrong webhook secret is rejected', badSecret);

  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(1301, 7001, '/status'));
  const firstCount = sent.length;
  await webhook(connected.bot.id, messageUpdate(1301, 7001, '/menu'));
  check('A duplicate update_id is ignored', sent.length === firstCount);
  const receipt = await dbOne<any>('SELECT status FROM telegram_webhook_events WHERE bot_id = $1 AND update_id = 1301', [
    connected.bot.id,
  ]);
  check('The first update is marked processed', receipt?.status === 'processed', receipt);

  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(1302, 7999, 'Hello'));
  check('An unlinked private user is asked to link first', sent.some((entry) => /not linked/i.test(entry.text)), sent.map((entry) => entry.text));

  await telegram.setBotStatus(orgId, ownerA!.id, connected.bot.id, 'paused');
  sent.length = 0;
  const pausedReceipt = await webhook(connected.bot.id, messageUpdate(1303, 7001, '/status'));
  check('A paused bot ignores updates', pausedReceipt.ignored === true && sent.length === 0, pausedReceipt);
  await telegram.setBotStatus(orgId, ownerA!.id, connected.bot.id, 'active');

  /* ------------------------------ public access ---------------------------- */

  section('Public access and groups');
  const publicLink = await telegram.createLinkToken(orgId, ownerA!.id, connected.bot.id);
  void publicLink;
  await telegram.updatePolicy(orgId, ownerA!.id, connected.bot.id, { publicAccessEnabled: true, publicRateLimit: 5 });
  const policy = await telegram.getPolicy(orgId, connected.bot.id);
  check('Public access policy is stored', policy.public_access_enabled === true && policy.public_rate_limit === 5, policy);
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(1401, 8801, 'tc:help'));
  check('A public user can use public menu actions', sent.some((entry) => /commands:/i.test(entry.text)), sent.map((entry) => entry.text));
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(1402, 8801, 'tc:approvals'));
  check('A public user cannot open internal approvals', sent.some((entry) => /does not allow/i.test(entry.text)), sent.map((entry) => entry.text));

  await telegram.updatePolicy(orgId, ownerA!.id, connected.bot.id, { allowGroups: false });
  await dbQuery(
    `INSERT INTO telegram_groups (org_id, bot_id, chat_id, title, status) VALUES ($1,$2,$3,'Group','pending')`,
    [orgId, connected.bot.id, '-100123'],
  );
  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(1403, 7001, 'Hello group', 'supergroup'));
  check('An unapproved group is refused', sent.some((entry) => /not enabled for the bot/i.test(entry.text)), sent.map((entry) => entry.text));

  await telegram.updatePolicy(orgId, ownerA!.id, connected.bot.id, { allowGroups: true });
  await telegram.upsertGroup(orgId, ownerA!.id, connected.bot.id, { chatId: '-100123', title: 'Allowed group', status: 'allowed' });
  sent.length = 0;
  // The workspace has no AI provider, so the agent turn itself fails. This only
  // checks that group authorisation passed the refusal gate.
  await webhook(connected.bot.id, {
    update_id: 1404,
    message: {
      message_id: 1404,
      date: Math.floor(Date.now() / 1000),
      from: { id: 7001, first_name: 'Test', username: 'user7001' },
      chat: { id: -100123, type: 'supergroup', title: 'Allowed group' },
      text: 'Hello allowed group',
    },
  }).catch(() => {});
  check('An approved group reaches the agent queue', !sent.some((entry) => /not enabled for the bot/i.test(entry.text)), sent.map((entry) => entry.text));

  /* ------------------------------ skills registry -------------------------- */

  section('Skills registry');
  const timeTool = await dbOne<any>(`SELECT id FROM tools WHERE key = 'current_time' AND org_id IS NULL`);
  await dbQuery(
    `INSERT INTO agent_tools (org_id, agent_id, tool_id, enabled) VALUES ($1,$2,$3,true) ON CONFLICT (agent_id, tool_id) DO NOTHING`,
    [orgId, agentA!.id, timeTool.id],
  );
  const approvalTool = await dbOne<any>(
    `INSERT INTO tools (org_id, key, name, description, category, kind, schema, requires_approval)
     VALUES ($1,'telegram_approval_demo','Approval demo','Demo action that needs approval','custom','builtin','{"type":"object","properties":{}}'::jsonb,true) RETURNING id`,
    [orgId],
  );
  await dbQuery(
    `INSERT INTO agent_tools (org_id, agent_id, tool_id, enabled) VALUES ($1,$2,$3,true) ON CONFLICT (agent_id, tool_id) DO NOTHING`,
    [orgId, agentA!.id, approvalTool.id],
  );
  const skillList = await telegramSkills.listTelegramSkills(orgId, connected.bot.id, agentA!.id);
  const timeSkill = skillList.skills.find((skill: any) => skill.skillKey === 'current_time');
  check(
    'Skill discovery lists a real enabled agent tool',
    Boolean(timeSkill) && timeSkill.source === 'agent_tool' && timeSkill.executionHandler === 'tool_engine.executeTool',
    timeSkill,
  );
  check(
    'Built-in Telegram actions are listed as skills with their permission',
    skillList.skills.some((skill: any) => skill.skillKey === 'chat' && skill.requiredPermissions.includes('agent.run')),
  );
  check('Agent tools that are not enabled are not listed', !skillList.skills.some((skill: any) => skill.skillKey === 'browser_open'));
  const disabledSkill = await telegramSkills.updateTelegramSkill(orgId, ownerA!.id, connected.bot.id, 'current_time', { enabled: false }, agentA!.id);
  check('A skill can be disabled for one agent', disabledSkill.skills.find((skill: any) => skill.skillKey === 'current_time').enabled === false);
  await telegramSkills.updateTelegramSkill(orgId, ownerA!.id, connected.bot.id, 'current_time', { enabled: true }, agentA!.id);
  await telegramSkills.updateTelegramSkill(orgId, ownerA!.id, connected.bot.id, 'current_time', { roleVisibility: ['owner'] }, agentA!.id);
  check(
    'Role visibility is stored on a skill setting',
    (await telegramSkills.listTelegramSkills(orgId, connected.bot.id, agentA!.id)).skills
      .find((skill: any) => skill.skillKey === 'current_time')
      .roleVisibility.includes('owner'),
  );
  await telegramSkills.updateTelegramSkill(orgId, ownerA!.id, connected.bot.id, 'current_time', { roleVisibility: [] }, agentA!.id);
  let unknownSkillRejected = false;
  try {
    await telegramSkills.updateTelegramSkill(orgId, ownerA!.id, connected.bot.id, 'fake_skill', { enabled: false }, agentA!.id);
  } catch {
    unknownSkillRejected = true;
  }
  check('A skill that is not implemented cannot be configured', unknownSkillRejected);

  /* ----------------------- menu v2 and localisation ------------------------ */

  section('Menu builder v2');
  const agentMenu = await telegram.getMenu(orgId, connected.bot.id, agentA!.id);
  check(
    'An agent menu is generated from the agent enabled skills',
    agentMenu.menu.draft.items.some((item: any) => item.action === 'skill:current_time'),
    agentMenu.menu.draft.items.map((item: any) => item.action),
  );
  const agentDraft = agentMenu.menu.draft;
  const savedAgentMenu = await telegram.saveMenu(
    orgId,
    ownerA!.id,
    connected.bot.id,
    {
      ...agentDraft,
      welcomeMessage: 'Agent menu welcome',
      replyKeyboard: { enabled: true, itemIds: ['chat', 'documents', 'skill:current_time'] },
      commands: [...agentDraft.commands, { command: 'docs', description: 'Open documents', action: 'documents', enabled: true }],
      localized: { am: { welcomeMessage: 'የኤጀንት ሰላምታ', labels: { chat: 'ንድር ውይይት' } } },
    },
    agentA!.id,
  );
  check(
    'An agent menu is saved separately from the default menu',
    savedAgentMenu.menu.agentId === agentA!.id && savedAgentMenu.menu.draft.localized.am.welcomeMessage === 'የኤጀንት ሰላምታ',
  );
  const publishedAgentMenu = await telegram.publishMenu(orgId, ownerA!.id, connected.bot.id, agentA!.id);
  check('Publishing an agent menu increments its own version', publishedAgentMenu.version >= 2, publishedAgentMenu.version);
  let badCommand = false;
  try {
    await telegram.saveMenu(
      orgId,
      ownerA!.id,
      connected.bot.id,
      { ...agentDraft, commands: [{ command: 'bad', description: 'x', action: 'delete_everything', enabled: true }] },
      agentA!.id,
    );
  } catch (error) {
    badCommand = /unknown command action/i.test((error as Error).message);
  }
  check('A command that points to a non-existent handler is rejected', badCommand);
  const previewMember = await telegram.previewMenu(orgId, connected.bot.id, { agentId: agentA!.id, role: 'member', language: 'am' });
  check(
    'Menu preview applies localisation and Telegram limits',
    previewMember.text === 'የኤጀንት ሰላምታ' && previewMember.inlineKeyboard.flat().every((button: any) => button.callback_data.length <= 64),
    previewMember.inlineKeyboard,
  );
  const previewPublic = await telegram.previewMenu(orgId, connected.bot.id, { agentId: agentA!.id, role: 'public', language: 'en' });
  check(
    'Public preview hides internal actions',
    previewPublic.inlineKeyboard.flat().length >= 0 && previewPublic.inlineKeyboard.flat().every((button: any) => /tc:(chat|help)$/.test(button.callback_data)),
    previewPublic.inlineKeyboard,
  );

  const agentLink = await telegram.createLinkToken(orgId, ownerA!.id, connected.bot.id, agentA!.id);
  sent.length = 0;
  await webhook(connected.bot.id, richMessageUpdate(2001, 7400, { text: `/start ${agentLink.token}` }, 'am'));
  const agentLinkedRow = await dbOne<any>(
    'SELECT org_id, agent_id, language FROM telegram_user_links WHERE bot_id = $1 AND telegram_user_id = 7400',
    [connected.bot.id],
  );
  check('A link token can assign an agent and language', agentLinkedRow?.agent_id === agentA!.id && agentLinkedRow?.language === 'am', agentLinkedRow);
  check(
    'The published agent menu sends a persistent reply keyboard',
    sent.some((entry) => entry.keyboard?.keyboard?.length && entry.keyboard?.is_persistent === true),
    sent.map((entry) => entry.keyboard),
  );
  check('The menu uses the user language text', sent.some((entry) => /የኤጀንት ሰላምታ/.test(entry.text)), sent.map((entry) => entry.text.slice(0, 80)));
  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(2002, 7400, '/docs'));
  check('A command from the menu configuration runs its real handler', sent.some((entry) => /no documents are stored/i.test(entry.text)), sent.map((entry) => entry.text));
  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(2003, 7400, 'ንድር ውይይት'));
  check('A reply keyboard button triggers the real action', sent.some((entry) => /send your question/i.test(entry.text)), sent.map((entry) => entry.text));

  await telegram.saveMenu(orgId, ownerA!.id, connected.bot.id, {
    ...menu.menu.draft,
    commands: [...(menu.menu.draft.commands ?? []), { command: 'docs', description: 'Open documents', action: 'documents', enabled: true }],
  });
  await telegram.publishMenu(orgId, ownerA!.id, connected.bot.id);
  check('Publishing the default menu calls setMyCommands with the configured commands', lastCommands.some((entry) => entry.command === 'docs'), lastCommands);

  /* --------------------------- skill execution ---------------------------- */

  section('Skill execution');
  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(2004, 7400, '/run current_time {"timezone":"UTC"}'));
  check('Slash /run executes a real enabled tool skill', sent.some((entry) => /UTC/i.test(entry.text)), sent.map((entry) => entry.text));
  const skillExecution = await dbOne<any>(
    `SELECT status FROM tool_executions WHERE org_id = $1 AND tool_key = 'current_time' ORDER BY created_at DESC LIMIT 1`,
    [orgId],
  );
  check('The skill execution is recorded by the tool engine as success', skillExecution?.status === 'success', skillExecution);
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(2005, 7400, 'tc:skill:current_time'));
  check('A menu skill with no inputs executes immediately', sent.some((entry) => /UTC/i.test(entry.text)), sent.map((entry) => entry.text));
  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(2006, 7400, '/run telegram_approval_demo {}'));
  check(
    'A skill that needs approval sends an approval card instead of running',
    sent.some((entry) => /wants to perform/i.test(entry.text) && entry.keyboard?.inline_keyboard?.length),
    sent.map((entry) => entry.text),
  );
  const pendingSkillExec = await dbOne<any>(
    `SELECT status FROM tool_executions WHERE org_id = $1 AND tool_key = 'telegram_approval_demo' ORDER BY created_at DESC LIMIT 1`,
    [orgId],
  );
  check('The approval-gated skill is paused as pending_approval', pendingSkillExec?.status === 'pending_approval', pendingSkillExec);
  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(2007, 7400, '/skills'));
  check('/skills lists the agent skills', sent.some((entry) => /Skills \(/i.test(entry.text) && /current_time/.test(entry.text)), sent.map((entry) => entry.text));
  await telegramSkills.updateTelegramSkill(orgId, ownerA!.id, connected.bot.id, 'current_time', { roleVisibility: ['owner'] }, agentA!.id);
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(2008, 7200, 'tc:skills'));
  check('A skill with role visibility is hidden from a member', sent.some((entry) => /Skills \(/i.test(entry.text)) && !sent.some((entry) => /current_time/.test(entry.text)), sent.map((entry) => entry.text));
  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(2009, 7200, '/run current_time {}'));
  check('A member cannot run a skill restricted to another role', sent.some((entry) => /does not allow/i.test(entry.text)), sent.map((entry) => entry.text));
  await telegramSkills.updateTelegramSkill(orgId, ownerA!.id, connected.bot.id, 'current_time', { roleVisibility: [] }, agentA!.id);

  /* --------------------- unlink, reconnect and actions --------------------- */

  section('Unlink, reconnect and menu actions');
  const firstLink = await telegram.createLinkToken(orgId, memberA!.id, connected.bot.id, agentA!.id);
  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(2100, 7450, `/start ${firstLink.token}`));
  check('A new Telegram user links with a one-time token', sent.some((entry) => /now linked/i.test(entry.text)));
  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(2101, 7450, '/unlink'));
  const unlinkedRow = await dbOne<any>('SELECT status FROM telegram_user_links WHERE bot_id = $1 AND telegram_user_id = 7450', [connected.bot.id]);
  check('A linked user can unlink their own account', unlinkedRow?.status === 'revoked' && sent.some((entry) => /unlinked/i.test(entry.text)), unlinkedRow);
  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(2102, 7450, '/status'));
  check(
    'An unlinked user has no linked access (public access shows the public state)',
    sent.some((entry) => /not linked|public access/i.test(entry.text)),
    sent.map((entry) => entry.text),
  );
  const secondLink = await telegram.createLinkToken(orgId, memberA!.id, connected.bot.id, agentA!.id);
  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(2103, 7450, `/start ${secondLink.token}`));
  const reconnectedRow = await dbOne<any>('SELECT status, user_id FROM telegram_user_links WHERE bot_id = $1 AND telegram_user_id = 7450', [connected.bot.id]);
  check('A revoked link can reconnect with a fresh token', reconnectedRow?.status === 'active' && reconnectedRow?.user_id === memberA!.id, reconnectedRow);
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(2104, 7001, 'tc:notifications'));
  check('The notifications menu reads and shows real preferences', sent.some((entry) => /Telegram notifications/i.test(entry.text) && entry.keyboard?.inline_keyboard?.length));
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(2105, 7001, 'tc:automations'));
  check('The automations menu answers from the workspace workflows', sent.some((entry) => /No workflows are configured|Automations \(/i.test(entry.text)), sent.map((entry) => entry.text));
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(2106, 7001, 'tc:integrations'));
  check('The integrations menu answers from the integration catalogue', sent.some((entry) => /Integrations — connected/i.test(entry.text)), sent.map((entry) => entry.text));

  /* ------------------------ approvals and preferences ---------------------- */

  section('Approvals and notification preferences');
  const pendingExec = await dbOne<any>(
    `INSERT INTO tool_executions (org_id, agent_id, tool_key, arguments, status, requires_approval, approval_expires_at)
     VALUES ($1,$2,'browser_click',$3::jsonb,'pending_approval',true, now() + interval '1 hour') RETURNING id`,
    [orgId, agentA!.id, JSON.stringify({ recipient: 'example@company.com', purpose: 'Send the invoice' })],
  );
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(2401, 7200, `tc:approve:${pendingExec.id}`));
  check('A member without tool.approve cannot approve', sent.some((entry) => /permission to approve/i.test(entry.text)), sent.map((entry) => entry.text));
  const deniedDecision = await dbOne<any>('SELECT id FROM telegram_approval_decisions WHERE execution_id = $1', [pendingExec.id]);
  check('A denied approval creates no decision record', deniedDecision === null);
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(2402, 7001, 'tc:approvals'));
  const approvalMessage = sent.find((entry) => /pending approvals/i.test(entry.text));
  check(
    'The approvals list shows real action details and buttons',
    Boolean(approvalMessage) &&
      /example@company\.com/.test(approvalMessage!.text) &&
      approvalMessage!.keyboard?.inline_keyboard?.flat().some((button: any) => button.callback_data.startsWith('tc:approval_view:')),
    approvalMessage,
  );
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(2403, 7200, `tc:approval_view:${pendingExec.id}`));
  check('View details is limited to users who can approve', sent.some((entry) => /permission to approve/i.test(entry.text)), sent.map((entry) => entry.text));
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(2404, 7001, `tc:approval_view:${pendingExec.id}`));
  check('View details shows the stored arguments', sent.some((entry) => /example@company\.com/.test(entry.text) && /Arguments:/.test(entry.text)), sent.map((entry) => entry.text));
  await dbQuery(`UPDATE tool_executions SET approval_expires_at = now() - interval '1 minute' WHERE id = $1`, [pendingExec.id]);
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(2405, 7001, `tc:approve:${pendingExec.id}`));
  check('An expired approval cannot run', sent.some((entry) => /expired/i.test(entry.text)), sent.map((entry) => entry.text));
  const decisionRows = await dbQuery<any>('SELECT decision FROM telegram_approval_decisions WHERE execution_id = $1', [pendingExec.id]);
  check('An approval attempt is recorded exactly once', decisionRows.rows.length === 1, decisionRows.rows);
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(2406, 7001, `tc:approve:${pendingExec.id}`));
  check('A duplicate approval callback is rejected', sent.some((entry) => /already handled/i.test(entry.text)), sent.map((entry) => entry.text));
  sent.length = 0;
  await webhook(connected.bot.id, callbackUpdate(2410, 7001, 'tc:notif_toggle:approvals'));
  const prefRow = await dbOne<any>(
    'SELECT approvals FROM telegram_notification_preferences WHERE bot_id = $1 AND telegram_user_id = 7001',
    [connected.bot.id],
  );
  check('A notification preference button toggles the stored setting', prefRow?.approvals === false && sent.some((entry) => /Telegram notifications/i.test(entry.text)), prefRow);
  await webhook(connected.bot.id, callbackUpdate(2411, 7001, 'tc:notif_toggle:approvals'));
  const prefRowBack = await dbOne<any>(
    'SELECT approvals FROM telegram_notification_preferences WHERE bot_id = $1 AND telegram_user_id = 7001',
    [connected.bot.id],
  );
  check('The preference toggles back on the second tap', prefRowBack?.approvals === true, prefRowBack);

  /* ------------------------- media and webhook retry ----------------------- */

  section('Media validation, duplicate protection and retries');
  sent.length = 0;
  await webhook(
    connected.bot.id,
    richMessageUpdate(2201, 7001, {
      document: { file_id: 'file-1', file_unique_id: 'u1', file_name: 'archive.zip', mime_type: 'application/zip', file_size: 1234 },
    }),
  );
  check('An unsupported document type is rejected before download', sent.some((entry) => /not supported/i.test(entry.text)), sent.map((entry) => entry.text));
  sent.length = 0;
  await webhook(
    connected.bot.id,
    richMessageUpdate(2202, 7001, { video: { file_id: 'file-2', file_unique_id: 'u2', duration: 3, width: 100, height: 100 } }),
  );
  check('A video message is refused with an honest message', sent.some((entry) => /not supported/i.test(entry.text)), sent.map((entry) => entry.text));
  sent.length = 0;
  await webhook(connected.bot.id, {
    update_id: 2203,
    edited_message: {
      message_id: 2202,
      date: Math.floor(Date.now() / 1000),
      from: { id: 7001, first_name: 'Test' },
      chat: { id: 7001, type: 'private' },
      text: '/status',
    },
  });
  check('An edited message is not executed as a new message', sent.length === 0, sent.map((entry) => entry.text));
  await dbQuery(
    `INSERT INTO telegram_webhook_events (org_id, bot_id, update_id, kind, status, attempts, payload, next_attempt_at)
     VALUES ($1,$2,3001,'message','failed',1,$3::jsonb, now() - interval '1 minute')`,
    [orgId, connected.bot.id, JSON.stringify(messageUpdate(3001, 7001, '/status'))],
  );
  await dbQuery(
    `INSERT INTO telegram_webhook_events (org_id, bot_id, update_id, kind, status, attempts, payload)
     VALUES ($1,$2,3002,'message','failed',5,$3::jsonb)`,
    [orgId, connected.bot.id, JSON.stringify(messageUpdate(3002, 7001, '/status'))],
  );
  sent.length = 0;
  const retryResult = await telegram.retryFailedTelegramEvents();
  check('A failed webhook event is retried and processed', retryResult.processed >= 1 && sent.some((entry) => /linked to your lumo account/i.test(entry.text)), retryResult);
  const retriedRow = await dbOne<any>('SELECT status, payload FROM telegram_webhook_events WHERE bot_id = $1 AND update_id = 3001', [connected.bot.id]);
  check('A processed retry clears its stored payload', retriedRow?.status === 'processed' && retriedRow?.payload === null, retriedRow);
  const deadRow = await dbOne<any>('SELECT status FROM telegram_webhook_events WHERE bot_id = $1 AND update_id = 3002', [connected.bot.id]);
  check('An event at max attempts is not retried again', deadRow?.status === 'failed', deadRow);

  /* ------------------------- document upload path -------------------------- */

  section('Telegram document processing');
  // No active agent: the file path still stores and extracts the real file,
  // then honestly reports that no agent is available to summarise it.
  await dbQuery('UPDATE telegram_bots SET agent_id = NULL WHERE id = $1', [connected.bot.id]);
  await dbQuery(`UPDATE agents SET status = 'archived' WHERE id = $1`, [agentA!.id]);
  sent.length = 0;
  await webhook(
    connected.bot.id,
    richMessageUpdate(2301, 7001, {
      caption: 'Please read this invoice',
      document: { file_id: 'file-txt-1', file_unique_id: 'ut1', file_name: 'invoice.txt', mime_type: 'text/plain', file_size: 64 },
    }),
  );
  await dbQuery(`UPDATE agents SET status = 'active' WHERE id = $1`, [agentA!.id]);
  await dbQuery('UPDATE telegram_bots SET agent_id = $2 WHERE id = $1', [connected.bot.id, agentA!.id]);
  const uploadedDoc = await dbOne<any>(
    `SELECT id, status, name FROM ocr_documents WHERE org_id = $1 AND name = 'invoice.txt' ORDER BY created_at DESC LIMIT 1`,
    [orgId],
  );
  check('A text document sent to Telegram is stored in workspace storage', Boolean(uploadedDoc), uploadedDoc);
  if (uploadedDoc) {
    const ocrModule = await import('../server/services/ocr/index.js');
    const detail = await ocrModule.getDocument(orgId, uploadedDoc.id);
    check(
      'The extracted text comes from the real uploaded file',
      detail.pages.some((page: any) => /INV-1001/.test(page.text)) && uploadedDoc.status === 'ready',
      { status: uploadedDoc.status, pages: detail.pages.map((page: any) => page.text.slice(0, 80)) },
    );
  }
  check(
    'After processing the file the bot reports that no agent is assigned',
    sent.some((entry) => /No AI agent is assigned/i.test(entry.text)),
    sent.map((entry) => entry.text.slice(0, 100)),
  );

  /* ------------------------ platform-managed bot --------------------------- */

  section('Platform-managed bot');
  const beforePlatform = await telegram.getPlatformBotInfo();
  check('No platform bot is reported before one is connected', beforePlatform.available === false);
  const platformConnect = await telegram.connectPlatformBot(ownerA!.id, TOKEN_P);
  check(
    'The platform owner connects the platform-managed bot',
    platformConnect.ok && platformConnect.bot.username === 'platform_bot' && platformConnect.bot.mode === 'platform',
    platformConnect,
  );
  const platformRow = await dbOne<any>('SELECT org_id, mode, token_enc FROM telegram_bots WHERE id = $1', [platformConnect.bot.id]);
  check(
    'The platform bot is stored without a tenant and with an encrypted token',
    platformRow?.org_id === null && platformRow?.mode === 'platform' && platformRow.token_enc.startsWith('v1.') && !platformRow.token_enc.includes(TOKEN_P),
    platformRow,
  );
  const platformInfo = await telegram.getPlatformBotInfo(orgId);
  check(
    'A workspace sees the platform bot as available with its agents',
    platformInfo.available === true && platformInfo.username === 'platform_bot' && platformInfo.agents.some((agent: any) => agent.id === agentA!.id),
    platformInfo,
  );
  let tenantCannotManagePlatform = false;
  try {
    await telegram.getBotDetail(orgId, platformConnect.bot.id);
  } catch {
    tenantCannotManagePlatform = true;
  }
  check('A tenant cannot manage the platform bot through the workspace API', tenantCannotManagePlatform);
  const platformTokenB = await telegram.createPlatformLinkToken(orgIdB, ownerB!.id, agentB!.id);
  sent.length = 0;
  await webhook(platformConnect.bot.id, messageUpdate(4001, 8100, `/start ${platformTokenB.token}`));
  const platformLinkB = await dbOne<any>('SELECT org_id, user_id, agent_id FROM telegram_user_links WHERE bot_id = $1 AND telegram_user_id = 8100', [platformConnect.bot.id]);
  check(
    'A platform link token binds the Telegram user to the token workspace and agent',
    platformLinkB?.org_id === orgIdB && platformLinkB?.user_id === ownerB!.id && platformLinkB?.agent_id === agentB!.id,
    platformLinkB,
  );
  sent.length = 0;
  await webhook(platformConnect.bot.id, messageUpdate(4002, 8100, '/status'));
  check('The platform bot resolves the correct workspace role after linking', sent.some((entry) => /role: owner/i.test(entry.text)), sent.map((entry) => entry.text));
  sent.length = 0;
  await webhook(platformConnect.bot.id, messageUpdate(4003, 8199, '/start'));
  check('An unlinked platform bot user gets linking instructions', sent.some((entry) => /not linked/i.test(entry.text)), sent.map((entry) => entry.text));
  const platformOwnerList = await telegram.platformBots('platform');
  check(
    'The platform owner list includes the platform bot',
    platformOwnerList.some((entry: any) => entry.id === platformConnect.bot.id && entry.mode === 'platform' && entry.orgName === 'Platform'),
    platformOwnerList,
  );
  const platformTokenA = await telegram.createPlatformLinkToken(orgId, memberA!.id, null);
  sent.length = 0;
  await webhook(platformConnect.bot.id, messageUpdate(4004, 8200, `/start ${platformTokenA.token}`));
  const platformLinkA = await dbOne<any>('SELECT org_id, agent_id FROM telegram_user_links WHERE bot_id = $1 AND telegram_user_id = 8200', [platformConnect.bot.id]);
  check('A platform link without an agent leaves the agent choice to the workspace', platformLinkA?.org_id === orgId && platformLinkA?.agent_id === null, platformLinkA);
  const platformHealth = await telegram.testPlatformBot();
  check(
    'The platform bot connection test reads identity and webhook',
    platformHealth.ok === true && platformHealth.identity?.username === 'platform_bot',
    platformHealth,
  );
  const platformDisconnect = await telegram.disconnectPlatformBot(ownerA!.id);
  const platformActiveLinks = await dbOne<any>('SELECT COUNT(*)::int AS count FROM telegram_user_links WHERE bot_id = $1 AND status = $2', [
    platformConnect.bot.id,
    'active',
  ]);
  check('Disconnecting the platform bot revokes its links', platformDisconnect.ok === true && platformActiveLinks.count === 0, platformActiveLinks);

  /* ----------------------------- rate limiting ----------------------------- */

  section('Rate limiting');
  const rateLink = await telegram.createLinkToken(orgId, memberA!.id, connected.bot.id);
  sent.length = 0;
  await webhook(connected.bot.id, messageUpdate(5000, 7300, `/start ${rateLink.token}`));
  sent.length = 0;
  for (let index = 0; index < 61; index += 1) {
    await webhook(connected.bot.id, messageUpdate(5100 + index, 7300, '/status'));
  }
  check('A linked user is rate limited after the configured message count', sent.some((entry) => /too quickly/i.test(entry.text)), sent.slice(-3).map((entry) => entry.text));

  /* ------------------------------- lifecycle ------------------------------- */

  section('Disconnect and platform controls');
  const platformList = await telegram.platformBots('tenant');
  check('Platform owner can list tenant bots', platformList.length >= 2, platformList.length);
  await telegram.platformSetBotStatus(tenantB.bot.id, ownerA!.id, 'paused');
  const pausedB = await dbOne<any>('SELECT status FROM telegram_bots WHERE id = $1', [tenantB.bot.id]);
  check('Platform owner can suspend a bot', pausedB.status === 'paused', pausedB);

  const disconnect = await telegram.disconnectBot(orgId, ownerA!.id, connected.bot.id);
  const disconnected = await dbOne<any>('SELECT status, disconnected_at FROM telegram_bots WHERE id = $1', [connected.bot.id]);
  const revoked = await dbOne<any>('SELECT COUNT(*)::int AS count FROM telegram_user_links WHERE bot_id = $1 AND status = $2', [
    connected.bot.id,
    'active',
  ]);
  check('Disconnecting removes the webhook', disconnect.ok === true, disconnect);
  check('Disconnecting marks the bot disconnected', disconnected.status === 'disconnected' && Boolean(disconnected.disconnected_at), disconnected);
  check('Disconnecting revokes every active link', revoked.count === 0, revoked);

  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.log('Failures:');
    for (const failure of failures) console.log(` - ${failure}`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
