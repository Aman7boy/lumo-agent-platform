import { dbQuery, withPlatform } from '../db/index.js';
import { decryptJson, encryptJson, maskSecret } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { assertSafeUrl } from '../lib/ssrf.js';
import { config as appConfig } from '../config.js';

/**
 * Platform Google Workspace OAuth configuration.
 *
 * The platform owner configures ONE Google Cloud OAuth application here. Each
 * workspace then authorizes its own Google account through the existing OAuth
 * framework. The client secret is encrypted with the platform MASTER_KEY and
 * is never returned to the browser.
 *
 * Storage reuses `service_providers` (category 'google_workspace', org_id NULL)
 * so the configuration also appears in the Environment Configuration Manager.
 * Environment variables are used only as a fallback when no database
 * configuration exists; saving configuration never writes or overwrites env
 * variables.
 */

export const GOOGLE_WORKSPACE_CATEGORY = 'google_workspace';
export const GOOGLE_WORKSPACE_ADAPTER = 'google_oauth';

export const GOOGLE_DEFAULTS = {
  authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  apiBaseUrl: 'https://www.googleapis.com',
  sheetsBaseUrl: 'https://sheets.googleapis.com',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  userInfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
};

export const GOOGLE_SCOPES = {
  openid: 'openid',
  email: 'email',
  profile: 'https://www.googleapis.com/auth/userinfo.profile',
  sheets: 'https://www.googleapis.com/auth/spreadsheets',
  drive: 'https://www.googleapis.com/auth/drive',
  driveReadonly: 'https://www.googleapis.com/auth/drive.readonly',
};

export interface GoogleRuntime {
  source: 'database' | 'environment' | 'none';
  rowId: string | null;
  configured: boolean;
  complete: boolean;
  enabled: boolean;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  authorizeUrl: string;
  tokenUrl: string;
  apiBaseUrl: string;
  sheetsBaseUrl: string;
  sheetsApiEnabled: boolean;
  driveApiEnabled: boolean;
  oauthScopes: string[];
  scopes: string[];
  missingFields: { key: string; label: string }[];
  isActive: boolean;
  lastTestStatus: string | null;
  lastTestError: string | null;
  lastTestDetails: Record<string, any> | null;
  lastTestLatencyMs: number | null;
  lastTestedAt: string | null;
  updatedAt: string | null;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === '1' || raw.toLowerCase() === 'true' || raw.toLowerCase() === 'yes';
}

function splitScopes(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean);
  return [];
}

function defaultRedirectUri(): string {
  return `${appConfig.appUrl.replace(/\/+$/, '')}/api/integrations/oauth/callback`;
}

export function sheetsBaseFrom(apiBaseUrl: string): string {
  const clean = (apiBaseUrl || GOOGLE_DEFAULTS.apiBaseUrl).replace(/\/+$/, '');
  // Google Sheets lives on its own host. A custom base URL overrides both.
  if (clean === GOOGLE_DEFAULTS.apiBaseUrl || clean === 'https://www.googleapis.com') {
    return GOOGLE_DEFAULTS.sheetsBaseUrl;
  }
  return clean;
}

export function effectiveGoogleScopes(input: { oauthScopes?: string[]; sheetsApiEnabled: boolean; driveApiEnabled: boolean }): string[] {
  const explicit = (input.oauthScopes ?? []).filter(Boolean);
  const base = explicit.length ? explicit : [GOOGLE_SCOPES.openid, GOOGLE_SCOPES.email];
  const scopes = new Set(base);
  // The API switches control the minimum required permissions. If the owner
  // has supplied explicit scopes, keep those and add the enabled API scopes
  // only when they are not already covered.
  if (input.sheetsApiEnabled && ![...scopes].some((s) => s.includes('/auth/spreadsheets'))) {
    scopes.add(GOOGLE_SCOPES.sheets);
  }
  if (input.driveApiEnabled && ![...scopes].some((s) => s.includes('/auth/drive'))) {
    scopes.add(GOOGLE_SCOPES.drive);
  }
  return [...scopes];
}

function envRuntime(): GoogleRuntime {
  const clientId = (process.env.GOOGLE_CLIENT_ID ?? '').trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET ?? '').trim();
  const hasEnv = Boolean(clientId || clientSecret || process.env.GOOGLE_REDIRECT_URI || process.env.GOOGLE_SHEETS_API_ENABLED);
  const redirectUri = (process.env.GOOGLE_REDIRECT_URI ?? '').trim() || defaultRedirectUri();
  const authorizeUrl = (process.env.GOOGLE_AUTHORIZE_URL ?? '').trim() || GOOGLE_DEFAULTS.authorizeUrl;
  const tokenUrl = (process.env.GOOGLE_TOKEN_URL ?? '').trim() || GOOGLE_DEFAULTS.tokenUrl;
  const apiBaseUrl = (process.env.GOOGLE_API_BASE_URL ?? '').trim().replace(/\/+$/, '') || GOOGLE_DEFAULTS.apiBaseUrl;
  const sheetsApiEnabled = envBool('GOOGLE_SHEETS_API_ENABLED', true);
  const driveApiEnabled = envBool('GOOGLE_DRIVE_API_ENABLED', true);
  const oauthScopes = splitScopes(process.env.GOOGLE_OAUTH_SCOPES);
  const scopes = effectiveGoogleScopes({ oauthScopes, sheetsApiEnabled, driveApiEnabled });
  const missing: { key: string; label: string }[] = [];
  if (!clientId) missing.push({ key: 'clientId', label: 'Google Client ID' });
  if (!clientSecret) missing.push({ key: 'clientSecret', label: 'Google Client Secret' });
  if (!sheetsApiEnabled && !driveApiEnabled) missing.push({ key: 'apis', label: 'At least one Google API (Sheets or Drive) must be enabled' });
  return {
    source: hasEnv ? 'environment' : 'none',
    rowId: null,
    configured: Boolean(clientId && clientSecret),
    complete: missing.length === 0 && Boolean(clientId && clientSecret),
    enabled: true,
    clientId,
    clientSecret,
    redirectUri,
    authorizeUrl,
    tokenUrl,
    apiBaseUrl,
    sheetsBaseUrl: sheetsBaseFrom(apiBaseUrl),
    sheetsApiEnabled,
    driveApiEnabled,
    oauthScopes,
    scopes,
    missingFields: missing,
    isActive: false,
    lastTestStatus: null,
    lastTestError: null,
    lastTestDetails: null,
    lastTestLatencyMs: null,
    lastTestedAt: null,
    updatedAt: null,
  };
}

function runtimeFromRow(row: any): GoogleRuntime {
  const config = (row.config ?? {}) as Record<string, any>;
  const secrets = row.secrets_enc ? decryptJson<Record<string, string>>(row.secrets_enc) : {};
  const clientId = String(config.clientId ?? '').trim();
  const clientSecret = String(secrets.clientSecret ?? '').trim();
  const redirectUri = String(config.redirectUri ?? '').trim() || defaultRedirectUri();
  const authorizeUrl = String(config.authorizeUrl ?? '').trim() || GOOGLE_DEFAULTS.authorizeUrl;
  const tokenUrl = String(config.tokenUrl ?? '').trim() || GOOGLE_DEFAULTS.tokenUrl;
  const apiBaseUrl = (String(config.apiBaseUrl ?? '').trim() || GOOGLE_DEFAULTS.apiBaseUrl).replace(/\/+$/, '');
  const sheetsApiEnabled = config.sheetsApiEnabled !== false;
  const driveApiEnabled = config.driveApiEnabled !== false;
  const oauthScopes = splitScopes(config.oauthScopes);
  const scopes = effectiveGoogleScopes({ oauthScopes, sheetsApiEnabled, driveApiEnabled });
  const missing = validationIssues({
    clientId,
    clientSecret,
    redirectUri,
    authorizeUrl,
    tokenUrl,
    apiBaseUrl,
    sheetsApiEnabled,
    driveApiEnabled,
    scopes,
  });
  return {
    source: 'database',
    rowId: row.id,
    configured: Boolean(clientId && clientSecret),
    complete: missing.length === 0,
    enabled: row.is_enabled !== false,
    clientId,
    clientSecret,
    redirectUri,
    authorizeUrl,
    tokenUrl,
    apiBaseUrl,
    sheetsBaseUrl: sheetsBaseFrom(apiBaseUrl),
    sheetsApiEnabled,
    driveApiEnabled,
    oauthScopes,
    scopes,
    missingFields: missing,
    isActive: Boolean(row.is_active),
    lastTestStatus: row.last_test_status ?? null,
    lastTestError: row.last_test_error ?? null,
    lastTestDetails: row.last_test_details ?? null,
    lastTestLatencyMs: row.last_test_latency_ms ?? null,
    lastTestedAt: row.last_tested_at ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

export interface GoogleConfigInput {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  authorizeUrl: string;
  tokenUrl: string;
  apiBaseUrl: string;
  sheetsApiEnabled: boolean;
  driveApiEnabled: boolean;
  scopes: string[];
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function validationIssues(input: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  authorizeUrl: string;
  tokenUrl: string;
  apiBaseUrl: string;
  sheetsApiEnabled: boolean;
  driveApiEnabled: boolean;
  scopes: string[];
}): { key: string; label: string }[] {
  const issues: { key: string; label: string }[] = [];
  if (!input.clientId.trim()) issues.push({ key: 'clientId', label: 'Google Client ID is required' });
  else if (!/\.apps\.googleusercontent\.com$/i.test(input.clientId.trim())) {
    issues.push({ key: 'clientId', label: 'Google Client ID must end with .apps.googleusercontent.com' });
  }
  if (!input.clientSecret.trim()) issues.push({ key: 'clientSecret', label: 'Google Client Secret is required' });
  if (!input.redirectUri.trim()) issues.push({ key: 'redirectUri', label: 'OAuth Redirect URI is required' });
  else if (!isHttpUrl(input.redirectUri.trim())) issues.push({ key: 'redirectUri', label: 'OAuth Redirect URI must be a valid http(s) URL' });
  if (!isHttpUrl(input.authorizeUrl.trim())) issues.push({ key: 'authorizeUrl', label: 'OAuth Authorization URL must be a valid http(s) URL' });
  if (!isHttpUrl(input.tokenUrl.trim())) issues.push({ key: 'tokenUrl', label: 'OAuth Token URL must be a valid http(s) URL' });
  if (!isHttpUrl(input.apiBaseUrl.trim())) issues.push({ key: 'apiBaseUrl', label: 'Google API Base URL must be a valid http(s) URL' });
  if (!input.sheetsApiEnabled && !input.driveApiEnabled) issues.push({ key: 'apis', label: 'Enable at least one Google API (Sheets or Drive)' });
  if (!input.scopes.length) issues.push({ key: 'oauthScopes', label: 'At least one OAuth scope is required' });
  return issues;
}

/* --------------------------------- cache ---------------------------------- */

let cached: GoogleRuntime | null = null;
let cachedAt = 0;
const CACHE_TTL_MS = 15_000;

async function loadGoogleRow(): Promise<any | null> {
  const rows = await dbQuery<any>(
    `SELECT * FROM service_providers
     WHERE org_id IS NULL AND category = $1
     ORDER BY created_at ASC LIMIT 1`,
    [GOOGLE_WORKSPACE_CATEGORY],
  );
  return rows.rows[0] ?? null;
}

/** Synchronous runtime for OAuth helpers. Requires refreshGoogleRuntime() first. */
export function googleRuntimeSync(): GoogleRuntime {
  return cached ?? envRuntime();
}

export function refreshGoogleRuntimeCache(): GoogleRuntime {
  cachedAt = Date.now();
  return cached ?? envRuntime();
}

/** Loads the platform configuration from the database into the sync cache. */
export async function refreshGoogleRuntime(): Promise<GoogleRuntime> {
  try {
    const row = await loadGoogleRow();
    cached = row ? runtimeFromRow(row) : envRuntime();
  } catch {
    cached = cached ?? envRuntime();
  }
  cachedAt = Date.now();
  return cached;
}

export async function getGoogleRuntime(): Promise<GoogleRuntime> {
  if (!cached || Date.now() - cachedAt > CACHE_TTL_MS) return refreshGoogleRuntime();
  return cached;
}

/** Used by startup so OAuth helpers have values before the first request. */
export async function primeGoogleRuntime(): Promise<void> {
  await refreshGoogleRuntime().catch(() => {});
}

/* ------------------------------- public view ------------------------------- */

export function publicGoogleConfig(runtime: GoogleRuntime) {
  return {
    configured: runtime.configured,
    complete: runtime.complete,
    enabled: runtime.enabled,
    source: runtime.source,
    status: !runtime.enabled
      ? 'disabled'
      : !runtime.configured
        ? 'not_configured'
        : !runtime.complete
          ? 'incomplete'
          : 'ready',
    clientId: runtime.clientId,
    clientSecretSet: Boolean(runtime.clientSecret),
    clientSecretHint: runtime.clientSecret ? maskSecret(runtime.clientSecret) : null,
    redirectUri: runtime.redirectUri,
    authorizeUrl: runtime.authorizeUrl,
    tokenUrl: runtime.tokenUrl,
    apiBaseUrl: runtime.apiBaseUrl,
    sheetsBaseUrl: runtime.sheetsBaseUrl,
    sheetsApiEnabled: runtime.sheetsApiEnabled,
    driveApiEnabled: runtime.driveApiEnabled,
    oauthScopes: runtime.oauthScopes,
    effectiveScopes: runtime.scopes,
    missingFields: runtime.missingFields,
    isActive: runtime.isActive,
    lastTestStatus: runtime.lastTestStatus,
    lastTestError: runtime.lastTestError,
    lastTestDetails: runtime.lastTestDetails,
    lastTestLatencyMs: runtime.lastTestLatencyMs,
    lastTestedAt: runtime.lastTestedAt,
    updatedAt: runtime.updatedAt,
    defaults: {
      redirectUri: defaultRedirectUri(),
      authorizeUrl: GOOGLE_DEFAULTS.authorizeUrl,
      tokenUrl: GOOGLE_DEFAULTS.tokenUrl,
      apiBaseUrl: GOOGLE_DEFAULTS.apiBaseUrl,
    },
    envVars: {
      clientId: 'GOOGLE_CLIENT_ID',
      clientSecret: 'GOOGLE_CLIENT_SECRET',
      redirectUri: 'GOOGLE_REDIRECT_URI',
      sheetsEnabled: 'GOOGLE_SHEETS_API_ENABLED',
      driveEnabled: 'GOOGLE_DRIVE_API_ENABLED',
    },
  };
}

/* --------------------------------- writes ---------------------------------- */

export interface SaveGoogleConfigInput {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  apiBaseUrl?: string;
  sheetsApiEnabled?: boolean;
  driveApiEnabled?: boolean;
  scopes?: string[] | string;
}

export async function saveGoogleConfig(
  actorUserId: string,
  input: SaveGoogleConfigInput,
  options: { replaceCredentials?: boolean; activate?: boolean } = {},
) {
  const existingRow = await loadGoogleRow();
  const existing = existingRow ? runtimeFromRow(existingRow) : envRuntime();
  const clientSecretInput = (input.clientSecret ?? '').trim();
  const clientSecret = clientSecretInput || (options.replaceCredentials ? '' : existing.source === 'database' ? existing.clientSecret : '');
  const next: GoogleConfigInput = {
    clientId: (input.clientId ?? existing.clientId).trim(),
    clientSecret,
    redirectUri: (input.redirectUri ?? existing.redirectUri).trim() || defaultRedirectUri(),
    authorizeUrl: (input.authorizeUrl ?? existing.authorizeUrl).trim() || GOOGLE_DEFAULTS.authorizeUrl,
    tokenUrl: (input.tokenUrl ?? existing.tokenUrl).trim() || GOOGLE_DEFAULTS.tokenUrl,
    apiBaseUrl: (input.apiBaseUrl ?? existing.apiBaseUrl).trim().replace(/\/+$/, '') || GOOGLE_DEFAULTS.apiBaseUrl,
    sheetsApiEnabled: input.sheetsApiEnabled ?? existing.sheetsApiEnabled,
    driveApiEnabled: input.driveApiEnabled ?? existing.driveApiEnabled,
    scopes: splitScopes(input.scopes ?? existing.oauthScopes),
  };
  if (options.replaceCredentials && !clientSecret) {
    throw ApiError.badRequest('Enter the new Google Client Secret to replace the stored credentials');
  }
  // When no explicit scopes are supplied, validate the scopes derived from the
  // enabled APIs (the same list the OAuth flow will request).
  const effectiveScopes = effectiveGoogleScopes({
    oauthScopes: next.scopes,
    sheetsApiEnabled: next.sheetsApiEnabled,
    driveApiEnabled: next.driveApiEnabled,
  });
  const issues = validationIssues({ ...next, scopes: effectiveScopes });
  // Saving a draft is allowed, but activation requires a complete configuration.
  const wantsActive = options.activate !== false && issues.length === 0;
  const secretHints = clientSecret ? { clientSecret: maskSecret(clientSecret) } : {};
  const storedSecrets: Record<string, string> = {};
  if (clientSecretInput || (existing.source === 'database' && existing.clientSecret)) {
    storedSecrets.clientSecret = clientSecret;
  }
  const secretsEnc = Object.keys(storedSecrets).length ? encryptJson(storedSecrets) : null;
  const configPayload = {
    clientId: next.clientId,
    redirectUri: next.redirectUri,
    authorizeUrl: next.authorizeUrl,
    tokenUrl: next.tokenUrl,
    apiBaseUrl: next.apiBaseUrl,
    sheetsApiEnabled: next.sheetsApiEnabled,
    driveApiEnabled: next.driveApiEnabled,
    oauthScopes: next.scopes,
  };
  const changedSensitive =
    !existingRow ||
    existing.clientId !== next.clientId ||
    existing.clientSecret !== next.clientSecret ||
    existing.redirectUri !== next.redirectUri ||
    existing.authorizeUrl !== next.authorizeUrl ||
    existing.tokenUrl !== next.tokenUrl ||
    existing.apiBaseUrl !== next.apiBaseUrl ||
    existing.sheetsApiEnabled !== next.sheetsApiEnabled ||
    existing.driveApiEnabled !== next.driveApiEnabled ||
    JSON.stringify(existing.oauthScopes) !== JSON.stringify(next.scopes);

  const result = await withPlatform(async (q) => {
    if (existingRow) {
      const enabled = existingRow.is_enabled !== false;
      const isActive = wantsActive && enabled;
      await q.query(
        `UPDATE service_providers SET
           description = $2, config = $3, secrets_enc = $4, secret_hints = $5,
           is_enabled = $6, is_active = $7,
           last_test_status = CASE WHEN $8 THEN NULL ELSE last_test_status END,
           last_test_error = CASE WHEN $8 THEN NULL ELSE last_test_error END,
           last_test_details = CASE WHEN $8 THEN NULL ELSE last_test_details END,
           last_test_latency_ms = CASE WHEN $8 THEN NULL ELSE last_test_latency_ms END,
           last_tested_at = CASE WHEN $8 THEN NULL ELSE last_tested_at END,
           updated_by = $9, version = version + 1, updated_at = now()
         WHERE id = $1`,
        [
          existingRow.id,
          'Google OAuth application used by every workspace to connect its own Google account.',
          JSON.stringify(configPayload),
          secretsEnc ?? existingRow.secrets_enc,
          JSON.stringify(secretHints),
          enabled,
          isActive,
          changedSensitive,
          actorUserId,
        ],
      );
      return existingRow.id as string;
    }
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO service_providers
         (org_id, category, name, adapter, description, base_url, config, secrets_enc, secret_hints,
          header_names, header_hints, capabilities, docs_url, is_enabled, is_active, created_by, updated_by)
       VALUES (NULL, $1, 'Google Workspace', $2, $3, NULL, $4, $5, $6, ARRAY[]::text[], '{}'::jsonb,
               ARRAY['oauth2','sheets','drive'], $7, true, $8, $9, $9)
       RETURNING id`,
      [
        GOOGLE_WORKSPACE_CATEGORY,
        GOOGLE_WORKSPACE_ADAPTER,
        'Google OAuth application used by every workspace to connect its own Google account.',
        JSON.stringify(configPayload),
        secretsEnc,
        JSON.stringify(secretHints),
        'https://developers.google.com/identity/protocols/oauth2/web-server',
        wantsActive,
        actorUserId,
      ],
    );
    return rows[0]!.id;
  });

  await withPlatform(async (q) => {
    await recordAudit(q, {
      orgId: null,
      actorUserId,
      action: options.replaceCredentials ? 'google_workspace.credentials_replaced' : 'google_workspace.configuration_saved',
      resourceType: 'service_provider',
      resourceId: result,
      metadata: {
        complete: issues.length === 0,
        sheetsApiEnabled: next.sheetsApiEnabled,
        driveApiEnabled: next.driveApiEnabled,
        changedSensitive,
      },
    });
  });

  const runtime = await refreshGoogleRuntime();
  return { config: publicGoogleConfig(runtime), validationIssues: issues };
}

export async function setGoogleConfigEnabled(actorUserId: string, enabled: boolean) {
  const row = await loadGoogleRow();
  if (!row) throw ApiError.notFound('Google Workspace configuration has not been saved yet');
  const runtime = runtimeFromRow(row);
  if (enabled && !runtime.complete) {
    throw ApiError.badRequest(`Complete the Google configuration before enabling it. Missing: ${runtime.missingFields.map((f) => f.label).join(', ')}`);
  }
  await withPlatform(async (q) => {
    await q.query(
      `UPDATE service_providers SET is_enabled = $2, is_active = $3, updated_by = $4, version = version + 1, updated_at = now() WHERE id = $1`,
      [row.id, enabled, enabled && runtime.complete, actorUserId],
    );
    await recordAudit(q, {
      orgId: null,
      actorUserId,
      action: enabled ? 'google_workspace.enabled' : 'google_workspace.disabled',
      resourceType: 'service_provider',
      resourceId: row.id,
    });
  });
  const refreshed = await refreshGoogleRuntime();
  return publicGoogleConfig(refreshed);
}

/* --------------------------------- testing --------------------------------- */

async function probe(url: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; message: string }> {
  try {
    const target = await assertSafeUrl(url);
    const response = await fetch(target.toString(), {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(12_000),
    });
    return {
      ok: response.status < 500,
      status: response.status,
      message: `HTTP ${response.status}`,
    };
  } catch (error) {
    return { ok: false, status: 0, message: (error as Error).message };
  }
}

export async function testGoogleConfiguration(actorUserId: string, draft?: SaveGoogleConfigInput) {
  const runtime = await refreshGoogleRuntime();
  if (draft && Object.keys(draft).length) {
    // Test unsaved values without persisting them.
    const merged: GoogleConfigInput = {
      clientId: (draft.clientId ?? runtime.clientId).trim(),
      clientSecret: (draft.clientSecret ?? runtime.clientSecret).trim(),
      redirectUri: (draft.redirectUri ?? runtime.redirectUri).trim() || defaultRedirectUri(),
      authorizeUrl: (draft.authorizeUrl ?? runtime.authorizeUrl).trim() || GOOGLE_DEFAULTS.authorizeUrl,
      tokenUrl: (draft.tokenUrl ?? runtime.tokenUrl).trim() || GOOGLE_DEFAULTS.tokenUrl,
      apiBaseUrl: (draft.apiBaseUrl ?? runtime.apiBaseUrl).trim().replace(/\/+$/, '') || GOOGLE_DEFAULTS.apiBaseUrl,
      sheetsApiEnabled: draft.sheetsApiEnabled ?? runtime.sheetsApiEnabled,
      driveApiEnabled: draft.driveApiEnabled ?? runtime.driveApiEnabled,
      scopes: splitScopes(draft.scopes ?? runtime.oauthScopes),
    };
    return runGoogleConfigTest(actorUserId, { ...runtime, ...merged, sheetsBaseUrl: sheetsBaseFrom(merged.apiBaseUrl) }, false);
  }
  return runGoogleConfigTest(actorUserId, runtime, true);
}

async function runGoogleConfigTest(actorUserId: string, runtime: GoogleRuntime, persist: boolean) {
  const started = Date.now();
  const issues = validationIssues(runtime);
  if (issues.length) {
    const message = `Configuration is incomplete: ${issues.map((issue) => issue.label).join('; ')}`;
    if (persist && runtime.rowId) {
      await withPlatform(async (q) => {
        await q.query(
          `UPDATE service_providers SET last_test_status = 'error', last_test_error = $2,
             last_test_details = $3, last_test_latency_ms = NULL, last_tested_at = now(),
             is_active = false, version = version + 1, updated_at = now() WHERE id = $1`,
          [runtime.rowId, message.slice(0, 500), JSON.stringify({ stage: 'validation', issues })],
        );
      });
    }
    return { ok: false, message, details: { stage: 'validation', issues }, latencyMs: 0 };
  }

  // Without a tenant token, the strongest honest test is validating the
  // configuration and checking that Google's OAuth and discovery endpoints are
  // reachable. Live API verification happens on "Test connection" with a
  // connected Google account.
  const probes: Record<string, { url: string; ok: boolean; status: number; message: string }> = {};
  probes.authorize = { url: runtime.authorizeUrl, ...(await probe(runtime.authorizeUrl)) };
  probes.token = { url: runtime.tokenUrl, ...(await probe(runtime.tokenUrl)) };
  if (runtime.sheetsApiEnabled) {
    const sheetsDiscovery = `${runtime.sheetsBaseUrl}/discovery/v1/apis/sheets/v4/rest`;
    probes.sheetsDiscovery = { url: sheetsDiscovery, ...(await probe(sheetsDiscovery)) };
  }
  if (runtime.driveApiEnabled) {
    const driveDiscovery = `${runtime.apiBaseUrl}/discovery/v1/apis/drive/v3/rest`;
    probes.driveDiscovery = { url: driveDiscovery, ...(await probe(driveDiscovery)) };
  }
  const failed = Object.entries(probes).filter(([, value]) => !value.ok);
  const latencyMs = Date.now() - started;
  const ok = failed.length === 0;
  const message = ok
    ? `Configuration valid. Google OAuth endpoint reachable and ${runtime.sheetsApiEnabled ? 'Sheets' : ''}${runtime.sheetsApiEnabled && runtime.driveApiEnabled ? ' + ' : ''}${runtime.driveApiEnabled ? 'Drive' : ''} discovery endpoints reachable. Live API access is verified per connected Google account.`
    : `Google endpoint check failed: ${failed.map(([key, value]) => `${key} (${value.message})`).join('; ')}`;
  const details = {
    stage: 'reachability',
    checks: Object.fromEntries(Object.entries(probes).map(([key, value]) => [key, { ok: value.ok, status: value.status }])),
    note: 'No client secret is returned. Endpoint reachability does not prove the client credentials; connect a Google account to verify live API access.',
  };
  if (persist && runtime.rowId) {
    await withPlatform(async (q) => {
      await q.query(
        `UPDATE service_providers SET last_test_status = $2, last_test_error = $3, last_test_details = $4,
           last_test_latency_ms = $5, last_tested_at = now(),
           is_active = CASE WHEN $2 = 'ok' THEN is_enabled ELSE false END,
           version = version + 1, updated_at = now() WHERE id = $1`,
        [runtime.rowId, ok ? 'ok' : 'error', ok ? null : message.slice(0, 500), JSON.stringify(details), latencyMs],
      );
      await recordAudit(q, {
        orgId: null,
        actorUserId,
        action: 'google_workspace.configuration_tested',
        resourceType: 'service_provider',
        resourceId: runtime.rowId ?? undefined,
        metadata: { ok, latencyMs },
      });
    });
  }
  if (persist) await refreshGoogleRuntime();
  return { ok, message, details, latencyMs };
}

/* ------------------------- runtime helper for OAuth ------------------------- */

/** True when the platform Google OAuth app is complete and enabled. */
export function googleConfiguredSync(): boolean {
  const runtime = googleRuntimeSync();
  return Boolean(runtime.enabled && runtime.complete);
}

export async function googleConfigured(): Promise<boolean> {
  const runtime = await getGoogleRuntime();
  return Boolean(runtime.enabled && runtime.complete);
}

export { defaultRedirectUri };
