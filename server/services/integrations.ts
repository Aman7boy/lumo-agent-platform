import { dbQuery, withTenant, type Q } from '../db/index.js';
import { decryptJson, encryptJson } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';
import { requestJson } from '../lib/http.js';
import { recordAudit } from '../lib/audit.js';
import { BRAND } from '../../shared/brand.js';

export interface ConnectorOperation {
  key: string;
  name: string;
  description: string;
  schema: Record<string, any>;
}

interface Connector {
  test(creds: Record<string, string>): Promise<string>;
  execute(creds: Record<string, string>, operation: string, args: Record<string, any>): Promise<unknown>;
  operations: ConnectorOperation[];
}

function requireField(creds: Record<string, string>, field: string): string {
  const value = creds[field];
  if (!value) throw ApiError.badRequest(`Missing required field: ${field}`);
  return value;
}

async function ensureOk(response: { ok: boolean; status: number; text: string }, label: string) {
  if (!response.ok) {
    throw ApiError.upstream(`${label} returned ${response.status}: ${response.text.slice(0, 300)}`);
  }
}

const telegramConnector: Connector = {
  operations: [
    {
      key: 'send_message',
      name: 'Send Telegram message',
      description: 'Send a text message to a Telegram chat.',
      schema: {
        type: 'object',
        properties: {
          chat_id: { type: 'string', description: 'Telegram chat id' },
          text: { type: 'string', description: 'Message text' },
        },
        required: ['chat_id', 'text'],
      },
    },
  ],
  async test(creds) {
    const token = requireField(creds, 'bot_token');
    const response = await requestJson(`https://api.telegram.org/bot${token}/getMe`, { timeoutMs: 15000 });
    await ensureOk(response, 'Telegram');
    return `Connected as @${response.data?.result?.username ?? 'bot'}`;
  },
  async execute(creds, operation, args) {
    const token = requireField(creds, 'bot_token');
    if (operation !== 'send_message') throw ApiError.badRequest('Unsupported Telegram operation');
    const response = await requestJson(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      body: { chat_id: args.chat_id, text: String(args.text).slice(0, 4000) },
      timeoutMs: 20000,
    });
    await ensureOk(response, 'Telegram');
    return { ok: true, messageId: response.data?.result?.message_id };
  },
};

const slackConnector: Connector = {
  operations: [
    {
      key: 'post_message',
      name: 'Post Slack message',
      description: 'Post a message to the Slack channel behind an incoming webhook.',
      schema: {
        type: 'object',
        properties: { text: { type: 'string', description: 'Message text (Slack mrkdwn)' } },
        required: ['text'],
      },
    },
  ],
  async test(creds) {
    const url = requireField(creds, 'webhook_url');
    const response = await requestJson(url, {
      method: 'POST',
      body: { text: `${BRAND.name} connection test — this channel is now linked.` },
      timeoutMs: 15000,
    });
    await ensureOk(response, 'Slack webhook');
    return 'Webhook accepted a test message.';
  },
  async execute(creds, operation, args) {
    const url = requireField(creds, 'webhook_url');
    if (operation !== 'post_message') throw ApiError.badRequest('Unsupported Slack operation');
    const response = await requestJson(url, { method: 'POST', body: { text: String(args.text).slice(0, 3500) }, timeoutMs: 20000 });
    await ensureOk(response, 'Slack webhook');
    return { ok: true };
  },
};

const discordConnector: Connector = {
  operations: slackConnector.operations.map((operation) => ({ ...operation, name: 'Post Discord message' })),
  async test(creds) {
    const url = requireField(creds, 'webhook_url');
    const response = await requestJson(url, {
      method: 'POST',
      body: { content: `${BRAND.name} connection test — this channel is now linked.` },
      timeoutMs: 15000,
    });
    if (!response.ok) throw ApiError.upstream(`Discord webhook returned ${response.status}`);
    return 'Webhook accepted a test message.';
  },
  async execute(creds, _operation, args) {
    const url = requireField(creds, 'webhook_url');
    const response = await requestJson(url, {
      method: 'POST',
      body: { content: String(args.text).slice(0, 1900) },
      timeoutMs: 20000,
    });
    if (!response.ok) throw ApiError.upstream(`Discord webhook returned ${response.status}`);
    return { ok: true };
  },
};

const notionConnector: Connector = {
  operations: [
    {
      key: 'search',
      name: 'Search Notion',
      description: 'Search the workspace for pages and databases matching a query.',
      schema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Search text' } },
        required: ['query'],
      },
    },
  ],
  async test(creds) {
    const token = requireField(creds, 'integration_token');
    const response = await requestJson('https://api.notion.com/v1/users/me', {
      headers: { authorization: `Bearer ${token}`, 'notion-version': '2022-06-28' },
      timeoutMs: 15000,
    });
    await ensureOk(response, 'Notion');
    return `Connected to Notion as ${response.data?.name ?? 'integration'}.`;
  },
  async execute(creds, operation, args) {
    const token = requireField(creds, 'integration_token');
    if (operation !== 'search') throw ApiError.badRequest('Unsupported Notion operation');
    const response = await requestJson('https://api.notion.com/v1/search', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'notion-version': '2022-06-28' },
      body: { query: String(args.query ?? ''), page_size: 10 },
      timeoutMs: 20000,
    });
    await ensureOk(response, 'Notion');
    return (response.data?.results ?? []).slice(0, 10).map((item: any) => ({
      id: item.id,
      type: item.object,
      title: item.properties?.title?.title?.[0]?.plain_text ?? item.title?.[0]?.plain_text ?? 'Untitled',
      url: item.url,
    }));
  },
};

const stripeConnector: Connector = {
  operations: [
    {
      key: 'balance',
      name: 'Stripe balance',
      description: 'Read the current Stripe account balance.',
      schema: { type: 'object', properties: {} },
    },
    {
      key: 'list_customers',
      name: 'List Stripe customers',
      description: 'List recent Stripe customers.',
      schema: {
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } },
      },
    },
  ],
  async test(creds) {
    const key = requireField(creds, 'secret_key');
    const response = await requestJson('https://api.stripe.com/v1/balance', {
      headers: { authorization: `Bearer ${key}` },
      timeoutMs: 15000,
    });
    await ensureOk(response, 'Stripe');
    return 'Stripe credentials verified.';
  },
  async execute(creds, operation, args) {
    const key = requireField(creds, 'secret_key');
    if (operation === 'balance') {
      const response = await requestJson('https://api.stripe.com/v1/balance', {
        headers: { authorization: `Bearer ${key}` },
        timeoutMs: 20000,
      });
      await ensureOk(response, 'Stripe');
      return response.data?.available ?? [];
    }
    if (operation === 'list_customers') {
      const limit = Math.min(Number(args.limit ?? 10), 50);
      const response = await requestJson(`https://api.stripe.com/v1/customers?limit=${limit}`, {
        headers: { authorization: `Bearer ${key}` },
        timeoutMs: 20000,
      });
      await ensureOk(response, 'Stripe');
      return (response.data?.data ?? []).map((customer: any) => ({
        id: customer.id,
        email: customer.email,
        name: customer.name,
        created: customer.created,
      }));
    }
    throw ApiError.badRequest('Unsupported Stripe operation');
  },
};

const whatsappConnector: Connector = {
  operations: [
    {
      key: 'send_message',
      name: 'Send WhatsApp message',
      description: 'Send a WhatsApp text message through the Cloud API.',
      schema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Recipient phone number in E.164 format' },
          text: { type: 'string', description: 'Message body' },
        },
        required: ['to', 'text'],
      },
    },
  ],
  async test(creds) {
    const id = requireField(creds, 'phone_number_id');
    const token = requireField(creds, 'access_token');
    const response = await requestJson(
      `https://graph.facebook.com/v21.0/${id}?fields=display_phone_number,verified_name`,
      { headers: { authorization: `Bearer ${token}` }, timeoutMs: 15000 },
    );
    await ensureOk(response, 'WhatsApp');
    return `Connected to ${response.data?.verified_name ?? 'WhatsApp number'}.`;
  },
  async execute(creds, _operation, args) {
    const id = requireField(creds, 'phone_number_id');
    const token = requireField(creds, 'access_token');
    const response = await requestJson(`https://graph.facebook.com/v21.0/${id}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: { messaging_product: 'whatsapp', to: String(args.to), type: 'text', text: { body: String(args.text) } },
      timeoutMs: 20000,
    });
    await ensureOk(response, 'WhatsApp');
    return { ok: true, id: response.data?.messages?.[0]?.id };
  },
};

const shopifyConnector: Connector = {
  operations: [
    {
      key: 'orders',
      name: 'Shopify recent orders',
      description: 'List recent orders from the connected Shopify store.',
      schema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } } },
    },
  ],
  async test(creds) {
    const domain = requireField(creds, 'shop_domain').replace(/^https?:\/\//, '');
    const token = requireField(creds, 'access_token');
    const response = await requestJson(`https://${domain}/admin/api/2024-10/shop.json`, {
      headers: { 'x-shopify-access-token': token },
      timeoutMs: 15000,
    });
    await ensureOk(response, 'Shopify');
    return `Connected to ${response.data?.shop?.name ?? domain}.`;
  },
  async execute(creds, _operation, args) {
    const domain = requireField(creds, 'shop_domain').replace(/^https?:\/\//, '');
    const token = requireField(creds, 'access_token');
    const limit = Math.min(Number(args.limit ?? 10), 50);
    const response = await requestJson(`https://${domain}/admin/api/2024-10/orders.json?limit=${limit}&status=any`, {
      headers: { 'x-shopify-access-token': token },
      timeoutMs: 20000,
    });
    await ensureOk(response, 'Shopify');
    return (response.data?.orders ?? []).map((order: any) => ({
      id: order.id,
      name: order.name,
      total: order.total_price,
      currency: order.currency,
      created_at: order.created_at,
      financial_status: order.financial_status,
    }));
  },
};

const customRestConnector: Connector = {
  operations: [
    {
      key: 'request',
      name: 'Custom API request',
      description: 'Call a path on the configured REST API and return its JSON response.',
      schema: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
          path: { type: 'string', description: 'Path relative to the base URL, e.g. /v1/customers' },
          body: { type: 'object', description: 'Optional JSON body' },
        },
        required: ['method', 'path'],
      },
    },
  ],
  async test(creds) {
    const base = requireField(creds, 'base_url');
    const headers: Record<string, string> = {};
    if (creds.auth_header && creds.auth_value) headers[creds.auth_header] = creds.auth_value;
    const response = await requestJson(base, { headers, timeoutMs: 15000 });
    if (response.status >= 500) throw ApiError.upstream(`Endpoint returned ${response.status}`);
    return `Endpoint reachable (HTTP ${response.status}).`;
  },
  async execute(creds, _operation, args) {
    const base = requireField(creds, 'base_url').replace(/\/+$/, '');
    const headers: Record<string, string> = {};
    if (creds.auth_header && creds.auth_value) headers[creds.auth_header] = creds.auth_value;
    const path = String(args.path ?? '/');
    const url = path.startsWith('http') ? path : `${base}${path.startsWith('/') ? '' : '/'}${path}`;
    const response = await requestJson(url, {
      method: String(args.method ?? 'GET'),
      headers,
      body: args.body,
      timeoutMs: 25000,
    });
    if (!response.ok) throw ApiError.upstream(`API returned ${response.status}: ${response.text.slice(0, 300)}`);
    return response.data ?? response.text.slice(0, 4000);
  },
};

const webhookConnector: Connector = {
  operations: [
    {
      key: 'post',
      name: 'Send webhook',
      description: 'POST a JSON payload to the configured endpoint.',
      schema: {
        type: 'object',
        properties: { payload: { type: 'object', description: 'JSON payload to deliver' } },
        required: ['payload'],
      },
    },
  ],
  async test(creds) {
    const url = requireField(creds, 'webhook_url');
    const response = await requestJson(url, {
      method: 'POST',
      body: { event: 'nexus.webhook.test', sentAt: new Date().toISOString() },
      timeoutMs: 15000,
    });
    if (!response.ok) throw ApiError.upstream(`Webhook returned ${response.status}`);
    return `Endpoint accepted the test payload (HTTP ${response.status}).`;
  },
  async execute(creds, _operation, args) {
    const url = requireField(creds, 'webhook_url');
    const response = await requestJson(url, { method: 'POST', body: args.payload ?? {}, timeoutMs: 20000 });
    if (!response.ok) throw ApiError.upstream(`Webhook returned ${response.status}`);
    return { delivered: true, status: response.status };
  },
};

export const CONNECTORS: Record<string, Connector> = {
  telegram: telegramConnector,
  slack: slackConnector,
  discord: discordConnector,
  notion: notionConnector,
  stripe: stripeConnector,
  whatsapp: whatsappConnector,
  shopify: shopifyConnector,
  custom_rest: customRestConnector,
  webhook: webhookConnector,
};

/** OAuth integrations need a platform-hosted authorization flow. Until one is
 *  configured they are explicitly reported as unavailable rather than faked. */
export const OAUTH_INTEGRATIONS = new Set([
  'gmail',
  'outlook',
  'google_calendar',
  'google_drive',
  'google_sheets',
  'microsoft365',
]);

export async function listCatalog(orgId: string) {
  const catalog = await dbQuery<any>('SELECT * FROM integrations ORDER BY sort_order, name');
  const credentials = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT c.id, c.integration_id, c.name, c.status, c.metadata, c.last_verified_at, c.last_error, c.created_at
       FROM integration_credentials c WHERE c.org_id = $1 ORDER BY c.created_at`,
      [orgId],
    );
    return rows;
  });
  return catalog.rows.map((row) => {
    const connected = credentials.filter((credential: any) => credential.integration_id === row.id);
    const oauth = OAUTH_INTEGRATIONS.has(row.id);
    return {
      id: row.id,
      name: row.name,
      category: row.category,
      description: row.description,
      authType: row.auth_type,
      configSchema: row.config_schema,
      docsUrl: row.docs_url,
      capabilities: row.capabilities,
      operations: CONNECTORS[row.id]?.operations?.map((op) => ({ key: op.key, name: op.name, description: op.description })) ?? [],
      supported: Boolean(CONNECTORS[row.id]),
      unavailableReason: oauth
        ? 'OAuth 2.0 applications are not configured on this platform. Add the provider OAuth client in platform settings or use a custom REST integration with an access token.'
        : CONNECTORS[row.id]
          ? null
          : 'This connector is catalogued but not implemented yet.',
      credentials: connected.map((credential: any) => ({
        id: credential.id,
        name: credential.name,
        status: credential.status,
        metadata: credential.metadata,
        lastVerifiedAt: credential.last_verified_at,
        lastError: credential.last_error,
      })),
    };
  });
}

export async function saveCredentials(
  orgId: string,
  userId: string,
  integrationId: string,
  name: string,
  credentials: Record<string, string>,
) {
  const integration = await dbQuery<any>('SELECT * FROM integrations WHERE id = $1', [integrationId]);
  const row = integration.rows[0];
  if (!row) throw ApiError.notFound('Unknown integration');
  if (OAUTH_INTEGRATIONS.has(integrationId)) {
    throw ApiError.badRequest(
      'OAuth 2.0 integrations require a hosted authorization flow that is not configured. Use a custom REST integration instead.',
    );
  }
  const connector = CONNECTORS[integrationId];
  if (!connector) throw ApiError.badRequest('This integration is not implemented yet');

  for (const field of (row.config_schema ?? []) as any[]) {
    if (field.required && !credentials[field.key]) {
      throw ApiError.badRequest(`${field.label ?? field.key} is required`);
    }
  }

  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO integration_credentials (org_id, integration_id, name, credentials_enc, status, metadata, created_by)
       VALUES ($1, $2, $3, $4, 'unconfigured', $5, $6)
       ON CONFLICT (org_id, integration_id, name) DO UPDATE
         SET credentials_enc = EXCLUDED.credentials_enc, status = 'unconfigured', last_error = NULL, updated_at = now()
       RETURNING id`,
      [
        orgId,
        integrationId,
        name || 'default',
        encryptJson(credentials),
        JSON.stringify({ bot_username: credentials.bot_username ?? null }),
        userId,
      ],
    );
    const credentialId = rows[0]!.id;
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'integration.credentials_saved',
      resourceType: 'integration_credential',
      resourceId: credentialId,
      metadata: { integrationId },
    });
    return { id: credentialId };
  });
}

export async function loadCredential(orgId: string, credentialId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT id, integration_id, name, credentials_enc, status, metadata
       FROM integration_credentials WHERE id = $1 AND org_id = $2`,
      [credentialId, orgId],
    );
    const row = rows[0];
    if (!row) throw ApiError.notFound('Integration connection not found');
    return { ...row, credentials: decryptJson<Record<string, string>>(row.credentials_enc) };
  });
}

export async function testCredential(orgId: string, userId: string, credentialId: string) {
  const credential = await loadCredential(orgId, credentialId);
  const connector = CONNECTORS[credential.integration_id];
  if (!connector) throw ApiError.badRequest('This integration is not implemented');
  try {
    const message = await connector.test(credential.credentials);
    await withTenant({ orgId, userId }, async (q) => {
      await q.query(
        `UPDATE integration_credentials SET status = 'connected', last_verified_at = now(), last_error = NULL, updated_at = now() WHERE id = $1`,
        [credentialId],
      );
      await ensureIntegrationTool(q, orgId, credential.integration_id, credentialId, credential.name);
      await recordAudit(q, {
        orgId,
        actorUserId: userId,
        action: 'integration.connected',
        resourceType: 'integration_credential',
        resourceId: credentialId,
      });
    });
    return { ok: true, message };
  } catch (error) {
    const message = (error as Error).message;
    await withTenant({ orgId, userId }, async (q) => {
      await q.query(`UPDATE integration_credentials SET status = 'error', last_error = $2, updated_at = now() WHERE id = $1`, [
        credentialId,
        message.slice(0, 500),
      ]);
    });
    return { ok: false, message };
  }
}

/** Creates (or refreshes) the agent tool that exposes a connected integration. */
async function ensureIntegrationTool(
  q: Q,
  orgId: string,
  integrationId: string,
  credentialId: string,
  credentialName: string,
) {
  const connector = CONNECTORS[integrationId];
  if (!connector) return;
  const integration = await q.query<{ name: string }>('SELECT name FROM integrations WHERE id = $1', [integrationId]);
  const integrationName = integration.rows[0]?.name ?? integrationId;
  const operations = connector.operations;
  const primary = operations[0];
  if (!primary) return;

  const suffix = credentialName && credentialName !== 'default' ? `_${credentialName.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}` : '';
  const key = `${integrationId}${suffix}`;
  const schema = operations.length > 1
    ? {
        type: 'object',
        properties: {
          operation: { type: 'string', enum: operations.map((op) => op.key) },
          arguments: { type: 'object', description: 'Arguments for the selected operation' },
        },
        required: ['operation'],
      }
    : primary.schema;

  await q.query(
    `INSERT INTO tools (org_id, key, name, description, category, kind, schema, config, is_system, is_enabled, integration_id)
     VALUES ($1, $2, $3, $4, 'Integrations', 'integration', $5, $6, false, true, $7)
     ON CONFLICT (COALESCE(org_id, '00000000-0000-0000-0000-000000000000'::uuid), key) DO UPDATE
       SET name = EXCLUDED.name, description = EXCLUDED.description, schema = EXCLUDED.schema, config = EXCLUDED.config,
           is_enabled = true, updated_at = now()`,
    [
      orgId,
      key,
      `${integrationName} — ${credentialName || 'default'}`,
      `Connected ${integrationName} integration. ${operations.map((op) => `${op.key}: ${op.description}`).join(' ')}`,
      JSON.stringify(schema),
      JSON.stringify({ credentialId, operations: operations.map((op) => op.key) }),
      integrationId,
    ],
  );
}

export async function deleteCredential(orgId: string, userId: string, credentialId: string) {
  const credential = await loadCredential(orgId, credentialId);
  await withTenant({ orgId, userId }, async (q) => {
    await q.query('DELETE FROM integration_credentials WHERE id = $1', [credentialId]);
    await q.query(
      `DELETE FROM tools WHERE org_id = $1 AND integration_id = $2 AND config->>'credentialId' = $3`,
      [orgId, credential.integration_id, credentialId],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'integration.disconnected',
      resourceType: 'integration_credential',
      resourceId: credentialId,
    });
  });
}

export async function executeIntegrationOperation(
  orgId: string,
  toolConfig: { credentialId: string; operations?: string[] },
  args: Record<string, any>,
): Promise<unknown> {
  const credential = await loadCredential(orgId, toolConfig.credentialId);
  if (credential.status !== 'connected') {
    throw ApiError.badRequest(
      `The ${credential.integration_id} connection is not verified. Re-test it in Tools & Integrations before use.`,
    );
  }
  const connector = CONNECTORS[credential.integration_id];
  if (!connector) throw ApiError.badRequest('This integration is not implemented');
  const operation = args.operation ?? toolConfig.operations?.[0] ?? connector.operations[0]?.key;
  const operationArgs = args.arguments && typeof args.arguments === 'object' ? args.arguments : args;
  if (!connector.operations.some((op) => op.key === operation)) {
    throw ApiError.badRequest(`Unsupported operation ${operation} for ${credential.integration_id}`);
  }
  return connector.execute(credential.credentials, operation, operationArgs);
}

export function integrationOperations(integrationId: string): ConnectorOperation[] {
  return CONNECTORS[integrationId]?.operations ?? [];
}
