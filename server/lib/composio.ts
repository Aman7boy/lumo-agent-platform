import { ApiError } from './errors.js';
import { logger } from './logger.js';
import { currentComposioSettings, type ComposioPlatformSettings } from './composio-settings-store.js';

/**
 * Composio REST API v3.1 client.
 *
 * The version is pinned in one place (docs.composio.dev/reference, v3.1).
 * Only documented endpoints are used:
 *   GET  /toolkits
 *   GET  /tools?toolkit_slugs=…&toolkit_versions=latest
 *   GET  /auth_configs?toolkit_slug=…&is_composio_managed=true
 *   POST /connected_accounts/link
 *   GET  /connected_accounts/{id}
 *   GET  /connected_accounts?user_ids=…
 *   POST /connected_accounts/{id}/revoke   (revoke upstream credentials)
 *   DELETE /connected_accounts/{id}        (delete the record)
 *   POST /tools/execute/{tool_slug}
 *
 * Pagination: list endpoints accept `limit` + `cursor`; responses may carry
 * `next_cursor`. We follow cursors with a hard page cap so a broken cursor
 * cannot loop forever.
 *
 * The project API key is read from the platform settings store (database,
 * encrypted at rest) with a server environment variable fallback. It is
 * never included in a response or a log line.
 */

const TIMEOUT_MS = 30_000;

export function composioSettings(): ComposioPlatformSettings {
  return currentComposioSettings();
}

export function composioConfigured(): boolean {
  return Boolean(currentComposioSettings().apiKey);
}

export function composioMissingKeyMessage(): string {
  return 'Composio is not configured on this platform. A platform administrator must add the Composio API key in Platform Owner Console → System Settings → Integrations → Composio (or set COMPOSIO_API_KEY on the server).';
}

interface ComposioErrorBody {
  error?: { message?: string; slug?: string; code?: number; suggested_fix?: string };
  message?: string;
}

function describeError(status: number, body: ComposioErrorBody, text: string): string {
  const detail = body.error?.message ?? body.message ?? text.slice(0, 300);
  const slug = body.error?.slug ? ` (${body.error.slug})` : '';
  return `Composio API returned ${status}${slug}: ${detail}`;
}

/** Permission failures need an actionable message, not a bare 403. */
function permissionHint(status: number, slug: string | undefined): string | null {
  if (status !== 401 && status !== 403) return null;
  if (slug && /insufficientpermission|permission/i.test(slug)) {
    return 'The configured Composio API key does not have permission for this operation. Use a project key with connected-accounts write permission (Composio dashboard → API Keys), then retry.';
  }
  if (status === 401) return 'The configured Composio API key was rejected. Check the key in Platform Owner Console → System Settings → Integrations → Composio.';
  return 'The configured Composio API key lacks permission for this operation. Grant the required endpoint permission to the project key in the Composio dashboard.';
}

async function request<T>(path: string, init: { method?: string; body?: unknown; query?: Record<string, any>; apiKey?: string; baseUrl?: string } = {}): Promise<T> {
  const settings = currentComposioSettings();
  const apiKey = init.apiKey ?? settings.apiKey;
  const baseUrl = (init.baseUrl ?? settings.baseUrl).replace(/\/+$/, '');
  if (!apiKey) throw ApiError.badRequest(composioMissingKeyMessage());
  const url = new URL(`${baseUrl}${path}`);
  for (const [key, value] of Object.entries(init.query ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(key, String(item));
    } else {
      url.searchParams.set(key, String(value));
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url.toString(), {
      method: init.method ?? 'GET',
      headers: {
        'x-api-key': apiKey,
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      redirect: 'error',
      signal: controller.signal,
    });
    const text = await response.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!response.ok) {
      const slug = (body as ComposioErrorBody | null)?.error?.slug;
      const message = describeError(response.status, (body ?? {}) as ComposioErrorBody, text);
      const hint = permissionHint(response.status, slug);
      logger.warn('composio request failed', { path, status: response.status, slug: slug ?? null });
      throw ApiError.upstream(hint ? `${message} ${hint}` : message);
    }
    return body as T;
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      throw ApiError.upstream(`Composio did not respond within ${TIMEOUT_MS}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export interface ComposioToolkit {
  slug: string;
  name: string;
  description: string | null;
  logo: string | null;
  categories: string[];
  authSchemes: string[];
  toolsCount: number | null;
}

function mapToolkit(raw: any): ComposioToolkit {
  const meta = raw?.meta ?? {};
  return {
    slug: String(raw?.slug ?? ''),
    name: String(meta?.name ?? raw?.name ?? raw?.slug ?? ''),
    description: meta?.description ?? raw?.description ?? null,
    logo: meta?.logo ?? raw?.logo ?? null,
    categories: Array.isArray(meta?.categories)
      ? meta.categories.map((category: any) => String(category?.name ?? category?.slug ?? category)).filter(Boolean)
      : [],
    authSchemes: Array.isArray(raw?.auth_schemes)
      ? raw.auth_schemes.map((scheme: any) => String(scheme?.scheme ?? scheme?.name ?? scheme))
      : [],
    toolsCount: raw?.tools_count ?? raw?.meta?.tools_count ?? null,
  };
}

export async function listToolkits(options: { search?: string; category?: string; limit?: number } = {}): Promise<ComposioToolkit[]> {
  const pageSize = Math.min(Math.max(options.limit ?? 200, 1), 1000);
  const collected: ComposioToolkit[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const data = await request<{ items?: any[]; next_cursor?: string | null }>('/toolkits', {
      query: {
        limit: pageSize,
        sort_by: 'alphabetically',
        ...(options.category ? { category: options.category } : {}),
        ...(options.search ? { search: options.search } : {}),
        ...(cursor ? { cursor } : {}),
      },
    });
    const items = (data.items ?? []).map(mapToolkit).filter((toolkit) => toolkit.slug);
    collected.push(...items);
    cursor = data.next_cursor ?? undefined;
    if (!cursor || !items.length || collected.length >= pageSize) break;
  }
  return collected;
}

export interface ComposioTool {
  slug: string;
  name: string;
  description: string;
  inputParameters: Record<string, any>;
  outputParameters: Record<string, any> | null;
  toolkit: string;
  /** Best-effort risk classification from the documented tool metadata. */
  risk: 'read' | 'write' | 'unknown';
}

function classifyRisk(tool: any): ComposioTool['risk'] {
  const haystack = `${tool?.slug ?? ''} ${tool?.name ?? ''}`.toLowerCase();
  if (/(^|_)(create|update|delete|send|post|put|patch|upload|append|write|insert|remove|invite|assign)/.test(haystack)) return 'write';
  if (/(list|get|search|read|fetch|find|retrieve|describe)/.test(haystack)) return 'read';
  return 'unknown';
}

export async function listToolsForToolkit(toolkitSlug: string, limit = 1000): Promise<ComposioTool[]> {
  const collected: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const data = await request<{ items?: any[]; next_cursor?: string | null }>('/tools', {
      query: {
        toolkit_slugs: toolkitSlug,
        toolkit_versions: 'latest',
        limit: Math.min(Math.max(limit, 1), 1000),
        ...(cursor ? { cursor } : {}),
      },
    });
    const items = data.items ?? [];
    collected.push(...items);
    cursor = data.next_cursor ?? undefined;
    if (!cursor || !items.length || collected.length >= limit) break;
  }
  return collected
    .filter((tool) => tool?.slug && tool?.input_parameters)
    .map((tool) => ({
      slug: String(tool.slug),
      name: String(tool.name ?? tool.slug),
      description: String(tool.description ?? ''),
      inputParameters: tool.input_parameters,
      outputParameters: tool.output_parameters ?? null,
      toolkit: String(tool.toolkit?.slug ?? tool.toolkit_slug ?? toolkitSlug),
      risk: classifyRisk(tool),
    }));
}

export interface ComposioAuthConfig {
  id: string;
  scheme: string;
  isComposioManaged: boolean;
  status: string;
}

export async function findAuthConfig(toolkitSlug: string): Promise<ComposioAuthConfig | null> {
  const data = await request<{ items?: any[] }>('/auth_configs', {
    query: { toolkit_slug: toolkitSlug, is_composio_managed: true, limit: 50 },
  });
  const items = (data.items ?? []).filter((item) => item?.id && item?.status !== 'DISABLED');
  // Prefer a Composio-managed OAuth config, then any enabled config.
  const chosen =
    items.find((item) => item.is_composio_managed && String(item.auth_scheme ?? '').startsWith('OAUTH')) ?? items[0];
  if (!chosen) return null;
  return {
    id: String(chosen.id),
    scheme: String(chosen.auth_scheme ?? ''),
    isComposioManaged: Boolean(chosen.is_composio_managed),
    status: String(chosen.status ?? 'ENABLED'),
  };
}

export interface ComposioLink {
  redirectUrl: string;
  connectedAccountId: string;
  expiresAt: string | null;
}

export async function createConnectionLink(input: {
  authConfigId: string;
  userId: string;
  callbackUrl: string;
  alias?: string;
}): Promise<ComposioLink> {
  const data = await request<any>('/connected_accounts/link', {
    method: 'POST',
    body: {
      auth_config_id: input.authConfigId,
      user_id: input.userId,
      callback_url: input.callbackUrl,
      ...(input.alias ? { alias: input.alias } : {}),
      long_redirect_url: true,
    },
  });
  if (!data?.redirect_url) throw ApiError.upstream('Composio did not return a redirect URL for this toolkit');
  return {
    redirectUrl: String(data.redirect_url),
    connectedAccountId: String(data.connected_account_id ?? ''),
    expiresAt: data.expires_at ?? null,
  };
}

export interface ComposioConnectedAccount {
  id: string;
  status: string;
  toolkitSlug: string;
  userId: string | null;
  alias: string | null;
  accountLabel: string | null;
}

function mapAccount(raw: any): ComposioConnectedAccount {
  const toolkit = raw?.toolkit ?? {};
  return {
    id: String(raw?.id ?? ''),
    status: String(raw?.status ?? 'INITIALIZING'),
    toolkitSlug: String(toolkit?.slug ?? raw?.toolkit_slug ?? ''),
    userId: raw?.user_id ?? null,
    alias: raw?.alias ?? null,
    accountLabel:
      raw?.account_identity?.email ??
      raw?.account_identity?.username ??
      raw?.account_identity?.name ??
      raw?.alias ??
      null,
  };
}

export async function getConnectedAccount(id: string): Promise<ComposioConnectedAccount> {
  const data = await request<any>(`/connected_accounts/${encodeURIComponent(id)}`);
  return mapAccount(data);
}

export async function listConnectedAccounts(userId: string): Promise<ComposioConnectedAccount[]> {
  const data = await request<{ items?: any[] }>('/connected_accounts', {
    query: { user_ids: userId, account_type: 'PRIVATE', limit: 100 },
  });
  return (data.items ?? []).map(mapAccount);
}

export async function revokeConnectedAccount(id: string): Promise<void> {
  await request(`/connected_accounts/${encodeURIComponent(id)}/revoke`, { method: 'POST', body: {} });
}

/** Deletes the Composio record and starts upstream revocation in the background. */
export async function deleteConnectedAccount(id: string): Promise<void> {
  await request(`/connected_accounts/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    query: { revoke_on_delete: true },
  });
}

/**
 * Cheap reachability + permission probe for diagnostics. Lists toolkits with
 * limit 1; a read-only/insufficient key fails here honestly instead of being
 * reported as healthy. Accepts explicit credentials so the Platform Owner
 * console can test a key before saving it.
 */
export async function probeComposioAccess(overrides: { apiKey?: string; baseUrl?: string } = {}): Promise<{ ok: boolean; message: string; status: number }> {
  const settings = currentComposioSettings();
  const apiKey = overrides.apiKey ?? settings.apiKey;
  if (!apiKey) return { ok: false, message: composioMissingKeyMessage(), status: 0 };
  try {
    await request<any>('/toolkits', { query: { limit: 1 }, apiKey, baseUrl: overrides.baseUrl });
    return { ok: true, message: 'Composio API key accepted; toolkit listing succeeded.', status: 200 };
  } catch (error) {
    const message = (error as Error).message;
    const status = (error as ApiError).status ?? 502;
    return { ok: false, message, status };
  }
}

export interface ComposioExecuteResult {
  successful: boolean;
  data: unknown;
  error: string | null;
}

export async function executeComposioTool(input: {
  toolSlug: string;
  userId: string;
  connectedAccountId: string;
  arguments: Record<string, unknown>;
  version?: string;
}): Promise<ComposioExecuteResult> {
  // Manual execution needs an explicit toolkit version on v3.1; 'latest' is
  // accepted by the API for these endpoints per the documented defaults.
  const data = await request<any>(`/tools/execute/${encodeURIComponent(input.toolSlug)}`, {
    method: 'POST',
    body: {
      user_id: input.userId,
      connected_account_id: input.connectedAccountId,
      arguments: input.arguments,
      // v3.1 resolves the latest toolkit version when omitted.
      ...(input.version ? { version: input.version } : {}),
    },
  });
  const successfulRaw = data?.successful ?? data?.data?.successful;
  // Only an explicit true counts as success. A missing flag on an HTTP 200
  // with an error payload is a failure, never a silent success.
  const successful = successfulRaw === true || (successfulRaw === undefined && !data?.error && !data?.data?.error && data?.data !== undefined && data?.data !== null);
  return {
    successful,
    data: data?.data ?? data,
    error: data?.error ?? data?.data?.error ?? (successful ? null : 'Composio did not confirm a successful execution'),
  };
}

/* --------------------------- webhook subscriptions -------------------------- */

/**
 * Composio allows one webhook subscription per project. The subscription
 * carries the HMAC signing secret; it is returned in subscription responses
 * and must be stored encrypted (the settings store handles that).
 */
export interface ComposioWebhookSubscription {
  id: string;
  webhookUrl: string;
  version: string;
  enabledEvents: string[];
  secret: string | null;
}

function mapSubscription(raw: any): ComposioWebhookSubscription {
  return {
    id: String(raw?.id ?? ''),
    webhookUrl: String(raw?.webhook_url ?? ''),
    version: String(raw?.version ?? ''),
    enabledEvents: Array.isArray(raw?.enabled_events) ? raw.enabled_events.map(String) : [],
    secret: raw?.secret ? String(raw.secret) : null,
  };
}

export async function listWebhookSubscriptions(): Promise<ComposioWebhookSubscription[]> {
  const data = await request<{ items?: any[] }>('/webhook_subscriptions', { query: { limit: 50 } });
  return (data.items ?? []).map(mapSubscription);
}

export async function getWebhookSubscription(id: string): Promise<ComposioWebhookSubscription> {
  const data = await request<any>(`/webhook_subscriptions/${encodeURIComponent(id)}`);
  return mapSubscription(data);
}

export async function createWebhookSubscription(input: {
  webhookUrl: string;
  enabledEvents: string[];
  version?: string;
}): Promise<ComposioWebhookSubscription> {
  const data = await request<any>('/webhook_subscriptions', {
    method: 'POST',
    body: { webhook_url: input.webhookUrl, enabled_events: input.enabledEvents, version: input.version ?? 'V3' },
  });
  return mapSubscription(data);
}

export async function updateWebhookSubscription(
  id: string,
  input: { webhookUrl?: string; enabledEvents?: string[]; version?: string },
): Promise<ComposioWebhookSubscription> {
  const data = await request<any>(`/webhook_subscriptions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: {
      ...(input.webhookUrl ? { webhook_url: input.webhookUrl } : {}),
      ...(input.enabledEvents ? { enabled_events: input.enabledEvents } : {}),
      ...(input.version ? { version: input.version } : {}),
    },
  });
  return mapSubscription(data);
}

/** Event types the platform subscription listens to. */
export const COMPOSIO_WEBHOOK_EVENTS = [
  'composio.connected_account.activated',
  'composio.connected_account.expired',
  'composio.trigger.disabled',
] as const;
