import { dbQuery, withTenant, type Q } from '../db/index.js';
import { decryptJson, encryptJson } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';
import { requestJson } from '../lib/http.js';
import { recordAudit } from '../lib/audit.js';
import { BRAND } from '../../shared/brand.js';
import { OAUTH_CONNECTORS } from './oauth-connectors.js';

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

function customRestHeaders(creds: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  if (creds.auth_header && creds.auth_value) headers[String(creds.auth_header)] = String(creds.auth_value);
  const authType = String(creds.auth_type ?? 'none');
  if (authType === 'bearer' && creds.token) headers.authorization = `Bearer ${creds.token}`;
  if (authType === 'api_key' && creds.api_key) headers[String(creds.api_key_header || 'x-api-key')] = String(creds.api_key);
  if (authType === 'basic' && creds.username) {
    headers.authorization = `Basic ${Buffer.from(`${creds.username}:${creds.password ?? ''}`).toString('base64')}`;
  }
  return headers;
}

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
    const headers = customRestHeaders(creds);
    const response = await requestJson(base, { headers, timeoutMs: 15000 });
    if (response.status >= 500) throw ApiError.upstream(`Endpoint returned ${response.status}`);
    return `Endpoint reachable (HTTP ${response.status}).`;
  },
  async execute(creds, _operation, args) {
    const base = requireField(creds, 'base_url').replace(/\/+$/, '');
    const headers = customRestHeaders(creds);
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

/** Native connector + OAuth connector lookup used by the tool engine. */
export const INTEGRATION_CONNECTORS: Record<string, Connector> = {
  ...CONNECTORS,
  ...OAUTH_CONNECTORS,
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
  const { getCatalog } = await import('./integration-center.js');
  const catalog = await getCatalog(orgId);
  const credentials = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT c.id, c.integration_id, c.name, c.status, c.metadata, c.last_verified_at, c.last_error, c.created_at
       FROM integration_credentials c WHERE c.org_id = $1 AND c.revoked_at IS NULL ORDER BY c.created_at`,
      [orgId],
    );
    return rows;
  });
  return catalog.map((entry) => {
    const connected = credentials.filter((credential: any) => credential.integration_id === entry.id);
    return {
      id: entry.id,
      name: entry.name,
      category: entry.category,
      description: entry.description,
      authType: entry.authType,
      configSchema: entry.configSchema ?? [],
      docsUrl: entry.docsUrl,
      capabilities: entry.capabilities,
      operations: integrationOperations(entry.id).map((op) => ({ key: op.key, name: op.name, description: op.description })),
      configured: entry.configured,
      availability: entry.availability,
      enabled: entry.enabled,
      provider: entry.provider,
      logoUrl: entry.logoUrl,
      authScheme: entry.authScheme,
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
  const { saveCredentialConnection } = await import('./integration-center.js');
  return saveCredentialConnection(orgId, userId, integrationId, name, credentials);
}

export async function loadCredential(orgId: string, credentialId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT id, integration_id, name, credentials_enc, status, metadata, mode, provider, token_expires_at, created_by
       FROM integration_credentials WHERE id = $1 AND org_id = $2`,
      [credentialId, orgId],
    );
    const row = rows[0];
    if (!row) throw ApiError.notFound('Integration connection not found');
    return { ...row, credentials: decryptJson<Record<string, string>>(row.credentials_enc) };
  });
}

export async function testCredential(orgId: string, userId: string, credentialId: string) {
  const { testConnection } = await import('./integration-center.js');
  return testConnection(orgId, userId, credentialId);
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
      JSON.stringify({ operations: operations.map((op) => op.key), integrationId }),
      integrationId,
    ],
  );
}

export async function deleteCredential(orgId: string, userId: string, credentialId: string) {
  const { revokeConnection } = await import('./integration-center.js');
  await revokeConnection(orgId, userId, credentialId);
}

export async function executeNativeOperation(
  orgId: string,
  toolConfig: { credentialId: string; operations?: string[] },
  args: Record<string, any>,
  agentId?: string | null,
): Promise<unknown> {
  // Agent permission is enforced by the Permission Service in the gateway
  // (agent belongs to workspace + agent_integration_permissions enabled).
  // This function only runs the connector on the workspace-owned connection
  // the gateway resolved; it never sees an agent-supplied connection id.

  const credential = await loadCredential(orgId, toolConfig.credentialId);
  if (credential.status !== 'connected') {
    throw new ApiError(409,
      `The ${credential.integration_id} connection is not connected. Re-test it in the Integration Center or ask a workspace admin to reconnect it.`,
      'integration_expired', undefined, 'integration_expired');
  }
  const connector = INTEGRATION_CONNECTORS[credential.integration_id];
  if (!connector) throw ApiError.badRequest('This connection is not implemented');
  let credentials = credential.credentials;
  if ((credential as any).mode === 'oauth2' && credential.integration_id) {
    const { ensureFreshCredentials } = await import('./integration-center.js');
    credentials = await ensureFreshCredentials(orgId, {
      id: credential.id,
      integration_id: credential.integration_id,
      credentials,
      token_expires_at: (credential as any).token_expires_at ?? null,
    });
  }
  const operation = args.operation ?? toolConfig.operations?.[0] ?? connector.operations[0]?.key;
  const operationArgs = args.arguments && typeof args.arguments === 'object' ? args.arguments : args;
  if (!connector.operations.some((op) => op.key === operation)) {
    throw ApiError.badRequest(`Unsupported operation ${operation} for ${credential.integration_id}`);
  }
  const result = await connector.execute(credentials, operation, operationArgs);
  await withTenant({ orgId }, async (q) => {
    await q.query(
      `UPDATE integration_credentials SET last_used_at = now(), last_synced_at = now(), updated_at = now() WHERE id = $1`,
      [toolConfig.credentialId],
    );
  });
  return result;
}

export async function executeIntegrationOperation(
  orgId: string,
  toolConfig: { credentialId?: string; integrationId?: string; operations?: string[]; provider?: string; toolSlug?: string; actionId?: string; version?: string },
  args: Record<string, any>,
  agentId?: string | null,
  userId?: string | null,
): Promise<unknown> {
  try {
    const { executeViaGateway } = await import('./integration-gateway.js');
    const result = await executeViaGateway({
      workspaceId: orgId,
      agentId: agentId ?? null,
      userId: userId ?? null,
      credentialId: toolConfig.credentialId,
      integrationId: toolConfig.integrationId,
      toolSlug: toolConfig.toolSlug,
      operation: typeof args?.operation === 'string' ? args.operation : undefined,
      actionId: toolConfig.actionId,
      args,
      meta: { version: toolConfig.version },
    });
    if (result.ok === false) throw ApiError.upstream(result.error ?? 'Integration execution failed');
    return result.data ?? result;
  } catch (error) {
    // ApiError is the intended, user-safe error. Do not wrap it again.
    if (error instanceof ApiError) throw error;
    throw error;
  }
}

export function integrationOperations(integrationId: string): ConnectorOperation[] {
  return INTEGRATION_CONNECTORS[integrationId]?.operations ?? [];
}
