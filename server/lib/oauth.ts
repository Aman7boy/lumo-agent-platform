import crypto from 'node:crypto';
import { config } from '../config.js';
import { ApiError } from './errors.js';
import { assertSafeUrl } from './ssrf.js';
import { decryptSecret, encryptSecret } from './crypto.js';
import {
  GOOGLE_DEFAULTS,
  effectiveGoogleScopes,
  googleConfiguredSync,
  googleRuntimeSync,
} from '../services/google-workspace-config.js';

/**
 * Generic OAuth 2.0 authorization-code framework (with PKCE where the provider
 * documents support). Provider applications are configured through server
 * environment variables; nothing is read from the browser.
 *
 * Tokens are encrypted with the platform AES-256-GCM key before they reach the
 * database and are never returned by an API route.
 */

export type OAuthProviderKey = 'google' | 'microsoft' | 'slack' | 'notion' | 'github' | 'hubspot';

interface ProviderDefinition {
  key: OAuthProviderKey;
  label: string;
  authorizeUrl: string | (() => string);
  tokenUrl: string | (() => string);
  supportsPkce: boolean;
  client(): { id: string; secret: string };
  extraAuthParams?: Record<string, string>;
  /** Token endpoints that require HTTP Basic client authentication. */
  basicAuthToken?: boolean;
  /** Non-standard token response shape. */
  parseToken?: (data: any) => OAuthTokenSet | null;
  identity(accessToken: string): Promise<{ id: string; label: string }>;
  revoke?(token: string): Promise<void>;
}

export interface OAuthTokenSet {
  accessToken: string;
  refreshToken: string | null;
  tokenType: string;
  scope: string | null;
  expiresAt: string | null;
}

function envPair(idName: string, secretName: string) {
  return () => ({
    id: (process.env[idName] ?? '').trim(),
    secret: (process.env[secretName] ?? '').trim(),
  });
}

async function getJson(url: string, accessToken: string, headers: Record<string, string> = {}) {
  const target = await assertSafeUrl(url);
  const response = await fetch(target.toString(), {
    headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json', ...headers },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) throw ApiError.upstream(`Provider identity check returned ${response.status}`);
  return data;
}

const PROVIDERS: Record<OAuthProviderKey, ProviderDefinition> = {
  google: {
    key: 'google',
    label: 'Google',
    // Platform Google Workspace configuration (database) wins; environment
    // variables are a read-only fallback. Nothing here writes env vars.
    authorizeUrl: () => googleRuntimeSync().authorizeUrl || GOOGLE_DEFAULTS.authorizeUrl,
    tokenUrl: () => googleRuntimeSync().tokenUrl || GOOGLE_DEFAULTS.tokenUrl,
    supportsPkce: true,
    client: () => {
      const runtime = googleRuntimeSync();
      return { id: runtime.clientId, secret: runtime.clientSecret };
    },
    // `select_account` lets the user pick a different Google account even
    // when another Google account is already signed in in the browser.
    extraAuthParams: { access_type: 'offline', prompt: 'consent select_account', include_granted_scopes: 'true' },
    async identity(accessToken) {
      const base = (googleRuntimeSync().apiBaseUrl || GOOGLE_DEFAULTS.apiBaseUrl).replace(/\/+$/, '');
      const data = await getJson(`${base}/oauth2/v3/userinfo`, accessToken);
      return { id: String(data?.sub ?? ''), label: String(data?.email ?? data?.name ?? 'Google account') };
    },
    async revoke(token) {
      await fetch(`${GOOGLE_DEFAULTS.revokeUrl}?token=${encodeURIComponent(token)}`, { method: 'POST' }).catch(() => {});
    },
  },
  microsoft: {
    key: 'microsoft',
    label: 'Microsoft',
    authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    supportsPkce: true,
    client: envPair('MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET'),
    extraAuthParams: { prompt: 'select_account consent', response_mode: 'query' },
    async identity(accessToken) {
      const data = await getJson('https://graph.microsoft.com/v1.0/me', accessToken);
      return {
        id: String(data?.id ?? data?.userPrincipalName ?? ''),
        label: String(data?.mail ?? data?.userPrincipalName ?? data?.displayName ?? 'Microsoft account'),
      };
    },
  },
  slack: {
    key: 'slack',
    label: 'Slack',
    authorizeUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    supportsPkce: false,
    client: envPair('SLACK_CLIENT_ID', 'SLACK_CLIENT_SECRET'),
    parseToken(data) {
      if (!data?.ok || !data?.access_token) return null;
      return {
        accessToken: String(data.access_token),
        refreshToken: data.refresh_token ?? null,
        tokenType: 'Bearer',
        scope: data.scope ?? null,
        expiresAt: data.expires_in ? new Date(Date.now() + Number(data.expires_in) * 1000).toISOString() : null,
      };
    },
    async identity(accessToken) {
      const data = await getJson('https://slack.com/api/auth.test', accessToken);
      if (!data?.ok) throw ApiError.upstream('Slack rejected the access token');
      return { id: String(data.team_id ?? ''), label: `${data.team ?? 'Slack'} · ${data.user ?? 'bot'}` };
    },
  },
  notion: {
    key: 'notion',
    label: 'Notion',
    authorizeUrl: 'https://api.notion.com/v1/oauth/authorize',
    tokenUrl: 'https://api.notion.com/v1/oauth/token',
    supportsPkce: false,
    basicAuthToken: true,
    client: envPair('NOTION_CLIENT_ID', 'NOTION_CLIENT_SECRET'),
    extraAuthParams: { owner: 'user' },
    async identity(accessToken) {
      const data = await getJson('https://api.notion.com/v1/users/me', accessToken, { 'notion-version': '2022-06-28' });
      return { id: String(data?.bot?.workspace_id ?? data?.id ?? ''), label: String(data?.name ?? 'Notion workspace') };
    },
  },
  github: {
    key: 'github',
    label: 'GitHub',
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    supportsPkce: true,
    client: envPair('GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'),
    async identity(accessToken) {
      const data = await getJson('https://api.github.com/user', accessToken, {
        accept: 'application/vnd.github+json',
        'user-agent': 'integration-center',
      });
      return { id: String(data?.id ?? ''), label: String(data?.login ?? 'GitHub account') };
    },
  },
  hubspot: {
    key: 'hubspot',
    label: 'HubSpot',
    authorizeUrl: 'https://app.hubspot.com/oauth/authorize',
    tokenUrl: 'https://api.hubapi.com/oauth/v1/token',
    supportsPkce: false,
    client: envPair('HUBSPOT_CLIENT_ID', 'HUBSPOT_CLIENT_SECRET'),
    async identity(accessToken) {
      const data = await getJson(`https://api.hubapi.com/oauth/v1/access-tokens/${encodeURIComponent(accessToken)}`, accessToken);
      return { id: String(data?.hub_id ?? data?.user_id ?? ''), label: String(data?.hub_domain ?? 'HubSpot account') };
    },
  },
};

export interface IntegrationOAuthConfig {
  provider: OAuthProviderKey;
  scopes: string[];
  /** Extra authorization parameters required by the integration. */
  extraAuthParams?: Record<string, string>;
}

export const INTEGRATION_OAUTH: Record<string, IntegrationOAuthConfig> = {
  gmail: {
    provider: 'google',
    scopes: ['https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/gmail.readonly', 'openid', 'email'],
  },
  google_drive: {
    provider: 'google',
    scopes: ['https://www.googleapis.com/auth/drive.readonly', 'openid', 'email'],
  },
  google_workspace: {
    provider: 'google',
    // Effective scopes are computed from the platform configuration (Sheets
    // and Drive toggles plus any manual scopes).
    scopes: ['openid', 'email', 'https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/drive'],
  },
  google_sheets: {
    provider: 'google',
    scopes: ['https://www.googleapis.com/auth/spreadsheets', 'openid', 'email'],
  },
  google_calendar: {
    provider: 'google',
    // Least privilege: read the calendar list and read/write events only.
    scopes: ['https://www.googleapis.com/auth/calendar.readonly', 'https://www.googleapis.com/auth/calendar.events', 'openid', 'email'],
  },
  outlook: {
    provider: 'microsoft',
    scopes: ['offline_access', 'User.Read', 'Mail.Send', 'Mail.Read', 'Calendars.ReadWrite'],
  },
  microsoft365: {
    provider: 'microsoft',
    scopes: ['offline_access', 'User.Read', 'Files.ReadWrite.All', 'Calendars.ReadWrite', 'Mail.Send'],
  },
  slack: {
    provider: 'slack',
    scopes: ['chat:write', 'channels:read', 'team:read'],
  },
  notion: { provider: 'notion', scopes: [] },
  github: { provider: 'github', scopes: ['read:user', 'repo'] },
  hubspot: { provider: 'hubspot', scopes: ['oauth', 'crm.objects.contacts.read', 'crm.objects.contacts.write'] },
};

export function oauthProviderFor(integrationId: string): ProviderDefinition | null {
  const entry = INTEGRATION_OAUTH[integrationId];
  return entry ? PROVIDERS[entry.provider] ?? null : null;
}

export function oauthProviderKey(integrationId: string): OAuthProviderKey | null {
  return INTEGRATION_OAUTH[integrationId]?.provider ?? null;
}

export function oauthConfigured(integrationId: string): boolean {
  const provider = oauthProviderFor(integrationId);
  if (!provider) return false;
  if (provider.key === 'google') return googleConfiguredSync();
  const client = provider.client();
  return Boolean(client.id && client.secret);
}

export function oauthClientId(integrationId: string): string | null {
  const provider = oauthProviderFor(integrationId);
  if (!provider) return null;
  return provider.client().id || null;
}

export function oauthRedirectUri(integrationId?: string): string {
  if (integrationId && oauthProviderFor(integrationId)?.key === 'google') {
    const configured = googleRuntimeSync().redirectUri;
    if (configured) return configured;
  }
  return `${config.appUrl.replace(/\/+$/, '')}/api/integrations/oauth/callback`;
}

/** Scopes requested for an integration; Google Workspace follows the platform config. */
export function oauthScopesFor(integrationId: string): string[] {
  const entry = INTEGRATION_OAUTH[integrationId];
  if (!entry) return [];
  if (entry.provider === 'google' && ['google_workspace', 'google_sheets', 'google_drive'].includes(integrationId)) {
    const runtime = googleRuntimeSync();
    return effectiveGoogleScopes({
      oauthScopes: runtime.oauthScopes,
      sheetsApiEnabled: runtime.sheetsApiEnabled,
      driveApiEnabled: runtime.driveApiEnabled,
    });
  }
  return entry.scopes;
}

function providerUrl(value: string | (() => string)): string {
  return typeof value === 'function' ? value() : value;
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function encodeVerifier(verifier: string): string {
  return encryptSecret(verifier);
}

export function decodeVerifier(payload: string | null): string | null {
  if (!payload) return null;
  try {
    return decryptSecret(payload);
  } catch {
    return null;
  }
}

export function buildAuthorizationUrl(input: {
  integrationId: string;
  state: string;
  codeChallenge?: string | null;
}): string {
  const config = INTEGRATION_OAUTH[input.integrationId];
  const provider = oauthProviderFor(input.integrationId);
  if (!config || !provider) throw ApiError.badRequest('This integration does not support OAuth');
  const client = provider.client();
  if (!client.id || !client.secret) {
    throw ApiError.badRequest(
      provider.key === 'google'
        ? 'Google OAuth is not configured on this platform. Ask the platform owner to complete Google Workspace configuration.'
        : `${provider.label} OAuth is not configured on this platform. Set ${provider.key.toUpperCase()}_CLIENT_ID and ${provider.key.toUpperCase()}_CLIENT_SECRET on the server.`,
    );
  }
  const url = new URL(providerUrl(provider.authorizeUrl));
  url.searchParams.set('client_id', client.id);
  url.searchParams.set('redirect_uri', oauthRedirectUri(input.integrationId));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', input.state);
  const scopes = oauthScopesFor(input.integrationId);
  if (scopes.length) url.searchParams.set('scope', scopes.join(' '));
  if (provider.supportsPkce && input.codeChallenge) {
    url.searchParams.set('code_challenge', input.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  for (const [key, value] of Object.entries({ ...(provider.extraAuthParams ?? {}), ...(config.extraAuthParams ?? {}) })) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

function normaliseToken(provider: ProviderDefinition, data: any): OAuthTokenSet {
  if (provider.parseToken) {
    const parsed = provider.parseToken(data);
    if (!parsed) throw ApiError.upstream(`${provider.label} did not return an access token`);
    return parsed;
  }
  if (!data?.access_token) {
    const detail = data?.error_description ?? data?.error ?? 'no access token returned';
    throw ApiError.upstream(`${provider.label} token exchange failed: ${detail}`);
  }
  const expiresIn = Number(data.expires_in ?? 0);
  return {
    accessToken: String(data.access_token),
    refreshToken: data.refresh_token ?? null,
    tokenType: String(data.token_type ?? 'Bearer'),
    scope: data.scope ?? null,
    expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null,
  };
}

async function postForm(url: string, params: Record<string, string>, headers: Record<string, string> = {}) {
  const target = await assertSafeUrl(url);
  const response = await fetch(target.toString(), {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      ...headers,
    },
    body: new URLSearchParams(params).toString(),
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text ? Object.fromEntries(new URLSearchParams(text)) : null;
  }
  return { status: response.status, ok: response.ok, data };
}

export async function exchangeAuthorizationCode(input: {
  integrationId: string;
  code: string;
  codeVerifier?: string | null;
  redirectUri?: string | null;
}): Promise<OAuthTokenSet> {
  const provider = oauthProviderFor(input.integrationId);
  if (!provider) throw ApiError.badRequest('This integration does not support OAuth');
  const client = provider.client();
  const params: Record<string, string> = {
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri || oauthRedirectUri(input.integrationId),
  };
  const headers: Record<string, string> = {};
  if (provider.basicAuthToken) {
    headers.authorization = `Basic ${Buffer.from(`${client.id}:${client.secret}`).toString('base64')}`;
  } else {
    params.client_id = client.id;
    params.client_secret = client.secret;
  }
  if (provider.supportsPkce && input.codeVerifier) params.code_verifier = input.codeVerifier;
  const response = await postForm(providerUrl(provider.tokenUrl), params, headers);
  if (!response.ok) {
    const detail = response.data?.error_description ?? response.data?.error ?? `HTTP ${response.status}`;
    throw ApiError.upstream(`${provider.label} token exchange failed: ${detail}`);
  }
  return normaliseToken(provider, response.data);
}

export async function refreshAccessToken(integrationId: string, refreshToken: string): Promise<OAuthTokenSet> {
  const provider = oauthProviderFor(integrationId);
  if (!provider) throw ApiError.badRequest('This integration does not support OAuth');
  const client = provider.client();
  const params: Record<string, string> = {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  };
  const headers: Record<string, string> = {};
  if (provider.basicAuthToken) {
    headers.authorization = `Basic ${Buffer.from(`${client.id}:${client.secret}`).toString('base64')}`;
  } else {
    params.client_id = client.id;
    params.client_secret = client.secret;
  }
  const response = await postForm(providerUrl(provider.tokenUrl), params, headers);
  if (!response.ok) {
    const detail = response.data?.error_description ?? response.data?.error ?? `HTTP ${response.status}`;
    throw ApiError.upstream(`${provider.label} token refresh failed: ${detail}`);
  }
  return normaliseToken(provider, response.data);
}

export async function fetchOAuthIdentity(integrationId: string, accessToken: string) {
  const provider = oauthProviderFor(integrationId);
  if (!provider) throw ApiError.badRequest('This integration does not support OAuth');
  return provider.identity(accessToken);
}

export async function revokeOAuthToken(integrationId: string, token: string): Promise<void> {
  const provider = oauthProviderFor(integrationId);
  if (!provider?.revoke) return;
  try {
    await provider.revoke(token);
  } catch {
    /* revocation is best effort; the local connection is revoked regardless */
  }
}
