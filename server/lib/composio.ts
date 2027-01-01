import { ApiError } from './errors.js';
import { logger } from './logger.js';
import { currentComposioSettings, getComposioSettings, type ComposioPlatformSettings } from './composio-settings-store.js';

/**
 * Composio REST API v3.1 client.
 *
 * The version is pinned in one place (docs.composio.dev/reference, v3.1).
 * Only documented endpoints are used:
 *   GET  /toolkits
 *   GET  /tools?toolkit_slug=…&toolkit_versions=latest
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
function permissionHint(status: number, slug: string | undefined, suggestedFix?: string | null): string | null {
  if (status !== 401 && status !== 403) return null;
  if (status === 401) return 'The configured Composio API key was rejected. Check the key in Platform Owner Console → System Settings → Integrations → Composio.';
  if (suggestedFix) {
    return `${suggestedFix} Update the key in Platform Owner Console → System Settings → Integrations → Composio, then retry.`;
  }
  if (slug && /insufficientpermission|permission/i.test(slug)) {
    return 'The configured Composio API key does not have permission for this operation. Use a project key with write permission for auth configs, connected accounts, and webhooks (Composio dashboard → API Keys), then retry.';
  }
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
      const hint = permissionHint(response.status, slug, (body as ComposioErrorBody | null)?.error?.suggested_fix);
      logger.warn('composio request failed', { path, status: response.status, slug: slug ?? null, message, body: text.slice(0, 1000) });
      throw ApiError.upstream(hint ? `${message} ${hint}` : message, { upstreamStatus: response.status, upstreamSlug: slug ?? null });
    }
    return body as T;
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      throw ApiError.upstream(`Composio did not respond within ${TIMEOUT_MS}ms`);
    }
    if (error instanceof ApiError) throw error;
    const cause = error as Error & { cause?: { code?: string; message?: string } };
    const detail = cause.cause?.code ?? cause.cause?.message ?? cause.message;
    throw ApiError.upstream(`Could not reach Composio: ${detail}`);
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
    authSchemes: Array.isArray(raw?.auth_schemes) && raw.auth_schemes.length
      ? raw.auth_schemes.map((scheme: any) => String(scheme?.scheme ?? scheme?.name ?? scheme))
      : Array.isArray(raw?.auth_config_details)
        ? raw.auth_config_details.map((detail: any) => String(detail?.mode ?? '')).filter(Boolean)
        : [],
    toolsCount: raw?.tools_count ?? raw?.meta?.tools_count ?? null,
  };
}

export async function listToolkits(options: { search?: string; category?: string; limit?: number; maxItems?: number } = {}): Promise<ComposioToolkit[]> {
  // `limit` is the API page size, not a total. Follow every next_cursor so the
  // full catalog is returned; a hard maxItems cap stops a broken cursor loop.
  const pageSize = Math.min(Math.max(options.limit ?? 200, 1), 1000);
  const maxItems = Math.min(Math.max(options.maxItems ?? 10_000, 1), 20_000);
  const collected: ComposioToolkit[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 30; page += 1) {
    const data = await request<{ items?: any[]; next_cursor?: string | null }>('/toolkits', {
      query: {
        limit: pageSize,
        sort_by: 'alphabetically',
        ...(options.category ? { category: options.category } : {}),
        ...(options.search ? { search: options.search } : {}),
        ...(cursor ? { cursor } : {}),
      },
    });
    const rawItems = data.items ?? [];
    for (const toolkit of rawItems.map(mapToolkit)) {
      if (!toolkit.slug || seen.has(toolkit.slug)) continue;
      seen.add(toolkit.slug);
      collected.push(toolkit);
    }
    cursor = data.next_cursor ?? undefined;
    if (!cursor || !rawItems.length || collected.length >= maxItems) break;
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
        // v3.1 expects `toolkit_slug` (singular, comma-separated list).
        // `toolkit_slugs` is ignored and returns tools of every toolkit.
        toolkit_slug: toolkitSlug,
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
  toolkitSlug: string | null;
}

function mapAuthConfig(raw: any): ComposioAuthConfig | null {
  if (!raw?.id) return null;
  const status = String(raw?.status ?? 'ENABLED');
  // Only ENABLED auth configs may be used to start a connection.
  if (status.toUpperCase() !== 'ENABLED') return null;
  return {
    id: String(raw.id),
    scheme: String(raw.auth_scheme ?? raw.authScheme ?? raw.scheme ?? ''),
    isComposioManaged: Boolean(raw.is_composio_managed),
    status,
    toolkitSlug: raw?.toolkit?.slug ? String(raw.toolkit.slug) : raw?.toolkit_slug ? String(raw.toolkit_slug) : null,
  };
}

async function authConfigsForToolkit(toolkitSlug: string): Promise<ComposioAuthConfig[]> {
  const data = await request<{ items?: any[] }>('/auth_configs', {
    query: { toolkit_slug: toolkitSlug, limit: 100 },
  });
  return (data.items ?? []).map(mapAuthConfig).filter((item): item is ComposioAuthConfig => item !== null);
}

export async function findAuthConfig(toolkitSlug: string): Promise<ComposioAuthConfig | null> {
  const items = await authConfigsForToolkit(toolkitSlug);
  // Prefer a Composio-managed OAuth config (including CIMD/DCR MCP OAuth),
  // then any OAuth config, then any enabled config.
  const chosen =
    items.find((item) => item.isComposioManaged && item.scheme.toUpperCase().includes('OAUTH')) ??
    items.find((item) => item.scheme.toUpperCase().includes('OAUTH')) ??
    items[0];
  return chosen ?? null;
}

/**
 * Creates a Composio-managed auth config for an OAuth2 toolkit, so a user can
 * click Connect without a manual step in the Composio dashboard.
 */
export async function createManagedAuthConfig(toolkitSlug: string, name: string): Promise<ComposioAuthConfig> {
  const data = await request<any>('/auth_configs', {
    method: 'POST',
    body: {
      toolkit: { slug: toolkitSlug },
      auth_config: { type: 'use_composio_managed_auth', name },
    },
  });
  const mapped = mapAuthConfig(data?.auth_config ?? data);
  if (!mapped) throw ApiError.upstream(`Composio did not return an auth configuration for ${toolkitSlug}`);
  return { ...mapped, toolkitSlug: mapped.toolkitSlug ?? toolkitSlug };
}

/**
 * Creates a custom auth config for a toolkit. Used when the toolkit has no
 * Composio-managed login (for example S2S_OAUTH2 apps whose host and OAuth
 * client are entered by the user on the Composio Connect Link page).
 */
export async function createCustomAuthConfig(
  toolkitSlug: string,
  name: string,
  authScheme: string,
): Promise<ComposioAuthConfig> {
  const data = await request<any>('/auth_configs', {
    method: 'POST',
    body: {
      toolkit: { slug: toolkitSlug },
      auth_config: { type: 'use_custom_auth', name, authScheme },
    },
  });
  const mapped = mapAuthConfig(data?.auth_config ?? data);
  if (!mapped) throw ApiError.upstream(`Composio did not return an auth configuration for ${toolkitSlug}`);
  return {
    ...mapped,
    scheme: mapped.scheme || authScheme,
    toolkitSlug: mapped.toolkitSlug ?? toolkitSlug,
  };
}

export interface ComposioAuthSchemeDetail {
  mode: string;
  /** Fields needed to create the auth config (for example client_id/secret). */
  createRequired: string[];
  /** Fields the user fills on the Connect Link page (for example host/client). */
  initRequired: string[];
}

export interface ComposioToolkitDetail {
  slug: string;
  name: string;
  authSchemes: string[];
  /** Schemes for which Composio can provide the login app. */
  managedSchemes: string[];
  schemeDetails: ComposioAuthSchemeDetail[];
}

function fieldNames(list: any): string[] {
  return Array.isArray(list) ? list.map((field: any) => String(field?.name ?? field)).filter(Boolean) : [];
}

export async function getToolkit(toolkitSlug: string): Promise<ComposioToolkitDetail | null> {
  try {
    const raw = await request<any>(`/toolkits/${encodeURIComponent(toolkitSlug)}`);
    const meta = raw?.meta ?? {};
    const schemeDetails: ComposioAuthSchemeDetail[] = Array.isArray(raw?.auth_config_details)
      ? raw.auth_config_details
          .map((detail: any) => ({
            mode: String(detail?.mode ?? ''),
            createRequired: fieldNames(detail?.fields?.auth_config_creation?.required),
            initRequired: fieldNames(detail?.fields?.connected_account_initiation?.required),
          }))
          .filter((detail: ComposioAuthSchemeDetail) => detail.mode)
      : [];
    const schemes = Array.isArray(raw?.auth_schemes) && raw.auth_schemes.length
      ? raw.auth_schemes.map((scheme: any) => String(scheme?.scheme ?? scheme?.name ?? scheme)).filter(Boolean)
      : schemeDetails.map((detail) => detail.mode);
    const managedSchemes = Array.isArray(raw?.composio_managed_auth_schemes)
      ? raw.composio_managed_auth_schemes.map((scheme: any) => String(scheme)).filter(Boolean)
      : Array.isArray(raw?.composio_managed_auth)
        ? raw.composio_managed_auth.map((managed: any) => String(managed?.mode ?? '')).filter(Boolean)
        : [];
    return {
      slug: String(raw?.slug ?? toolkitSlug),
      name: String(meta?.name ?? raw?.name ?? toolkitSlug),
      authSchemes: schemes,
      managedSchemes,
      schemeDetails,
    };
  } catch (error) {
    if ((error as ApiError).status === 404) return null;
    throw error;
  }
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
  statusReason: string | null;
  toolkitSlug: string;
  authConfigId: string | null;
  /** Deprecated upstream field. Kept for diagnostics only; not used for ownership. */
  userId: string | null;
  alias: string | null;
  accountLabel: string | null;
}

export type ComposioConnectionState = 'pending' | 'connected' | 'failed' | 'expired' | 'revoked' | 'error';

/**
 * Maps a Composio connected-account status to a Lumo credential status.
 * ACTIVE -> connected, INITIALIZING/INITIATED -> pending, FAILED -> failed,
 * EXPIRED -> expired, REVOKED -> revoked, INACTIVE/unknown -> error.
 */
export function mapComposioAccountStatus(status: string | null | undefined): ComposioConnectionState {
  switch (String(status ?? '').toUpperCase()) {
    case 'ACTIVE':
      return 'connected';
    case 'INITIALIZING':
    case 'INITIATED':
      return 'pending';
    case 'FAILED':
      return 'failed';
    case 'EXPIRED':
      return 'expired';
    case 'REVOKED':
      return 'revoked';
    case 'INACTIVE':
    default:
      return 'error';
  }
}

/** Cleans an optional identity value. Composio can return the literal
 *  placeholder "REDACTED" for sensitive fields; never show that to a user. */
function identityValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || /^(redacted|null|undefined|n\/a)$/i.test(trimmed)) return null;
  return trimmed.slice(0, 120);
}

/** Safe display identity from a connected-account response. Reads only
 *  identity fields; never returns or stores OAuth tokens. */
function accountIdentityLabel(raw: any): string | null {
  const data = raw?.data ?? {};
  const params = raw?.params ?? {};
  const ownerPerson = data?.owner?.user?.person ?? {};
  return (
    identityValue(raw?.account_identity?.email) ??
    identityValue(raw?.account_identity?.username) ??
    identityValue(raw?.account_identity?.name) ??
    identityValue(raw?.alias) ??
    identityValue(data?.email) ??
    identityValue(data?.username) ??
    identityValue(ownerPerson?.email) ??
    identityValue(data?.owner?.user?.name) ??
    identityValue(data?.displayName) ??
    identityValue(data?.workspace_name) ??
    identityValue(params?.displayName) ??
    null
  );
}

function mapAccount(raw: any): ComposioConnectedAccount {
  const toolkit = raw?.toolkit ?? {};
  return {
    id: String(raw?.id ?? ''),
    status: String(raw?.status ?? 'INITIALIZING'),
    statusReason: raw?.status_reason ? String(raw.status_reason) : null,
    toolkitSlug: String(toolkit?.slug ?? raw?.toolkit_slug ?? ''),
    authConfigId: raw?.auth_config_id
      ? String(raw.auth_config_id)
      : raw?.auth_config?.id
        ? String(raw.auth_config.id)
        : null,
    userId: raw?.user_id ?? null,
    alias: identityValue(raw?.alias),
    accountLabel: accountIdentityLabel(raw),
  };
}

export async function getConnectedAccount(id: string): Promise<ComposioConnectedAccount> {
  const data = await request<any>(`/connected_accounts/${encodeURIComponent(id)}`);
  return mapAccount(data);
}

export async function waitForComposioAccountActive(
  id: string,
  timeoutMs = 10000,
): Promise<ComposioConnectedAccount> {
  const deadline = Date.now() + timeoutMs;
  let account = await getConnectedAccount(id);
  while (
    (account.status.toUpperCase() === 'INITIALIZING' || account.status.toUpperCase() === 'INITIATED') &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    account = await getConnectedAccount(id);
  }
  return account;
}

/**
 * Lists the accounts owned by one Composio user id using the documented
 * `user_ids` filter. This is the ownership proof used instead of the
 * deprecated per-account `user_id` field.
 */
export async function listConnectedAccounts(userId: string): Promise<ComposioConnectedAccount[]> {
  const data = await request<{ items?: any[] }>('/connected_accounts', {
    query: { user_ids: userId, limit: 100 },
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
  if (!overrides.apiKey && !overrides.baseUrl) {
    // Load the saved platform settings first so the database values win over env.
    await getComposioSettings().catch(() => undefined);
  }
  const settings = currentComposioSettings();
  const apiKey = overrides.apiKey ?? settings.apiKey;
  if (!apiKey) return { ok: false, message: composioMissingKeyMessage(), status: 0 };
  try {
    await request<any>('/toolkits', { query: { limit: 1 }, apiKey, baseUrl: overrides.baseUrl });
  } catch (error) {
    const message = (error as Error).message;
    const status = (error as ApiError).status ?? 502;
    return { ok: false, message, status };
  }
  // A read-only key passes the probe above but cannot create connections, which
  // is the operation the Integration Center needs. Verify write permission with
  // a deliberately invalid auth config: a key with write access gets a 404,
  // while a read-only key gets 403 before the resource is even looked up.
  // Skip this for the local mock server so hermetic tests are not affected.
  const isMock = apiKey === 'mock-composio-key' || /127\.0\.0\.1|localhost/.test(overrides.baseUrl ?? settings.baseUrl ?? '');
  if (!isMock) {
    try {
      await request<any>('/connected_accounts/link', {
        method: 'POST',
        apiKey,
        baseUrl: overrides.baseUrl,
        body: { auth_config_id: 'ac_permission_probe', user_id: 'permission_probe', callback_url: 'https://example.com/probe' },
      });
    } catch (error) {
      const details = (error as ApiError).details as { upstreamStatus?: number } | undefined;
      const status = details?.upstreamStatus ?? (error as ApiError).status ?? 502;
      if (status === 403) {
        return {
          ok: false,
          message:
            'The Composio API key is read-only for connected accounts. It cannot create connections. Replace it with a project key that has connected-accounts write permission (Composio dashboard → API Keys).',
          status: 403,
        };
      }
      // Any other status (404/400) means the key passed the permission check.
    }
    // Creating OAuth and MCP logins needs auth_configs write access. A key
    // without it can still list toolkits and read auth configs, so check it
    // with an invalid toolkit slug that cannot create anything.
    try {
      await request<any>('/auth_configs', {
        method: 'POST',
        apiKey,
        baseUrl: overrides.baseUrl,
        body: {
          toolkit: { slug: '__lumo_permission_probe__' },
          auth_config: { type: 'use_custom_auth', name: 'Lumo permission probe', authScheme: 'API_KEY' },
        },
      });
    } catch (error) {
      const details = (error as ApiError).details as { upstreamStatus?: number } | undefined;
      const status = details?.upstreamStatus ?? (error as ApiError).status ?? 502;
      if (status === 403) {
        return {
          ok: false,
          message:
            'The Composio API key is read-only for auth configs. It cannot set up OAuth or MCP logins for apps. Replace it with a project key that has auth_configs write permission (or full access) in the Composio dashboard.',
          status: 403,
        };
      }
      // Any other status (404/400) means the key passed the permission check.
    }
  }
  return { ok: true, message: 'Composio API key accepted; toolkit listing, login setup, and connection creation are allowed.', status: 200 };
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
