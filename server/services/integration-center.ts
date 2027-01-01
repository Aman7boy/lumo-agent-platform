import { randomBytes } from 'node:crypto';
import { dbQuery, withTenant, type Q } from '../db/index.js';
import { decryptJson, encryptJson, randomId, sha256 } from '../lib/crypto.js';
import { config } from '../config.js';
import { ApiError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { recordAudit } from '../lib/audit.js';
import { safeFetch } from '../lib/ssrf.js';
import {
  composioConfigured,
  composioMissingKeyMessage,
  createConnectionLink,
  createCustomAuthConfig,
  createManagedAuthConfig,
  executeComposioTool,
  findAuthConfig,
  getConnectedAccount,
  waitForComposioAccountActive,
  getToolkit,
  listConnectedAccounts,
  listToolkits,
  listToolsForToolkit,
  mapComposioAccountStatus,
  revokeConnectedAccount,
  deleteConnectedAccount,
  probeComposioAccess,
  type ComposioTool,
} from '../lib/composio.js';
import {
  INTEGRATION_OAUTH,
  buildAuthorizationUrl,
  createPkcePair,
  decodeVerifier,
  encodeVerifier,
  exchangeAuthorizationCode,
  fetchOAuthIdentity,
  oauthConfigured,
  oauthProviderKey,
  oauthRedirectUri,
  oauthScopesFor,
  refreshAccessToken,
  revokeOAuthToken,
} from '../lib/oauth.js';
import { refreshGoogleRuntime } from './google-workspace-config.js';
import { googleOperations, googleToolKey } from './google-connectors.js';
import { CONNECTORS } from './integrations.js';
import { OAUTH_CONNECTORS, type ConnectorOperation } from './oauth-connectors.js';

/**
 * Integration Center service. Tenant data always goes through withTenant() so
 * PostgreSQL RLS scopes every query to the calling organization. The platform
 * catalog (`integrations`) is reference data written only by privileged code.
 */

export interface CatalogEntry {
  id: string;
  name: string;
  category: string;
  description: string;
  provider: 'native' | 'composio';
  authType: string;
  authScheme: string | null;
  logoUrl: string | null;
  docsUrl: string | null;
  capabilities: string[];
  toolkitSlug: string | null;
  supported: boolean;
  requiresCredentials: boolean;
  unavailableReason: string | null;
  /** Truthful availability state for the UI. */
  availability: 'available' | 'configuration_required' | 'not_configured' | 'disabled' | 'unavailable';
  connections: number;
  configured: boolean;
  enabled: boolean;
  scopeCount: number;
  operations: number;
  configSchema: any[];
  connectionScope: ConnectionScope;
  tokenExpiresAt: string | null;
}

const COMPOSIO_CACHE_TTL = 5 * 60_000;
const composioToolkitCache = new Map<string, { at: number; toolkits: Awaited<ReturnType<typeof listToolkits>> }>();
const composioToolCache = new Map<string, { at: number; tools: ComposioTool[] }>();

interface ComposioOwnershipMetadata {
  ownership?: 'personal' | 'org_member' | 'org_workspace';
  composioUserId?: string;
  userId?: string;
  memberId?: string;
  toolkitSlug?: string;
}

interface CredentialMetadata {
  toolkit?: string;
  ownership?: ComposioOwnershipMetadata;
  /** SHA-256 of the one-time callback state for a pending Composio link. */
  callbackStateHash?: string;
  [key: string]: unknown;
}

/**
 * `metadata` is a jsonb column: pg returns an object (or null). One code path
 * historically passed it to JSON.parse() and crashed every Composio
 * callback/execution. Always parse through here.
 */
export function parseMetadata(raw: unknown): CredentialMetadata {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as CredentialMetadata) : {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' ? (raw as CredentialMetadata) : {};
}

export type ConnectionScope = 'personal' | 'org_member' | 'org_workspace';

/** `personal` and `org_member` connections are owned and used by one Lumo user. */
export function isUserScopedConnectionScope(scope: ConnectionScope): boolean {
  return scope === 'personal' || scope === 'org_member';
}

export function connectionScopeOf(metadata: CredentialMetadata): ConnectionScope {
  const ownership = (metadata.ownership as ComposioOwnershipMetadata | undefined)?.ownership;
  if (ownership === 'personal' || ownership === 'org_member' || ownership === 'org_workspace') return ownership;
  const stored = metadata.connectionScope as string | undefined;
  return stored === 'personal' || stored === 'org_member' || stored === 'org_workspace' ? stored : 'org_workspace';
}

async function composioToolkits() {
  if (!composioConfigured()) return [];
  const cached = composioToolkitCache.get('all');
  if (cached && Date.now() - cached.at < COMPOSIO_CACHE_TTL) return cached.toolkits;
  const toolkits = await listToolkits({ limit: 1000 });
  composioToolkitCache.set('all', { at: Date.now(), toolkits });
  return toolkits;
}

export async function composioToolsFor(toolkitSlug: string): Promise<ComposioTool[]> {
  const cached = composioToolCache.get(toolkitSlug);
  if (cached && Date.now() - cached.at < COMPOSIO_CACHE_TTL) return cached.tools;
  const tools = await listToolsForToolkit(toolkitSlug);
  composioToolCache.set(toolkitSlug, { at: Date.now(), tools });
  return tools;
}

function operationsFor(integrationId: string): ConnectorOperation[] {
  return CONNECTORS[integrationId]?.operations ?? OAUTH_CONNECTORS[integrationId]?.operations ?? [];
}

/**
 * Capability labels shown on cards must come from implemented operations,
 * never from the seed `capabilities` column, which historically overclaimed
 * (e.g. Drive `download_file`, Gmail `read_email`).
 */
function implementedCapabilities(integrationId: string): string[] {
  return operationsFor(integrationId).map((operation) => operation.key);
}

function availabilityFor(input: {
  supported: boolean;
  configured: boolean;
  enabledGlobally: boolean;
  oauth: boolean;
}): CatalogEntry['availability'] {
  if (!input.enabledGlobally) return 'disabled';
  if (!input.supported) return 'unavailable';
  if (!input.configured) return input.oauth ? 'configuration_required' : 'not_configured';
  return 'available';
}

function mapCatalogRow(row: any, counts: Map<string, number>): CatalogEntry {
  const oauth = Boolean(INTEGRATION_OAUTH[row.id]);
  const nativeConnector = Boolean(CONNECTORS[row.id]);
  const oauthConnector = Boolean(OAUTH_CONNECTORS[row.id]);
  // A saved Composio toolkit row is a real connector: its login lives in
  // Composio, not in a local connector. Without this flag the row looked
  // 'unavailable' and the Connect button was disabled.
  const isComposio = row.provider === 'composio' && Boolean(row.toolkit_slug);
  const supported = nativeConnector || oauthConnector || isComposio;
  const configured = isComposio ? composioConfigured() : oauth ? oauthConfigured(row.id) : supported;
  const enabledGlobally = row.enabled_globally !== false;
  const availability = availabilityFor({ supported, configured, enabledGlobally, oauth });
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    description: row.description,
    provider: (row.provider ?? 'native') as 'native' | 'composio',
    authType: row.auth_type,
    authScheme: row.auth_scheme ?? (oauth ? 'oauth2' : null),
    logoUrl: row.logo_url ?? null,
    docsUrl: row.docs_url ?? null,
    capabilities: implementedCapabilities(row.id),
    toolkitSlug: row.toolkit_slug ?? null,
    supported,
    requiresCredentials: !oauth,
    availability,
    unavailableReason: availability === 'disabled'
      ? 'This integration is disabled by the platform owner.'
      : availability === 'unavailable'
        ? 'This connector is catalogued but no implementation is available yet.'
        : isComposio && !configured
          ? composioMissingKeyMessage()
          : oauth && !configured
            ? 'OAuth credentials are not configured for this provider on the server.'
            : null,
    connections: counts.get(row.id) ?? 0,
    configured: configured && enabledGlobally,
    enabled: enabledGlobally,
    scopeCount: INTEGRATION_OAUTH[row.id]?.scopes.length ?? 0,
    operations: operationsFor(row.id).length,
    configSchema: oauth ? [] : (row.config_schema ?? []),
    connectionScope: 'org_workspace',
    tokenExpiresAt: null,
  };
}

let lastComposioCatalogError: string | null = null;

export function composioCatalogHealth(): { ok: boolean; message: string | null } {
  return { ok: !lastComposioCatalogError, message: lastComposioCatalogError };
}

export async function getCatalog(orgId: string, options: { search?: string; category?: string } = {}) {
  await refreshGoogleRuntime();
  const rows = (await dbQuery<any>('SELECT * FROM integrations ORDER BY sort_order, name')).rows;
  const counts = new Map<string, number>();
  await withTenant({ orgId }, async (q) => {
    const { rows: grouped } = await q.query<{ integration_id: string; count: number }>(
      `SELECT integration_id, COUNT(*)::int AS count FROM integration_credentials
       WHERE org_id = $1 AND revoked_at IS NULL AND status = 'connected' GROUP BY integration_id`,
      [orgId],
    );
    for (const row of grouped) counts.set(row.integration_id, Number(row.count));
  });

  let composioEntries: CatalogEntry[] = [];
  if (composioConfigured()) {
    try {
      const toolkits = await composioToolkits();
      lastComposioCatalogError = null;
      composioEntries = toolkits.map((toolkit) => ({
        id: `composio_${toolkit.slug}`,
        name: toolkit.name || toolkit.slug,
        category: toolkit.categories[0] ?? 'Automation',
        description: toolkit.description ?? `Composio toolkit: ${toolkit.slug}`,
        provider: 'composio' as const,
        authType: toolkit.authSchemes.some((scheme) => scheme.includes('OAUTH')) ? 'oauth2' : 'api_key',
        authScheme: toolkit.authSchemes[0] ?? null,
        logoUrl: toolkit.logo,
        docsUrl: null,
        capabilities: [],
        toolkitSlug: toolkit.slug,
        supported: true,
        requiresCredentials: false,
        availability: 'available' as const,
        unavailableReason: null,
        connections: counts.get(`composio_${toolkit.slug}`) ?? 0,
        configured: true,
        enabled: true,
        scopeCount: 0,
        operations: toolkit.toolsCount ?? 0,
        configSchema: [],
        connectionScope: 'org_workspace' as ConnectionScope,
        tokenExpiresAt: null,
      }));
    } catch (error) {
      lastComposioCatalogError = (error as Error).message.slice(0, 300);
    }
  } else {
    lastComposioCatalogError = null;
  }

  // Live Composio toolkits win over legacy `composio_*` catalog rows so a
  // saved row never shadows the live toolkit as 'unavailable'. The row stays
  // in the list (no app is hidden), and a platform-owner disable still wins.
  const liveById = new Map(composioEntries.map((entry) => [entry.id, entry]));
  const entries = rows.map((row) => {
    const live = liveById.get(row.id);
    if (!live) return mapCatalogRow(row, counts);
    if (row.enabled_globally === false) {
      return {
        ...live,
        configured: false,
        availability: 'disabled' as const,
        unavailableReason: 'This integration is disabled by the platform owner.',
      };
    }
    return live;
  });

  const seen = new Set(entries.map((entry) => entry.id));
  const merged = [...entries, ...composioEntries.filter((entry) => !seen.has(entry.id))];
  const search = options.search?.trim().toLowerCase();
  return merged.filter((entry) => {
    if (options.category && entry.category.toLowerCase() !== options.category.toLowerCase()) return false;
    if (!search) return true;
    return (
      entry.name.toLowerCase().includes(search) ||
      entry.id.toLowerCase().includes(search) ||
      entry.description.toLowerCase().includes(search)
    );
  });
}

export async function getCatalogDetail(orgId: string, integrationId: string) {
  const catalog = await getCatalog(orgId);
  const entry = catalog.find((item) => item.id === integrationId);
  if (!entry) throw ApiError.notFound('Unknown integration');
  let composioTools: ComposioTool[] = [];
  if (entry.provider === 'composio' && entry.toolkitSlug) {
    composioTools = await composioToolsFor(entry.toolkitSlug);
  }
  const row = (await dbQuery<any>('SELECT * FROM integrations WHERE id = $1', [integrationId])).rows[0];
  const operations = entry.provider === 'composio'
    ? composioTools.map((tool) => ({
        key: tool.slug,
        name: tool.name,
        description: tool.description,
        schema: tool.inputParameters,
        outputSchema: tool.outputParameters,
        risk: tool.risk,
      }))
    : operationsFor(integrationId);
  return {
    ...entry,
    configSchema: row?.config_schema ?? [],
    scopes: INTEGRATION_OAUTH[integrationId]?.scopes ?? [],
    oauthProvider: oauthProviderKey(integrationId),
    operations,
    triggers: [],
    connectionInstructions: entry.provider === 'composio'
      ? 'Click Connect and finish authorization in the Composio hosted flow. The connection is verified before it is marked connected.'
      : entry.authScheme === 'oauth2'
        ? 'Click Connect to authorize the provider. Tokens are stored encrypted and refreshed automatically.'
        : 'Enter the provider credentials. They are encrypted at rest and never returned to the browser.',
  };
}

export interface ConnectionView {
  id: string;
  integrationId: string;
  integrationName: string;
  category: string;
  provider: string;
  mode: string;
  name: string;
  status: string;
  statusReason: string | null;
  accountLabel: string | null;
  scopes: string[];
  lastVerifiedAt: string | null;
  lastUsedAt: string | null;
  lastError: string | null;
  createdAt: string;
  ownerName: string | null;
  externalAccountId: string | null;
  /** True when this connection is the workspace's explicit preferred account for its integration. */
  preferred: boolean;
  agents: { id: string; name: string }[];
  toolCount: number;
  actions: number;
}

export async function getProviderDiagnostics(integrationId: string) {
  await refreshGoogleRuntime();
  const row = (await dbQuery<any>('SELECT * FROM integrations WHERE id = $1', [integrationId])).rows[0];
  if (!row) throw ApiError.notFound('Unknown integration');
  const oauth = Boolean(INTEGRATION_OAUTH[integrationId]);
  const nativeConnector = CONNECTORS[integrationId];
  const oauthConnector = OAUTH_CONNECTORS[integrationId];
  const supported = Boolean(nativeConnector || oauthConnector);
  const oauthCfg = oauthConfigured(integrationId);
  const providerKey = oauthProviderKey(integrationId);
  const authTypes: string[] = [];
  if (INTEGRATION_OAUTH[integrationId]) authTypes.push('oauth2');
  if (nativeConnector && !INTEGRATION_OAUTH[integrationId]) authTypes.push('api_key');
  if (row.provider === 'composio') authTypes.push('composio');
  let composioProbe: { ok: boolean; message: string } | null = null;
  if (row.provider === 'composio' || integrationId === 'composio') {
    composioProbe = await probeComposioAccess();
  }
  let authConfigPresent: boolean | null = null;
  if (row.provider === 'composio' && row.toolkit_slug) {
    if (!composioConfigured()) authConfigPresent = false;
    else {
      try {
        const cfg = await findAuthConfig(row.toolkit_slug);
        authConfigPresent = Boolean(cfg);
      } catch {
        authConfigPresent = false;
      }
    }
  }
  const envHint = providerKey
    ? `${providerKey.toUpperCase()}_CLIENT_ID / ${providerKey.toUpperCase()}_CLIENT_SECRET`
    : null;
  const connected = (
    await dbQuery<{ status: string; token_expires_at: string | null; last_verified_at: string | null } | any>(
      `SELECT status, token_expires_at, last_verified_at FROM integration_credentials WHERE integration_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      [integrationId],
    )
  ).rows[0] as any;
  const tokenStatus = connected?.token_expires_at && new Date(connected.token_expires_at).getTime() < Date.now() ? 'expired' : connected ? 'present' : 'missing';
  return {
    integrationId,
    name: row.name,
    provider: row.provider,
    supported,
    enabled: row.enabled_globally !== false,
    authTypes,
    oauth: {
      required: oauth,
      configured: oauthCfg,
      provider: providerKey,
      scopes: oauthScopesFor(integrationId),
      redirectUri: providerKey === 'google' ? oauthRedirectUri(integrationId) : oauthRedirectUri(integrationId),
      envHint: oauthCfg ? null : envHint,
      message: oauthCfg ? null : envHint ? `Set ${envHint} on the server to enable OAuth.` : null,
    },
    composio: {
      configured: composioConfigured(),
      probe: composioProbe,
      toolkit: row.toolkit_slug ?? null,
      authConfigPresent,
      catalogError: composioCatalogHealth().message,
    },
    connection: connected
      ? { status: connected.status, lastVerifiedAt: connected.last_verified_at, tokenStatus }
      : null,
  };
}

export async function diagnostics(orgId: string) {
  await refreshGoogleRuntime();
  const catalog = await getCatalog(orgId);
  const items: any[] = [];
  for (const entry of catalog) {
    const d: any = {
      integrationId: entry.id,
      name: entry.name,
      provider: entry.provider,
      supported: entry.supported,
      configured: entry.configured,
      enabled: entry.enabled,
      availability: entry.availability,
      authScheme: entry.authScheme,
      connections: entry.connections,
      missingEnv: [] as string[],
      message: entry.unavailableReason,
    };
    const providerKey = oauthProviderKey(entry.id);
    if (INTEGRATION_OAUTH[entry.id] && !oauthConfigured(entry.id)) {
      d.missingEnv.push(`${providerKey?.toUpperCase()}_CLIENT_ID`, `${providerKey?.toUpperCase()}_CLIENT_SECRET`);
    }
    items.push(d);
  }
  const composioProbe = composioConfigured() ? await probeComposioAccess() : { ok: false, message: composioMissingKeyMessage() };
  return {
    composio: {
      configured: composioConfigured(),
      probe: composioProbe,
      catalogError: composioCatalogHealth().message,
      toolkitsListed: catalog.filter((c) => c.provider === 'composio').length,
    },
    providers: items,
  };
}

/** Expires pending Composio connect links that were abandoned. A pending row
 * is abandoned when it is older than the link lifetime (15 minutes) or its
 * one-time callback state has expired. Expired rows stay visible with an
 * `expired` status so the user can reconnect; they are not deleted. */
export async function expireAbandonedComposioConnections(orgId?: string, integrationId?: string): Promise<void> {
  const params: any[] = [];
  let where = `revoked_at IS NULL AND status = 'pending' AND (mode = 'composio' OR provider = 'composio')`;
  if (orgId) {
    params.push(orgId);
    where += ` AND org_id = $${params.length}`;
  }
  if (integrationId) {
    params.push(integrationId);
    where += ` AND integration_id = $${params.length}`;
  }
  where += ` AND (
    created_at < now() - interval '15 minutes'
    OR EXISTS (
      SELECT 1 FROM integration_oauth_states s
      WHERE s.state_hash = integration_credentials.metadata->>'callbackStateHash'
        AND s.expires_at <= now()
    )
  )`;
  await dbQuery(
    `UPDATE integration_credentials
     SET status = 'expired',
         status_reason = COALESCE(status_reason, 'Connection link expired. Start the connection again.'),
         last_error = COALESCE(last_error, 'Connection link expired. Start the connection again.'),
         updated_at = now()
     WHERE ${where}`,
    params,
  );
}

// Backwards-friendly aliases for callers/tests that use a different name.
export const expirePendingComposioConnections = expireAbandonedComposioConnections;
export const cleanupPendingComposioConnections = expireAbandonedComposioConnections;
export const expireAbandonedPendingConnections = expireAbandonedComposioConnections;
export const expirePendingConnections = expireAbandonedComposioConnections;
export const cleanupPendingConnections = expireAbandonedComposioConnections;
export const expireAbandonedConnections = expireAbandonedComposioConnections;

export async function listConnections(orgId: string, userId?: string): Promise<ConnectionView[]> {
  await expireAbandonedComposioConnections(orgId);
  const { rows, agentRows } = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT c.id, c.integration_id, c.name, c.status, c.status_reason, c.mode, c.account_label, c.scopes, c.last_verified_at,
              c.last_used_at, c.last_error, c.created_at, c.external_account_id, c.revoked_at, c.created_by,
              c.metadata, c.token_expires_at, c.last_synced_at,
              i.name AS integration_name, i.category, i.provider, i.toolkit_slug,
              (wpc.credential_id IS NOT NULL) AS preferred,
              (SELECT COUNT(*)::int FROM tools t WHERE t.org_id = c.org_id AND t.integration_id = c.integration_id) AS tool_count,
              (SELECT COUNT(*)::int FROM integration_actions a WHERE a.credential_id = c.id) AS action_count
       FROM integration_credentials c
       JOIN integrations i ON i.id = c.integration_id
       LEFT JOIN workspace_preferred_connections wpc
         ON wpc.org_id = c.org_id AND wpc.integration_id = c.integration_id AND wpc.credential_id = c.id
       WHERE c.org_id = $1 AND c.revoked_at IS NULL
         AND ($2::text IS NULL OR COALESCE(c.metadata->'ownership'->>'ownership', c.metadata->>'connectionScope', 'org_workspace') NOT IN ('personal', 'org_member') OR c.created_by::text = $2)
       ORDER BY c.created_at DESC`,
      [orgId, userId ?? null],
    );
    const agents = await q.query<{ integration_id: string; agent_id: string; name: string }>(
      `SELECT DISTINCT t.integration_id AS integration_id, a.id AS agent_id, a.name
       FROM agent_tools at
       JOIN tools t ON t.id = at.tool_id
       JOIN agents a ON a.id = at.agent_id
       JOIN agent_integration_permissions aip ON aip.agent_id = a.id AND aip.integration_id = t.integration_id AND aip.enabled AND aip.deleted_at IS NULL
       WHERE t.org_id = $1 AND t.integration_id IS NOT NULL AND a.deleted_at IS NULL`,
      [orgId],
    );
    return { rows, agentRows: agents.rows };
  });

  // The unprivileged app role cannot read `users`; resolve the few owner ids on
  // the privileged connection after the tenant-scoped rows are returned.
  const ownerNames = new Map<string, string>();
  for (const ownerId of new Set(rows.map((row: any) => row.created_by).filter(Boolean))) {
    const owner = (await dbQuery<{ name: string }>('SELECT name FROM users WHERE id = $1', [ownerId])).rows[0];
    if (owner?.name) ownerNames.set(String(ownerId), owner.name);
  }

  return rows.map((row: any) => ({
    id: row.id,
    integrationId: row.integration_id,
    integrationName: row.integration_name,
    category: row.category,
    provider: row.provider ?? 'native',
    mode: row.mode,
    name: row.name,
    status: row.status,
    statusReason: row.status_reason ?? null,
    accountLabel: row.account_label,
    scopes: row.scopes ?? [],
    lastVerifiedAt: row.last_verified_at,
    lastUsedAt: row.last_used_at,
    lastSyncedAt: row.last_synced_at ?? null,
    lastError: row.last_error,
    createdAt: row.created_at,
    ownerName: row.created_by ? ownerNames.get(String(row.created_by)) ?? null : null,
    externalAccountId: row.external_account_id,
    preferred: Boolean(row.preferred),
    connectionScope: connectionScopeOf(parseMetadata(row.metadata)),
    toolkitSlug: row.toolkit_slug ?? null,
    connectionsOwner: row.created_by ? ownerNames.get(String(row.created_by)) ?? null : null,
    tokenExpiresAt: row.token_expires_at ?? null,
    agents: agentRows.filter((agent) => agent.integration_id === row.integration_id).map((agent) => ({ id: agent.agent_id, name: agent.name })),
    toolCount: Number(row.tool_count ?? 0),
    actions: Number(row.action_count ?? 0),
  }));
}

/** Minimal ownership data for a single connection, used by route guards. */
export async function getConnectionAccess(orgId: string, credentialId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT id, integration_id, created_by, status, metadata, revoked_at
       FROM integration_credentials WHERE id = $1 AND org_id = $2`,
      [credentialId, orgId],
    );
    const row = rows[0];
    if (!row || row.revoked_at) return null;
    return {
      id: String(row.id),
      integrationId: String(row.integration_id),
      createdBy: row.created_by ? String(row.created_by) : null,
      status: String(row.status),
      connectionScope: connectionScopeOf(parseMetadata(row.metadata)),
    };
  });
}

async function assertIntegrationUsable(integrationId: string) {
  const row = (await dbQuery<any>('SELECT * FROM integrations WHERE id = $1', [integrationId])).rows[0];
  if (!row) throw ApiError.notFound('Unknown integration');
  if (!row.enabled_globally) throw ApiError.forbidden('This integration is disabled by the platform owner. Ask the platform owner to enable it.', 'integration_disabled_globally');
  return row;
}

export async function saveCredentialConnection(
  orgId: string,
  userId: string,
  integrationId: string,
  name: string,
  credentials: Record<string, string>,
  scope: ConnectionScope = 'org_workspace',
) {
  const row = await assertIntegrationUsable(integrationId);
  if (INTEGRATION_OAUTH[integrationId]) {
    throw ApiError.badRequest('This integration uses OAuth. Start the authorization flow instead of entering credentials.');
  }
  const connector = CONNECTORS[integrationId];
  if (!connector) throw ApiError.badRequest('This integration is not implemented yet');
  for (const field of (row.config_schema ?? []) as any[]) {
    if (field.required && !credentials[field.key]) throw ApiError.badRequest(`${field.label ?? field.key} is required`);
  }
  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO integration_credentials (org_id, integration_id, name, credentials_enc, status, metadata, created_by, mode, provider, authorized_by)
       VALUES ($1,$2,$3,$4,'unconfigured',$5,$6,'credentials','native',$6)
       ON CONFLICT (org_id, integration_id, name) DO UPDATE
         SET credentials_enc = EXCLUDED.credentials_enc, status = 'unconfigured', provider = 'native',
             authorized_by = EXCLUDED.authorized_by, last_error = NULL,
             revoked_at = NULL, updated_at = now()
       RETURNING id`,
      [orgId, integrationId, name || 'default', encryptJson(credentials), JSON.stringify({ connectionScope: scope }), userId],
    );
    const id = rows[0]!.id;
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'integration.credentials_saved',
      resourceType: 'integration_credential',
      resourceId: id,
      metadata: { integrationId },
    });
    return { id };
  });
}

/* --------------------------------- OAuth --------------------------------- */

export async function beginOAuth(
  orgId: string,
  userId: string,
  integrationId: string,
  returnPath?: string | null,
  scope: ConnectionScope = 'org_workspace',
) {
  await assertIntegrationUsable(integrationId);
  await refreshGoogleRuntime();
  if (!INTEGRATION_OAUTH[integrationId]) throw ApiError.badRequest('This integration does not use OAuth');
  if (!oauthConfigured(integrationId)) {
    throw ApiError.badRequest(
      oauthProviderKey(integrationId) === 'google'
        ? 'Google OAuth is not configured on this platform. Ask the platform owner to complete Google Workspace configuration.'
        : 'OAuth is not configured for this provider on the server. Add the provider client ID and secret to the environment.',
    );
  }
  const state = randomBytes(32).toString('base64url');
  const pkce = INTEGRATION_OAUTH[integrationId] ? createPkcePair() : null;
  const redirectUri = oauthRedirectUri(integrationId);
  const url = buildAuthorizationUrl({ integrationId, state, codeChallenge: pkce?.challenge ?? null });
  await withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `INSERT INTO integration_oauth_states (org_id, user_id, integration_id, state_hash, code_verifier_enc, redirect_uri, return_path, connection_scope, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + interval '10 minutes')`,
      [
        orgId,
        userId,
        integrationId,
        sha256(state),
        pkce ? encodeVerifier(pkce.verifier) : null,
        redirectUri,
        returnPath ?? (integrationId === 'google_workspace' ? '/app/integrations/google-workspace' : '/app/integrations'),
        scope,
      ],
    );
  });
  return { authorizationUrl: url, expiresInSeconds: 600 };
}

export async function completeOAuth(params: { state: string; code?: string; error?: string; sessionUserId?: string | null }) {
  if (!params.state) throw ApiError.badRequest('Missing OAuth state');
  const stateRow = (
    await dbQuery<any>('SELECT * FROM integration_oauth_states WHERE state_hash = $1', [sha256(params.state)])
  ).rows[0];
  if (!stateRow) throw ApiError.badRequest('Invalid or unknown OAuth state');
  if (stateRow.consumed_at) throw ApiError.badRequest('This authorization link was already used');
  if (new Date(stateRow.expires_at).getTime() < Date.now()) throw ApiError.badRequest('This authorization link expired');
  // When the callback arrives in a signed-in browser, the Lumo user must be
  // the same user who started the authorization. A browser without a session
  // is accepted because the single-use state proves the transaction.
  if (params.sessionUserId && stateRow.user_id && stateRow.user_id !== params.sessionUserId) {
    throw new ApiError(
      403,
      'This authorization link belongs to another Lumo user. Start the connection again from your own account.',
      'oauth_user_mismatch',
      undefined,
      'oauth_user_mismatch',
    );
  }
  // Consume the state atomically: only one callback can win, even under a race.
  const consumed = await dbQuery(
    'UPDATE integration_oauth_states SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL RETURNING id',
    [stateRow.id],
  );
  if (!consumed.rows.length) throw ApiError.badRequest('This authorization link was already used');

  if (params.error) {
    const code = params.error.toLowerCase();
    const cancelled = code === 'access_denied' || code.includes('cancel') || code.includes('denied');
    throw ApiError.badRequest(
      cancelled
        ? 'Authorization was cancelled or denied at the provider. No account was connected.'
        : `The provider rejected the authorization: ${params.error}`,
    );
  }
  if (!params.code) throw ApiError.badRequest('The provider did not return an authorization code');

  await refreshGoogleRuntime();
  const verifier = decodeVerifier(stateRow.code_verifier_enc);
  const tokens = await exchangeAuthorizationCode({
    integrationId: stateRow.integration_id,
    code: params.code,
    codeVerifier: verifier,
    redirectUri: stateRow.redirect_uri,
  });
  const identity = await fetchOAuthIdentity(stateRow.integration_id, tokens.accessToken);
  const orgId = stateRow.org_id as string;
  const userId = stateRow.user_id as string | null;
  const connectionScope: ConnectionScope = stateRow.connection_scope === 'personal' || stateRow.connection_scope === 'org_member' || stateRow.connection_scope === 'org_workspace' ? stateRow.connection_scope : 'org_workspace';

  // The provider must say which permissions it granted. When it reports the
  // granted scopes, every requested scope must be present. A token with
  // missing permissions is not stored as a working connection.
  const grantedScopes = tokens.scope ? tokens.scope.split(/[ ,]+/).filter(Boolean) : [];
  const requestedScopes = oauthScopesFor(stateRow.integration_id);
  const missingScopes = requestedScopes.filter((scope) => !grantedScopes.includes(scope));
  if (grantedScopes.length && requestedScopes.length && missingScopes.length) {
    throw new ApiError(
      400,
      `The provider did not grant all required permissions. Missing: ${missingScopes.join(', ')}. Reconnect and approve every requested permission.`,
      'oauth_missing_scopes',
      undefined,
      'oauth_missing_scopes',
    );
  }

  // Shared workspace accounts are keyed by the account identity. A personal or
  // member account also includes the Lumo user, so two users in one workspace
  // who authorize the same Google account never overwrite each other's tokens.
  const baseName = (identity.label || 'default').slice(0, 60);
  const userScoped = isUserScopedConnectionScope(connectionScope);
  const connectionName = userScoped && userId ? `${baseName} [${userId.slice(0, 8)}]` : baseName;
  const credentialId = await withTenant({ orgId, userId }, async (q) => {
    // Keep the existing refresh token when the provider omits a new one on
    // reconnect; Google commonly does this after the first consent.
    const existing = await q.query<{ credentials_enc: string | null }>(
      'SELECT credentials_enc FROM integration_credentials WHERE org_id = $1 AND integration_id = $2 AND name = $3',
      [orgId, stateRow.integration_id, connectionName],
    );
    let previousRefreshToken: string | null = null;
    if (existing.rows[0]?.credentials_enc) {
      try {
        previousRefreshToken = decryptJson<Record<string, any>>(existing.rows[0].credentials_enc).refresh_token ?? null;
      } catch {
        previousRefreshToken = null;
      }
    }
    const storedTokens = {
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken ?? previousRefreshToken,
      token_type: tokens.tokenType,
      scope: tokens.scope,
    };
    const storedScopes = grantedScopes.length ? grantedScopes : requestedScopes;
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO integration_credentials
         (org_id, integration_id, name, credentials_enc, status, metadata, created_by, mode, provider, authorized_by, account_label,
          scopes, token_expires_at, last_verified_at, last_synced_at, last_error, revoked_at)
       VALUES ($1,$2,$3,$4,'connected',$5,$6,'oauth2','native',$6,$7,$8,$9, now(), now(), NULL, NULL)
       ON CONFLICT (org_id, integration_id, name) DO UPDATE
         SET credentials_enc = EXCLUDED.credentials_enc, status = 'connected', mode = 'oauth2', provider = 'native',
             authorized_by = EXCLUDED.authorized_by,
             account_label = EXCLUDED.account_label, scopes = EXCLUDED.scopes,
             token_expires_at = EXCLUDED.token_expires_at, last_verified_at = now(), last_synced_at = now(),
             last_error = NULL, status_reason = NULL, revoked_at = NULL, updated_at = now(), metadata = EXCLUDED.metadata
       RETURNING id`,
      [
        orgId,
        stateRow.integration_id,
        connectionName,
        encryptJson(storedTokens),
        JSON.stringify({ provider: oauthProviderKey(stateRow.integration_id), external_id: identity.id, connectionScope, ownerUserId: userId }),
        userId,
        baseName,
        storedScopes,
        tokens.expiresAt,
      ],
    );
    const id = rows[0]!.id;
    await syncCredentialTool(q, orgId, id);
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'integration.oauth_connected',
      resourceType: 'integration_credential',
      resourceId: id,
      metadata: { integrationId: stateRow.integration_id, connectionScope },
    });
    return id;
  });

  return { integrationId: stateRow.integration_id as string, connectionId: credentialId, returnPath: stateRow.return_path ?? '/app/integrations' };
}

/** Refreshes an OAuth access token when it is close to expiry. */
export async function ensureFreshCredentials(
  orgId: string,
  credential: { id: string; integration_id: string; credentials: Record<string, any>; token_expires_at: string | null },
): Promise<Record<string, any>> {
  const credentials = credential.credentials ?? {};
  if (!credentials.refresh_token) return credentials;
  const expiresAt = credential.token_expires_at ? new Date(credential.token_expires_at).getTime() : 0;
  if (expiresAt && expiresAt - Date.now() > 60_000) return credentials;
  let refreshed;
  try {
    refreshed = await refreshAccessToken(credential.integration_id, String(credentials.refresh_token));
  } catch (error) {
    const message = (error as Error).message;
    await withTenant({ orgId }, async (q) => {
      await q.query(
        `UPDATE integration_credentials SET status = 'error', status_reason = 'Token refresh failed. Reconnect the account.',
                last_error = $2, updated_at = now() WHERE id = $1`,
        [credential.id, `Token refresh failed: ${message}`.slice(0, 500)],
      );
    });
    throw new ApiError(409, `The ${credential.integration_id} connection token could not be refreshed. Reconnect the account. ${message}`, 'integration_expired', undefined, 'integration_expired');
  }
  const next = {
    access_token: refreshed.accessToken,
    refresh_token: refreshed.refreshToken ?? credentials.refresh_token,
    token_type: refreshed.tokenType,
    scope: refreshed.scope ?? credentials.scope,
  };
  await withTenant({ orgId }, async (q) => {
    await q.query(
      `UPDATE integration_credentials SET credentials_enc = $2, token_expires_at = $3, status = 'connected',
              last_error = NULL, status_reason = NULL, last_verified_at = now(), updated_at = now() WHERE id = $1`,
      [credential.id, encryptJson(next), refreshed.expiresAt],
    );
  });
  return next;
}

/* -------------------------------- Composio -------------------------------- */

// Composio user ID derivation for multi-tenant ownership models.
// - personal: user_<internal_user_id>
// - org_member: org_<org_id>:member_<member_id>
// - org_workspace: org_<org_id>:integration_<toolkit_slug>

export function composioUserId(
  orgId: string,
  ownership: 'personal' | 'org_member' | 'org_workspace' = 'org_workspace',
  userId?: string,
  memberId?: string,
  toolkitSlug?: string,
): string {
  switch (ownership) {
    case 'personal':
      if (!userId) throw new Error('userId required for personal ownership');
      return `user_${userId}`;
    case 'org_member':
      if (!memberId) throw new Error('memberId required for org_member ownership');
      return `org_${orgId}:member_${memberId}`;
    case 'org_workspace':
      const slug = toolkitSlug ?? 'default';
      return `org_${orgId}:integration_${slug}`;
    default:
      return `org_${orgId}`;
  }
}

async function ensureComposioCatalogEntry(toolkitSlug: string) {
  const id = `composio_${toolkitSlug}`;
  const existing = (await dbQuery<any>('SELECT id FROM integrations WHERE id = $1', [id])).rows[0];
  if (existing) return id;
  let toolkit: any = null;
  try {
    const toolkits = await composioToolkits();
    toolkit = toolkits.find((item) => item.slug === toolkitSlug) ?? null;
  } catch {
    toolkit = null;
  }
  await dbQuery(
    `INSERT INTO integrations (id, name, category, description, auth_type, config_schema, docs_url, capabilities, sort_order, provider, toolkit_slug, logo_url, auth_scheme)
     VALUES ($1,$2,$3,$4,$5,'[]'::jsonb,NULL,ARRAY[]::text[],900,'composio',$6,$7,$8)
     ON CONFLICT (id) DO NOTHING`,
    [
      id,
      toolkit?.name ?? toolkitSlug,
      toolkit?.categories?.[0] ?? 'Automation',
      toolkit?.description ?? `Composio toolkit ${toolkitSlug}`,
      (toolkit?.authSchemes ?? []).some((scheme: string) => scheme.includes('OAUTH')) ? 'oauth2' : 'api_key',
      toolkitSlug,
      toolkit?.logo ?? null,
      toolkit?.authSchemes?.[0] ?? null,
    ],
  );
  return id;
}

export interface BeginComposioConnectInput {
  orgId: string;
  ownership: ConnectionScope;
  userId?: string; // for personal ownership
  memberId?: string; // for org_member ownership (organization_members.id)
  toolkitSlug: string;
  /** Public origin of this Lumo deployment, used to build the OAuth callback URL. */
  publicBaseUrl?: string;
  /** Existing connection row to reconnect (instead of adding another account). */
  credentialId?: string;
}

export async function beginComposioConnect(input: BeginComposioConnectInput) {
  const { orgId, ownership, userId, memberId, toolkitSlug, publicBaseUrl } = input;
  if (!composioConfigured()) throw ApiError.badRequest('Composio is not configured on this platform.');
  const integrationId = await ensureComposioCatalogEntry(toolkitSlug);
  await assertIntegrationUsable(integrationId);
  let authConfig = await findAuthConfig(toolkitSlug);
  if (!authConfig) {
    const toolkit = await getToolkit(toolkitSlug).catch((error) => {
      logger.warn('composio getToolkit failed', { toolkitSlug, error: (error as Error).message });
      return null;
    });
    const displayName = toolkit?.name ?? toolkitSlug;
    // Re-check before creating so two concurrent requests never create a
    // duplicate auth config for the same toolkit.
    authConfig = await findAuthConfig(toolkitSlug).catch(() => null);
    if (!authConfig) {
      // Apps with a Composio-managed login (OAUTH2, OAUTH1, CIMD_OAUTH) need no
      // setup in the dashboard.
      const managedOAuth = Boolean(toolkit?.managedSchemes.some((scheme) => scheme.toUpperCase().includes('OAUTH')));
      if (managedOAuth) {
        try {
          authConfig = await createManagedAuthConfig(toolkitSlug, displayName);
        } catch (error) {
          logger.error('composio createManagedAuthConfig failed', { toolkitSlug, error: (error as Error).message });
          throw ApiError.upstream(
            `Could not set up one-click login for ${displayName}: ${(error as Error).message}`,
          );
        }
      } else {
        // Apps with no managed login and no required setup fields can use a
        // custom auth config. This covers MCP OAuth (DCR_OAUTH), server-to-server
        // OAuth (S2S_OAUTH2), API keys, and no-auth toolkits. Composio then asks
        // the user for any sign-in details on its hosted Connect Link page.
        const creatable = (toolkit?.schemeDetails ?? []).filter((detail) => detail.createRequired.length === 0);
        const customScheme =
          creatable.find((detail) => detail.mode.toUpperCase().includes('OAUTH')) ??
          creatable.find((detail) => detail.mode.toUpperCase() === 'API_KEY') ??
          creatable[0];
        if (customScheme) {
          try {
            authConfig = await createCustomAuthConfig(toolkitSlug, displayName, customScheme.mode);
          } catch (error) {
            logger.error('composio createCustomAuthConfig failed', { toolkitSlug, error: (error as Error).message });
            throw ApiError.upstream(
              `Could not set up login for ${displayName}: ${(error as Error).message}`,
            );
          }
        }
      }
    }
    if (!authConfig) {
      throw ApiError.badRequest(
        toolkit
          ? `${displayName} needs OAuth app credentials before members can connect it. A platform administrator must add an auth config for it in the Composio dashboard, or use a Composio-managed login where available.`
          : `No enabled auth configuration exists for ${toolkitSlug} in this Composio project. Create one in the Composio dashboard first.`,
      );
    }
  }
  // Clean up abandoned pending links for this integration before creating a
  // new one, then reuse an existing non-connected row instead of adding yet
  // another pending entry.
  await expireAbandonedComposioConnections(orgId, integrationId);
  const userScoped = isUserScopedConnectionScope(ownership);
  if (ownership === 'personal' && !userId) throw ApiError.badRequest('A signed-in user is required for a personal connection.');
  if (ownership === 'org_member' && !memberId) throw ApiError.badRequest('A workspace member record is required for an org-member connection.');
  let reusableCredentialId: string | null = null;
  if (input.credentialId) {
    // Explicit reconnect: update this exact row. Verify the row belongs to
    // this workspace and, for a personal row, to this same user.
    const target = await withTenant({ orgId }, async (q) =>
      (
        await q.query<any>(
          `SELECT id, metadata, created_by, revoked_at FROM integration_credentials
           WHERE id = $1 AND org_id = $2 AND integration_id = $3`,
          [input.credentialId, orgId, integrationId],
        )
      ).rows[0],
    );
    if (!target || target.revoked_at) throw ApiError.notFound('Connection not found');
    const targetScope = connectionScopeOf(parseMetadata(target.metadata));
    if (targetScope !== ownership) throw ApiError.badRequest('This connection has a different ownership scope.');
    if (userScoped && String(target.created_by ?? '') !== String(userId ?? '')) {
      throw ApiError.forbidden('This connection belongs to another user.', 'connection_user_mismatch');
    }
    reusableCredentialId = String(target.id);
  } else {
    // Reuse only an abandoned connection with the same ownership scope.
    // Personal and org-member rows must also belong to the same user, so one
    // user can never overwrite another user's pending authorization.
    reusableCredentialId = await withTenant({ orgId }, async (q) => {
      const { rows } = await q.query<{ id: string }>(
        `SELECT id FROM integration_credentials
         WHERE org_id = $1 AND integration_id = $2 AND revoked_at IS NULL
           AND status IN ('pending', 'failed', 'expired')
           AND COALESCE(metadata->'ownership'->>'ownership', metadata->>'connectionScope', 'org_workspace') = $3
           AND ($4::uuid IS NULL OR created_by = $4)
         ORDER BY created_at DESC LIMIT 1`,
        [orgId, integrationId, ownership, userScoped ? userId ?? null : null],
      );
      return rows[0]?.id ?? null;
    });
  }

  // One-time callback state: the raw value is sent only to Composio in the
  // callback URL; the database stores its hash bound to the pending row.
  const callbackState = randomBytes(32).toString('base64url');
  const callbackStateHash = sha256(callbackState);
  // Prefer a configured public URL; fall back to the request origin when the
  // server was started without APP_URL (common on shared hosts). A localhost
  // APP_URL would send Composio's redirect to the server itself and break auth.
  const configuredBase = config.appUrl && !/localhost|127\.0\.0\.1/.test(config.appUrl) ? config.appUrl : '';
  const effectiveBase = (configuredBase || publicBaseUrl || config.appUrl).replace(/\/+$/, '');
  const callbackUrl = `${effectiveBase}/api/integrations/composio/callback?state=${encodeURIComponent(callbackState)}`;
  const composioUserIdValue = composioUserId(orgId, ownership, userId, memberId, toolkitSlug);
  let link: Awaited<ReturnType<typeof createConnectionLink>>;
  try {
    link = await createConnectionLink({
      authConfigId: authConfig.id,
      userId: composioUserIdValue,
      callbackUrl,
    });
  } catch (error) {
    logger.error('composio createConnectionLink failed', { toolkitSlug, authConfigId: authConfig.id, userId: composioUserIdValue, error: (error as Error).message });
    throw error;
  }


  // The connection is created as pending and only becomes usable after the
  // callback verifies it with Composio and an identity is returned.
  const ownershipMetadata = {
    ownership,
    composioUserId: composioUserIdValue,
    userId,
    memberId,
    toolkitSlug,
  };
  const metadataValue = JSON.stringify({ toolkit: toolkitSlug, ownership: ownershipMetadata, callbackStateHash });
  await withTenant({ orgId }, async (q) => {
    await q.query(
      `INSERT INTO integration_oauth_states (org_id, user_id, integration_id, state_hash, redirect_uri, return_path, connection_scope, expires_at)
       VALUES ($1,$2,$3,$4,$5,'/app/integrations',$6, now() + interval '15 minutes')`,
      [orgId, userId ?? null, integrationId, callbackStateHash, callbackUrl, ownership],
    );
    const credentialName = (link.connectedAccountId || randomId('composio')).slice(0, 60);
    if (reusableCredentialId) {
      // Reconnect updates the existing (pending/failed/expired) connection
      // instead of creating another pending row.
      await q.query(
        `UPDATE integration_credentials
         SET name = $3, credentials_enc = $4, status = 'pending', status_reason = NULL,
             mode = 'composio', provider = 'composio', authorized_by = COALESCE($5, authorized_by),
             external_account_id = $6, auth_config_id = $7, account_label = $8,
             last_error = NULL, revoked_at = NULL, updated_at = now(), metadata = $9
         WHERE id = $1 AND org_id = $2`,
        [
          reusableCredentialId,
          orgId,
          credentialName,
          encryptJson({}),
          userId,
          link.connectedAccountId || null,
          authConfig.id,
          toolkitSlug,
          metadataValue,
        ],
      );
    } else {
      await q.query(
        `INSERT INTO integration_credentials
           (org_id, integration_id, name, credentials_enc, status, metadata, created_by, mode, provider, authorized_by,
            external_account_id, auth_config_id, account_label)
         VALUES ($1,$2,$3,$4,'pending',$5,$6,'composio','composio',$6,$7,$8,$9)
         ON CONFLICT (org_id, integration_id, name) DO UPDATE
           SET status = 'pending', mode = 'composio', provider = 'composio', authorized_by = COALESCE(EXCLUDED.authorized_by, integration_credentials.authorized_by), external_account_id = EXCLUDED.external_account_id,
               auth_config_id = EXCLUDED.auth_config_id, last_error = NULL, revoked_at = NULL, updated_at = now(),
               metadata = EXCLUDED.metadata
         RETURNING id`,
        [
          orgId,
          integrationId,
          credentialName,
          encryptJson({}),
          metadataValue,
          userId,
          link.connectedAccountId || null,
          authConfig.id,
          toolkitSlug,
        ],
      );
    }
    await recordAudit(q, {
      orgId,
      actorUserId: userId ?? 'system',
      action: 'integration.composio_link_started',
      resourceType: 'integration_credential',
      resourceId: reusableCredentialId ?? undefined,
      metadata: { toolkit: toolkitSlug, ownership, reused: Boolean(reusableCredentialId) },
    });
  });

  return { redirectUrl: link.redirectUrl, connectedAccountId: link.connectedAccountId, toolkit: toolkitSlug };
}

/** Stores the first connected Composio account as preferred only when the
 * workspace has no preferred choice yet. Later accounts never replace an
 * existing choice, and an explicit choice always wins. */
async function ensureWorkspacePreferred(
  q: Q,
  orgId: string,
  integrationId: string,
  credentialId: string,
  scope: ConnectionScope = 'org_workspace',
) {
  // Personal and org-member accounts stay private to one user. They must
  // never become the shared workspace preferred account.
  if (isUserScopedConnectionScope(scope)) return;
  await q.query(
    `INSERT INTO workspace_preferred_connections (org_id, integration_id, credential_id)
     VALUES ($1,$2,$3)
     ON CONFLICT (org_id, integration_id) DO NOTHING`,
    [orgId, integrationId, credentialId],
  );
}

export async function completeComposioCallback(input: {
  state?: string;
  connectedAccountId?: string;
  status?: string;
  error?: string;
  /** Lumo user of the current browser session, when a session cookie is sent. */
  sessionUserId?: string;
}): Promise<{ ready: boolean; status: string; accountLabel: string | null; error: string | null }> {
  if (!composioConfigured()) throw ApiError.badRequest('Composio is not configured on this platform.');
  const state = (input.state ?? '').trim();
  if (!state) throw ApiError.badRequest('This sign-in link has no security state. Start the connection again from the Integration Center.');
  const stateHash = sha256(state);
  // One-time consume: only an unused, unexpired state can succeed.
  const consumed = (
    await dbQuery<any>(
      `UPDATE integration_oauth_states SET consumed_at = now()
       WHERE state_hash = $1 AND consumed_at IS NULL AND expires_at > now()
       RETURNING org_id, user_id, integration_id, connection_scope`,
      [stateHash],
    )
  ).rows[0];
  if (!consumed) {
    const existing = (
      await dbQuery<any>('SELECT consumed_at, expires_at FROM integration_oauth_states WHERE state_hash = $1', [stateHash])
    ).rows[0];
    if (existing?.consumed_at) throw ApiError.badRequest('This sign-in link was already used. Start the connection again.');
    if (existing) throw ApiError.badRequest('This sign-in link expired. Start the connection again.');
    throw ApiError.badRequest('This sign-in link is not valid. Start the connection again.');
  }
  const orgId = String(consumed.org_id);
  // The state is already bound to the initiating user. If the callback comes
  // with a different signed-in session, reject the account substitution.
  if (input.sessionUserId && consumed.user_id && String(consumed.user_id) !== input.sessionUserId) {
    throw ApiError.forbidden('This sign-in link belongs to a different Lumo user.', 'connection_user_mismatch');
  }
  // Bind the callback to the pending credential that created this state.
  const credential = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT * FROM integration_credentials
       WHERE org_id = $1 AND metadata->>'callbackStateHash' = $2 AND revoked_at IS NULL LIMIT 1`,
      [orgId, stateHash],
    );
    return rows[0];
  });
  if (!credential) throw ApiError.badRequest('This sign-in link was not started from this workspace.');
  const metadata = parseMetadata(credential.metadata);
  const providedAccountId = (input.connectedAccountId ?? '').trim();

  if (credential.external_account_id && providedAccountId && credential.external_account_id !== providedAccountId) {
    throw ApiError.forbidden('The connected account from Composio does not match this sign-in request.', 'connection_mismatch');
  }
  const connectedAccountId = providedAccountId || String(credential.external_account_id ?? '');
  // Composio sends status=failed when the user cancels or the provider rejects.
  const callbackStatus = (input.status ?? '').trim();
  const failedByCallback = Boolean(input.error) || (callbackStatus !== '' && callbackStatus.toLowerCase() !== 'success');
  if (failedByCallback) {
    const detail = input.error ?? `Composio reported authorization ${callbackStatus}`;
    const reason = `Composio authorization failed: ${detail}`.slice(0, 500);
    await withTenant({ orgId }, async (q) => {
      await q.query(
        `UPDATE integration_credentials SET status = 'failed', status_reason = $2, last_error = $2, updated_at = now() WHERE id = $1`,
        [credential.id, reason],
      );
      await recordAudit(q, {
        orgId,
        actorUserId: null,
        action: 'integration.composio_failed',
        resourceType: 'integration_credential',
        resourceId: credential.id,
        metadata: { toolkit: metadata.toolkit ?? null, status: callbackStatus || null, reason: detail },
      });
    });
    return { ready: false, status: 'failed', accountLabel: null, error: reason };
  }
  if (!connectedAccountId) throw ApiError.badRequest('Composio did not return a connected account id');
  // Composio may still report INITIALIZING right after the redirect; poll for
  // a short time so a successful authorization is not misreported as failed.
  const account = await waitForComposioAccountActive(connectedAccountId);
  // Ownership without the deprecated per-account user_id field: the account
  // must appear in the Composio user's own account list, and the login
  // configuration must match the one this workspace used.
  const ownership = metadata.ownership ?? {};
  const expectedComposioUserId =
    ownership.composioUserId ??
    composioUserId(
      orgId,
      ownership.ownership ?? 'org_workspace',
      ownership.userId,
      ownership.memberId,
      ownership.toolkitSlug ?? metadata.toolkit ?? undefined,
    );
  const ownedAccounts = await listConnectedAccounts(expectedComposioUserId);
  if (!ownedAccounts.some((item) => item.id === connectedAccountId)) {
    throw ApiError.forbidden('This connection belongs to another workspace.', 'connection_other_workspace');
  }
  if (credential.auth_config_id && account.authConfigId && account.authConfigId !== credential.auth_config_id) {
    throw ApiError.forbidden('This connection uses a different login configuration.', 'connection_other_workspace');
  }
  const mappedStatus = mapComposioAccountStatus(account.status);
  const statusReason = account.statusReason;
  const accountLabel = account.accountLabel ?? account.alias ?? account.toolkitSlug ?? null;
  const failureMessage =
    mappedStatus === 'connected'
      ? null
      : (statusReason ?? `Composio reports this connection as ${account.status}`).slice(0, 500);
  await withTenant({ orgId }, async (q) => {
    await q.query(
      `UPDATE integration_credentials
       SET status = $2, status_reason = $3, last_error = $4,
           account_label = COALESCE($5, account_label),
           last_verified_at = CASE WHEN $2 = 'connected' THEN now() ELSE last_verified_at END,
           updated_at = now()
       WHERE id = $1`,
      [credential.id, mappedStatus, statusReason, failureMessage, accountLabel],
    );
    if (mappedStatus === 'connected') {
      await ensureWorkspacePreferred(q, orgId, credential.integration_id, credential.id, connectionScopeOf(metadata));
    }
    await recordAudit(q, {
      orgId,
      actorUserId: null,
      action: mappedStatus === 'connected' ? 'integration.composio_connected' : 'integration.composio_status_changed',
      resourceType: 'integration_credential',
      resourceId: credential.id,
      metadata: { toolkit: account.toolkitSlug, ownership: ownership.ownership, upstreamStatus: account.status, statusReason },
    });
  });
  if (mappedStatus !== 'connected') {
    return { ready: false, status: mappedStatus, accountLabel, error: failureMessage };
  }
  return { ready: true, status: mappedStatus, accountLabel, error: null };
}

export async function syncComposioConnection(orgId: string, credentialId: string) {
  const row = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM integration_credentials WHERE id = $1 AND org_id = $2', [credentialId, orgId]);
    return rows[0];
  });
  if (!row?.external_account_id) throw ApiError.badRequest('This Composio connection has not finished authorization');
  const account = await getConnectedAccount(row.external_account_id);
  const mappedStatus = mapComposioAccountStatus(account.status);
  const statusReason = account.statusReason;
  const failureMessage =
    mappedStatus === 'connected'
      ? null
      : (statusReason ?? `Composio reports this connection as ${account.status}`).slice(0, 500);
  await withTenant({ orgId }, async (q) => {
    await q.query(
      `UPDATE integration_credentials
       SET status = $2, status_reason = $3, last_error = $4,
           account_label = COALESCE($5, account_label),
           last_verified_at = CASE WHEN $2 = 'connected' THEN now() ELSE last_verified_at END,
           updated_at = now()
       WHERE id = $1`,
      [credentialId, mappedStatus, statusReason, failureMessage, account.accountLabel ?? account.alias ?? null],
    );
    if (mappedStatus === 'connected') {
      await ensureWorkspacePreferred(q, orgId, row.integration_id, credentialId, connectionScopeOf(parseMetadata(row.metadata)));
    }
  });
  return account;
}

export async function availableComposioActions(orgId: string, credentialId: string) {
  const row = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT c.*, i.toolkit_slug FROM integration_credentials c JOIN integrations i ON i.id = c.integration_id
       WHERE c.id = $1 AND c.org_id = $2 AND c.revoked_at IS NULL`,
      [credentialId, orgId],
    );
    return rows[0];
  });
  if (!row) throw ApiError.notFound('Connection not found');
  if (!row.toolkit_slug) throw ApiError.badRequest('This connection is not a Composio toolkit');
  const tools = await composioToolsFor(row.toolkit_slug);
  const assigned = new Map(
    (
      await withTenant({ orgId }, async (q) =>
        q.query<{ tool_slug: string; requires_approval: boolean }>(
          `SELECT config->>'toolSlug' AS tool_slug, requires_approval FROM tools WHERE org_id = $1 AND integration_id = $2`,
          [orgId, row.integration_id],
        ),
      )
    ).rows.map((tool) => [tool.tool_slug, Boolean(tool.requires_approval)] as const),
  );
  return tools.map((tool) => ({
    slug: tool.slug,
    name: tool.name,
    description: tool.description,
    inputParameters: tool.inputParameters,
    outputParameters: tool.outputParameters,
    risk: tool.risk,
    enabled: assigned.has(tool.slug),
    requiresApproval: assigned.has(tool.slug) ? assigned.get(tool.slug)! : tool.risk !== 'read',
  }));
}

export async function setComposioActions(
  orgId: string,
  userId: string,
  credentialId: string,
  requested: { slug: string; requiresApproval?: boolean }[],
) {
  const connection = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT c.*, i.toolkit_slug, i.name AS integration_name FROM integration_credentials c
       JOIN integrations i ON i.id = c.integration_id WHERE c.id = $1 AND c.org_id = $2 AND c.revoked_at IS NULL`,
      [credentialId, orgId],
    );
    return rows[0];
  });
  if (!connection) throw ApiError.notFound('Connection not found');
  if (connection.status !== 'connected') throw ApiError.badRequest('Verify the connection before enabling actions');
  const toolkit = connection.toolkit_slug as string;
  const tools = await composioToolsFor(toolkit);
  const bySlug = new Map(tools.map((tool) => [tool.slug, tool]));
  const wanted = new Map(requested.map((item) => [item.slug, item]));

  await withTenant({ orgId, userId }, async (q) => {
    const { rows: existing } = await q.query<{ id: string; tool_slug: string }>(
      `SELECT id, config->>'toolSlug' AS tool_slug FROM tools
       WHERE org_id = $1 AND integration_id = $2 AND config->>'toolSlug' IS NOT NULL`,
      [orgId, connection.integration_id],
    );
    for (const tool of existing) {
      if (!wanted.has(tool.tool_slug)) {
        await q.query('DELETE FROM tools WHERE id = $1', [tool.id]);
      }
    }
    for (const [slug, selection] of wanted) {
      const tool = bySlug.get(slug);
      if (!tool) throw ApiError.badRequest(`Unknown Composio action ${slug}`);
      // One tool row per toolkit action per workspace: the tool names the
      // workspace integration, and the gateway resolves the connection, so
      // duplicate accounts of a toolkit no longer duplicate tools.
      const key = `composio_${toolkit}_${slug}`.toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 120);
      await q.query(
        `INSERT INTO tools (org_id, key, name, description, category, kind, schema, config, requires_approval, is_enabled, integration_id, created_by)
         VALUES ($1,$2,$3,$4,'Integrations','integration',$5,$6,$7,true,$8,$9)
         ON CONFLICT (COALESCE(org_id, '00000000-0000-0000-0000-000000000000'::uuid), key) DO UPDATE
           SET name = EXCLUDED.name, description = EXCLUDED.description, schema = EXCLUDED.schema, config = EXCLUDED.config,
               requires_approval = EXCLUDED.requires_approval, is_enabled = true, updated_at = now()`,
        [
          orgId,
          key,
          `${connection.integration_name} — ${tool.name}`,
          tool.description || `Run ${tool.name} through Composio.`,
          JSON.stringify(tool.inputParameters),
          JSON.stringify({
            provider: 'composio',
            toolkit,
            toolSlug: slug,
            risk: tool.risk,
            integrationId: connection.integration_id,
          }),
          // Permission defaults by risk: reads run automatically, writes and
          // unknown-risk actions pause for approval. An explicit per-action
          // choice from the builder always wins.
          selection.requiresApproval ?? tool.risk !== 'read',
          connection.integration_id,
          userId,
        ],
      );
    }
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'integration.actions_updated',
      resourceType: 'integration_credential',
      resourceId: credentialId,
      metadata: { actions: [...wanted.keys()] },
    });
  });
  return { enabled: requested.length };
}

export async function executeComposioAction(
  orgId: string,
  config: { credentialId: string; toolSlug: string; version?: string },
  args: Record<string, unknown>,
  agentId?: string | null,
) {
  const credential = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT id, status, external_account_id, metadata FROM integration_credentials WHERE id = $1 AND org_id = $2`,
      [config.credentialId, orgId],
    );
    return rows[0];
  });
  if (!credential) throw ApiError.notFound('Integration connection not found');
  if (credential.status !== 'connected') {
    throw new ApiError(409, `The connection is ${credential.status}, not connected. Verify or reconnect it before executing actions.`, 'integration_expired', undefined, 'integration_expired');
  }
  if (!credential.external_account_id) throw new ApiError(409, 'This Composio connection has no connected account. Ask a workspace admin to reconnect it.', 'integration_not_connected', undefined, 'integration_not_connected');
  // Read the composio_user_id from the connection's metadata for proper ownership.
  const metadata = parseMetadata(credential.metadata);
  const resolvedComposioUserId = metadata.ownership?.composioUserId ?? composioUserId(orgId);
  // Agent permission is enforced by the Permission Service in the gateway.
  const executionResult = await executeComposioTool({
    toolSlug: config.toolSlug,
    userId: resolvedComposioUserId,
    connectedAccountId: credential.external_account_id,
    arguments: args,
    version: config.version,
  });
  if (!executionResult.successful) {
    throw ApiError.upstream(executionResult.error ?? 'The Composio tool reported a failure');
  }
  await withTenant({ orgId }, async (q) => {
    await q.query('UPDATE integration_credentials SET last_used_at = now() WHERE id = $1', [credential.id]);
  });
  return executionResult.data;
}

/* ----------------------------- custom API actions -------------------------- */

export interface ActionInput {
  name: string;
  description?: string;
  key?: string;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  schema?: Record<string, any>;
  requiresApproval?: boolean;
  isEnabled?: boolean;
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
}

const TEMPLATE = /\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g;

export function validateTemplate(value: string, field: string) {
  if (value.includes('://')) throw ApiError.badRequest(`${field} must be a path, not a full URL`);
  // Remove valid placeholders; any leftover braces mean a malformed template.
  const stripped = value.replace(TEMPLATE, '');
  if (stripped.includes('{{') || stripped.includes('}}')) {
    throw ApiError.badRequest(`${field} contains an unclosed or invalid placeholder`);
  }
}

async function validatePathTemplate(path: string) {
  validateTemplate(path, 'Endpoint path');
  if (/[\\\s]/.test(path)) throw ApiError.badRequest('Endpoint path cannot contain spaces or backslashes');
}

export async function listActions(orgId: string, credentialId: string) {
  return withTenant({ orgId }, async (q) => {
    const credential = await q.query<any>(
      `SELECT id, integration_id FROM integration_credentials WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL`,
      [credentialId, orgId],
    );
    if (!credential.rows.length) throw ApiError.notFound('Connection not found');
    const { rows } = await q.query<any>(
      `SELECT id, key, name, description, method, path, headers, query, body, schema, requires_approval, is_enabled,
              created_at, updated_at
       FROM integration_actions WHERE credential_id = $1 AND org_id = $2 ORDER BY created_at`,
      [credentialId, orgId],
    );
    return rows.map((row: any) => ({
      id: row.id,
      key: row.key,
      name: row.name,
      description: row.description,
      method: row.method,
      path: row.path,
      headers: row.headers,
      query: row.query,
      body: row.body,
      schema: row.schema,
      requiresApproval: row.requires_approval,
      isEnabled: row.is_enabled,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  });
}

async function syncActionTool(q: Q, orgId: string, credentialId: string, actionId: string) {
  const { rows } = await q.query<any>(
    `SELECT a.*, c.integration_id FROM integration_actions a
     JOIN integration_credentials c ON c.id = a.credential_id
     WHERE a.id = $1 AND a.org_id = $2`,
    [actionId, orgId],
  );
  const action = rows[0];
  if (!action) return;
  const key = `custom_${slugify(action.key)}`.slice(0, 64);
  await q.query(
    `INSERT INTO tools (org_id, key, name, description, category, kind, schema, config, requires_approval, is_enabled, integration_id)
     VALUES ($1,$2,$3,$4,'Custom API','integration',$5,$6,$7,$8,$9)
     ON CONFLICT (COALESCE(org_id, '00000000-0000-0000-0000-000000000000'::uuid), key) DO UPDATE
       SET name = EXCLUDED.name, description = EXCLUDED.description, schema = EXCLUDED.schema,
           config = EXCLUDED.config, requires_approval = EXCLUDED.requires_approval,
           is_enabled = EXCLUDED.is_enabled, updated_at = now()`,
    [
      orgId,
      key,
      action.name,
      action.description,
      JSON.stringify(action.schema ?? { type: 'object', properties: {} }),
      JSON.stringify({ provider: 'custom_api', actionId: action.id, integrationId: action.integration_id }),
      action.requires_approval,
      action.is_enabled,
      action.integration_id,
    ],
  );
}

export async function createAction(orgId: string, userId: string, credentialId: string, input: ActionInput) {
  if (!input.name?.trim()) throw ApiError.badRequest('Action name is required');
  await validatePathTemplate(input.path || '/');
  const method = (input.method ?? 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw ApiError.badRequest('Unsupported HTTP method');
  const key = slugify(input.key || input.name);
  return withTenant({ orgId, userId }, async (q) => {
    const credential = await q.query<any>(
      `SELECT id, integration_id, status FROM integration_credentials WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL`,
      [credentialId, orgId],
    );
    if (!credential.rows.length) throw ApiError.notFound('Connection not found');
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO integration_actions
        (org_id, credential_id, integration_id, key, name, description, method, path, headers, query, body, schema, requires_approval, is_enabled, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
      [
        orgId,
        credentialId,
        credential.rows[0].integration_id,
        key,
        input.name.trim(),
        (input.description ?? input.name).trim(),
        method,
        input.path || '/',
        JSON.stringify(input.headers ?? {}),
        JSON.stringify(input.query ?? {}),
        input.body === undefined ? null : JSON.stringify(input.body),
        JSON.stringify(input.schema ?? { type: 'object', properties: {} }),
        input.requiresApproval ?? true,
        input.isEnabled ?? true,
        userId,
      ],
    );
    const actionId = rows[0]!.id;
    await syncActionTool(q, orgId, credentialId, actionId);
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'integration.action_created',
      resourceType: 'integration_action',
      resourceId: actionId,
      metadata: { credentialId, key, method },
    });
    return { id: actionId, key };
  });
}

export async function updateAction(orgId: string, userId: string, actionId: string, input: Partial<ActionInput>) {
  if (input.path) await validatePathTemplate(input.path);
  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM integration_actions WHERE id = $1 AND org_id = $2', [actionId, orgId]);
    const existing = rows[0];
    if (!existing) throw ApiError.notFound('Action not found');
    await q.query(
      `UPDATE integration_actions SET name = COALESCE($2, name), description = COALESCE($3, description),
              method = COALESCE($4, method), path = COALESCE($5, path), headers = COALESCE($6, headers),
              query = COALESCE($7, query), body = COALESCE($8, body), schema = COALESCE($9, schema),
              requires_approval = COALESCE($10, requires_approval), is_enabled = COALESCE($11, is_enabled), updated_at = now()
       WHERE id = $1`,
      [
        actionId,
        input.name?.trim() || null,
        input.description?.trim() || null,
        input.method ? input.method.toUpperCase() : null,
        input.path || null,
        input.headers ? JSON.stringify(input.headers) : null,
        input.query ? JSON.stringify(input.query) : null,
        input.body !== undefined ? JSON.stringify(input.body) : null,
        input.schema ? JSON.stringify(input.schema) : null,
        input.requiresApproval ?? null,
        input.isEnabled ?? null,
      ],
    );
    await syncActionTool(q, orgId, existing.credential_id, actionId);
    await recordAudit(q, { orgId, actorUserId: userId, action: 'integration.action_updated', resourceType: 'integration_action', resourceId: actionId });
    return { id: actionId };
  });
}

export async function deleteAction(orgId: string, userId: string, actionId: string) {
  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<any>('SELECT key FROM integration_actions WHERE id = $1 AND org_id = $2', [actionId, orgId]);
    if (!rows.length) throw ApiError.notFound('Action not found');
    await q.query('DELETE FROM integration_actions WHERE id = $1', [actionId]);
    await q.query('DELETE FROM tools WHERE org_id = $1 AND config->>\'actionId\' = $2', [orgId, actionId]);
    await recordAudit(q, { orgId, actorUserId: userId, action: 'integration.action_deleted', resourceType: 'integration_action', resourceId: actionId });
  });
}

function render(value: any, args: Record<string, any>): any {
  if (typeof value === 'string') {
    return value.replace(TEMPLATE, (_all, path: string) => {
      const resolved = path.split('.').reduce<any>((acc, key) => (acc == null ? undefined : acc[key]), args);
      return resolved === undefined || resolved === null ? '' : typeof resolved === 'object' ? JSON.stringify(resolved) : String(resolved);
    });
  }
  if (Array.isArray(value)) return value.map((item) => render(item, args));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, render(item, args)]));
  }
  return value;
}

export interface ActionRequestPreview {
  method: string;
  url: string;
  headers: Record<string, string>;
  safeHeaders: Record<string, string>;
  body: string | null;
}

/** Builds the outbound request for an action without performing it. */
export async function buildActionRequest(
  orgId: string,
  action: any,
  credentials: Record<string, any>,
  args: Record<string, any>,
): Promise<ActionRequestPreview> {
  const base = String(credentials.base_url ?? '').replace(/\/+$/, '');
  if (!base) throw ApiError.badRequest('This connection has no base URL configured');
  const path = render(action.path || '/', { organization_id: orgId, ...args });
  if (path.includes('://')) throw ApiError.badRequest('Action paths must be relative to the base URL');
  const url = new URL(`${base}${path.startsWith('/') ? '' : '/'}${path}`);
  for (const [key, value] of Object.entries(action.query ?? {})) {
    const rendered = String(render(value, { organization_id: orgId, ...args }));
    if (rendered) url.searchParams.set(key, rendered);
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(action.headers ?? {})) {
    const rendered = String(render(value, { organization_id: orgId, ...args }));
    if (rendered) headers[key] = rendered;
  }
  if (credentials.auth_header && credentials.auth_value) {
    headers[String(credentials.auth_header)] = String(credentials.auth_value);
  }
  const authType = String(credentials.auth_type ?? 'none');
  if (authType === 'bearer' && credentials.token) headers.authorization = `Bearer ${credentials.token}`;
  if (authType === 'api_key' && credentials.api_key) {
    const header = String(credentials.api_key_header || 'x-api-key');
    headers[header] = String(credentials.api_key);
  }
  if (authType === 'basic' && credentials.username) {
    headers.authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password ?? ''}`).toString('base64')}`;
  }
  let body: string | null = null;
  if (!['GET', 'HEAD', 'DELETE'].includes(String(action.method).toUpperCase())) {
    const payload = action.body === null || action.body === undefined ? args : render(action.body, { organization_id: orgId, ...args });
    body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    if (!headers['content-type']) headers['content-type'] = 'application/json';
  }
  const safeHeaders = Object.fromEntries(
    Object.entries(headers).filter(([key]) => !/authorization|api[-_]?key|token|secret|cookie/i.test(key)),
  );
  // `headers` (with auth) is what must be sent; `safeHeaders` is only for
  // display/preview. Reusing safeHeaders for the request was the bug that
  // stripped every custom API auth header.
  return { method: String(action.method).toUpperCase(), url: url.toString(), headers, safeHeaders, body };
}

export async function executeCustomApiAction(
  orgId: string,
  config: { credentialId: string; actionId: string },
  args: Record<string, any>,
  agentId?: string | null,
) {
  const { credential, action } = await withTenant({ orgId }, async (q) => {
    const credentialRows = await q.query<any>(
      `SELECT * FROM integration_credentials WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL`,
      [config.credentialId, orgId],
    );
    const actionRows = await q.query<any>(
      `SELECT * FROM integration_actions WHERE id = $1 AND org_id = $2 AND credential_id = $3`,
      [config.actionId, orgId, config.credentialId],
    );
    return { credential: credentialRows.rows[0], action: actionRows.rows[0] };
  });
  if (!credential || !action) throw ApiError.notFound('Integration action not found');
  // Agent permission is enforced by the Permission Service in the gateway.
  if (action.is_enabled === false) throw ApiError.badRequest('This action is disabled');
  const credentials = decryptJson<Record<string, any>>(credential.credentials_enc);
  const built = await buildActionRequest(orgId, action, credentials, args);
  const response = await safeFetch(built.url, {
    method: built.method,
    headers: built.headers,
    body: built.body ?? undefined,
    timeoutMs: 25000,
  });
  let parsed: unknown = response.body;
  if ((response.headers['content-type'] ?? '').includes('application/json')) {
    try {
      parsed = JSON.parse(response.body);
    } catch {
      parsed = response.body;
    }
  }
  await withTenant({ orgId }, async (q) => {
    await q.query('UPDATE integration_credentials SET last_used_at = now() WHERE id = $1', [credential.id]);
  });
  if (!response.ok) {
    throw ApiError.upstream(`Custom API returned HTTP ${response.status}: ${String(response.body).slice(0, 400)}`);
  }
  return { ok: true, status: response.status, data: parsed };
}

/** Runs a custom API action against live credentials for the test panel. */
export async function testAction(orgId: string, actionId: string, args: Record<string, any>) {
  const row = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM integration_actions WHERE id = $1 AND org_id = $2', [actionId, orgId]);
    return rows[0];
  });
  if (!row) throw ApiError.notFound('Action not found');
  const started = Date.now();
  try {
    const result = await executeCustomApiAction(orgId, { credentialId: row.credential_id, actionId }, args);
    return { ok: true, status: (result as any).status, data: (result as any).data, durationMs: Date.now() - started };
  } catch (error) {
    return { ok: false, error: (error as Error).message, durationMs: Date.now() - started };
  }
}

/* ---------------------------- tool synchronisation ------------------------- */

/**
 * Google Workspace exposes one named tool per operation (for example
 * google_sheets_create, google_sheets_append, google_drive_list). All tools
 * name the workspace integration only; the gateway resolves which connected
 * Google account to use at call time.
 */
async function syncGoogleWorkspaceTools(q: Q, orgId: string) {
  const integration = await q.query<{ name: string }>('SELECT name FROM integrations WHERE id = $1', ['google_workspace']);
  const integrationName = integration.rows[0]?.name ?? 'Google Workspace';
  const desired: string[] = [];
  for (const operation of googleOperations) {
    const key = googleToolKey(operation.key);
    desired.push(key);
    const required = Array.isArray((operation.schema as any).required) ? ((operation.schema as any).required as string[]) : [];
    const description = `${integrationName} tool — ${operation.description}${required.length ? ` Required arguments: ${required.join(', ')}.` : ''} Returns real data from the authorized Google account; never claim success without the tool result.`;
    await q.query(
      `INSERT INTO tools (org_id, key, name, description, category, kind, schema, config, is_system, is_enabled, integration_id, requires_approval)
       VALUES ($1,$2,$3,$4,'Google Workspace','integration',$5,$6,false,true,'google_workspace',$7)
       ON CONFLICT (COALESCE(org_id, '00000000-0000-0000-0000-000000000000'::uuid), key) DO UPDATE
         SET name = EXCLUDED.name, description = EXCLUDED.description, category = EXCLUDED.category,
             schema = EXCLUDED.schema, config = EXCLUDED.config, requires_approval = EXCLUDED.requires_approval,
             is_enabled = true, integration_id = 'google_workspace', updated_at = now()`,
      [
        orgId,
        key,
        operation.name,
        description,
        JSON.stringify(operation.schema),
        JSON.stringify({
          provider: 'native',
          integrationId: 'google_workspace',
          operation: operation.key,
          operations: [operation.key],
          outputSchema: operation.outputSchema,
          risk: operation.risk,
        }),
        operation.requiresApproval,
      ],
    );
  }
  await q.query(
    `DELETE FROM tools WHERE org_id = $1 AND integration_id = 'google_workspace' AND kind = 'integration' AND NOT (key = ANY($2::text[]))`,
    [orgId, desired],
  );
}

/** Creates/updates the single tool that exposes a credential connection. */
export async function syncCredentialTool(q: Q, orgId: string, credentialId: string) {
  const { rows } = await q.query<any>(
    `SELECT c.*, i.name AS integration_name, i.toolkit_slug FROM integration_credentials c
     JOIN integrations i ON i.id = c.integration_id WHERE c.id = $1 AND c.org_id = $2`,
    [credentialId, orgId],
  );
  const credential = rows[0];
  if (!credential) return;
  if (credential.mode === 'composio') return; // composio tools are selected explicitly
  if (credential.integration_id === 'custom_rest') return; // actions become tools
  if (credential.integration_id === 'google_workspace') {
    await syncGoogleWorkspaceTools(q, orgId);
    return;
  }
  const connector = CONNECTORS[credential.integration_id] ?? OAUTH_CONNECTORS[credential.integration_id];
  if (!connector?.operations?.length) return;

  const operations = connector.operations;
  const key = `${credential.integration_id}_${String(credential.name).replace(/[^a-z0-9]+/gi, '_').toLowerCase()}`.slice(0, 64);
  const schema = operations.length > 1
    ? {
        type: 'object',
        properties: {
          operation: { type: 'string', enum: operations.map((operation) => operation.key) },
          arguments: { type: 'object', description: 'Arguments for the selected operation' },
        },
        required: ['operation'],
      }
    : operations[0]!.schema;
  await q.query(
    `INSERT INTO tools (org_id, key, name, description, category, kind, schema, config, is_system, is_enabled, integration_id, requires_approval)
     VALUES ($1,$2,$3,$4,'Integrations','integration',$5,$6,false,true,$7,$8)
     ON CONFLICT (COALESCE(org_id, '00000000-0000-0000-0000-000000000000'::uuid), key) DO UPDATE
       SET name = EXCLUDED.name, description = EXCLUDED.description, schema = EXCLUDED.schema, config = EXCLUDED.config,
           is_enabled = true, updated_at = now()`,
    [
      orgId,
      key,
      `${credential.integration_name} — ${credential.name}`,
      `Connected ${credential.integration_name} integration. ${operations.map((operation) => `${operation.key}: ${operation.description}`).join(' ')}`,
      JSON.stringify(schema),
      JSON.stringify({
        provider: 'native',
        operations: operations.map((operation) => operation.key),
        integrationId: credential.integration_id,
      }),
      credential.integration_id,
      operations.some((operation) => ['send_email', 'post_message', 'create_issue', 'create_contact', 'create_event', 'append_row'].includes(operation.key)),
    ],
  );
}

export async function testConnection(orgId: string, userId: string, credentialId: string) {
  const credential = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM integration_credentials WHERE id = $1 AND org_id = $2', [credentialId, orgId]);
    return rows[0];
  });
  if (!credential) throw ApiError.notFound('Connection not found');
  if (credential.revoked_at) throw ApiError.badRequest('This connection was revoked');

  try {
    let message = 'Connection verified.';
    if (credential.mode === 'composio') {
      const account = await syncComposioConnection(orgId, credentialId);
      if (mapComposioAccountStatus(account.status) !== 'connected') {
        return {
          ok: false,
          message: `Composio reports this connection as ${account.status}${account.statusReason ? `: ${account.statusReason}` : ''}`,
        };
      }
      message = `Composio connection active${account.accountLabel ? ` as ${account.accountLabel}` : ''}.`;
    } else {
      const connector = CONNECTORS[credential.integration_id] ?? OAUTH_CONNECTORS[credential.integration_id];
      if (!connector) throw ApiError.badRequest('This integration is not implemented');
      let credentials = decryptJson<Record<string, any>>(credential.credentials_enc);
      if (credential.mode === 'oauth2') credentials = await ensureFreshCredentials(orgId, { ...credential, credentials });
      message = await connector.test(credentials);
    }
    await withTenant({ orgId, userId }, async (q) => {
      await q.query(
        `UPDATE integration_credentials SET status = 'connected', last_verified_at = now(), last_synced_at = now(),
                last_error = NULL, last_used_at = now(), updated_at = now() WHERE id = $1`,
        [credentialId],
      );
      await syncCredentialTool(q, orgId, credentialId);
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
      await q.query(
        `UPDATE integration_credentials SET status = 'error', last_error = $2, updated_at = now() WHERE id = $1`,
        [credentialId, message.slice(0, 500)],
      );
    });
    return { ok: false, message };
  }
}

export async function revokeConnection(orgId: string, userId: string, credentialId: string) {
  const credential = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM integration_credentials WHERE id = $1 AND org_id = $2', [credentialId, orgId]);
    return rows[0];
  });
  if (!credential) throw ApiError.notFound('Connection not found');

  if (credential.mode === 'composio' && credential.external_account_id) {
    try {
      await deleteConnectedAccount(credential.external_account_id);
    } catch {
      try {
        await revokeConnectedAccount(credential.external_account_id);
      } catch {
        /* the local revoke below still blocks agent access */
      }
    }
  } else if (credential.mode === 'oauth2') {
    const tokens = decryptJson<Record<string, any>>(credential.credentials_enc);
    if (tokens.access_token) await revokeOAuthToken(credential.integration_id, String(tokens.access_token));
    if (tokens.refresh_token && tokens.refresh_token !== tokens.access_token) {
      await revokeOAuthToken(credential.integration_id, String(tokens.refresh_token));
    }
  }

  await withTenant({ orgId, userId }, async (q) => {
    // Tools name the workspace integration, not a connection. If another
    // connected account for the same integration remains, keep the tools and
    // only remove custom actions owned by this connection.
    const remaining = await q.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM integration_credentials
       WHERE org_id = $1 AND integration_id = $2 AND revoked_at IS NULL AND id <> $3`,
      [orgId, credential.integration_id, credentialId],
    );
    const keepIntegrationTools = Number(remaining.rows[0]?.n ?? 0) > 0;
    if (keepIntegrationTools) {
      await q.query(
        `DELETE FROM tools WHERE org_id = $1 AND config->>'actionId' IN (
           SELECT id::text FROM integration_actions WHERE credential_id = $2)`,
        [orgId, credentialId],
      );
    } else {
      await q.query(
        `DELETE FROM tools WHERE org_id = $1 AND (
           (integration_id = $2 AND config->>'provider' IN ('native', 'composio'))
           OR config->>'actionId' IN (SELECT id::text FROM integration_actions WHERE credential_id = $3))`,
        [orgId, credential.integration_id, credentialId],
      );
    }
    // Remove any workspace preferred choice first; the foreign key also
    // cascades, but this keeps the intent explicit under row level security.
    await q.query('DELETE FROM workspace_preferred_connections WHERE org_id = $1 AND credential_id = $2', [orgId, credentialId]);
    await q.query('DELETE FROM integration_credentials WHERE id = $1 AND org_id = $2', [credentialId, orgId]);
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'integration.disconnected',
      resourceType: 'integration_credential',
      resourceId: credentialId,
      metadata: { integrationId: credential.integration_id, mode: credential.mode },
    });
  });
}

/* --------------------------- agent assignments ----------------------------- */

export async function assignedAgents(orgId: string, credentialId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows: conn } = await q.query<{ integration_id: string }>(
      'SELECT integration_id FROM integration_credentials WHERE id = $1 AND org_id = $2',
      [credentialId, orgId],
    );
    if (!conn.length) throw ApiError.notFound('Connection not found');
    const { rows } = await q.query<{ id: string; name: string; enabled: boolean }>(
      `SELECT a.id, a.name, aip.enabled
       FROM agents a
       JOIN agent_integration_permissions aip ON aip.agent_id = a.id AND aip.integration_id = $2 AND aip.deleted_at IS NULL
       WHERE a.org_id = $1 AND a.deleted_at IS NULL
       ORDER BY a.name`,
      [orgId, conn[0]!.integration_id],
    );
    return rows;
  });
}

export async function setConnectionAgents(
  orgId: string,
  userId: string,
  credentialId: string,
  agentIds: string[],
) {
  return withTenant({ orgId, userId }, async (q) => {
    const { rows: credRows } = await q.query<any>(
      `SELECT integration_id, status FROM integration_credentials WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL`,
      [credentialId, orgId],
    );
    const credential = credRows[0];
    if (!credential) throw ApiError.notFound('Connection not found');
    if (credential.status !== 'connected') throw ApiError.badRequest('Verify the connection before assigning it');
    const integrationId = credential.integration_id as string;
    const toolsResult = await q.query<{ id: string }>(
      `SELECT id FROM tools WHERE org_id = $1 AND integration_id = $2 AND is_enabled`,
      [orgId, integrationId],
    );
    const tools = toolsResult.rows;
    if (!tools.length) throw ApiError.badRequest('This connection has no enabled tools to assign');
    for (const agentId of agentIds) {
      const exists = await q.query('SELECT 1 FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [agentId, orgId]);
      if (!exists.rows.length) throw ApiError.badRequest('One of the selected agents is not in this workspace');
    }
    const toolIds = tools.map((tool: { id: string }) => tool.id);
    await q.query(`DELETE FROM agent_integration_permissions WHERE org_id = $1 AND integration_id = $2`, [orgId, integrationId]);
    for (const agentId of agentIds) {
      await q.query(
        `INSERT INTO agent_integration_permissions (org_id, agent_id, integration_id, enabled, created_by) VALUES ($1,$2,$3,true,$4) ON CONFLICT (agent_id, integration_id) DO UPDATE SET enabled = true, deleted_at = NULL, updated_at = now()`,
        [orgId, agentId, integrationId, userId],
      );
    }
    await q.query(
      `DELETE FROM agent_tools WHERE tool_id IN (SELECT id FROM tools WHERE org_id = $1 AND integration_id = $2) AND agent_id NOT IN (SELECT agent_id FROM agent_integration_permissions WHERE org_id = $1 AND integration_id = $2 AND enabled AND deleted_at IS NULL)`,
      [orgId, integrationId],
    );
    for (const agentId of agentIds) {
      for (const toolId of toolIds) {
        await q.query(
          `INSERT INTO agent_tools (org_id, agent_id, tool_id, enabled) VALUES ($1,$2,$3,true) ON CONFLICT (agent_id, tool_id) DO UPDATE SET enabled = true`,
          [orgId, agentId, toolId],
        );
      }
    }
    await recordAudit(q, {
      orgId, actorUserId: userId, action: 'integration.agents_assigned',
      resourceType: 'integration_credential', resourceId: credentialId, metadata: { agentIds, integrationId },
    });
    return { agents: agentIds.length, tools: toolIds.length };
  });
}

/* ------------------------------- monitoring -------------------------------- */

export interface ExecutionFilters {
  integrationId?: string;
  agentId?: string;
  status?: string;
  action?: string;
  from?: string;
  to?: string;
  limit?: number;
}

function argumentKeys(value: unknown): string[] {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return Object.keys(parsed as object).slice(0, 20);
  } catch {
    /* fall through */
  }
  return [];
}

export async function listIntegrationExecutions(orgId: string, filters: ExecutionFilters = {}) {
  return withTenant({ orgId }, async (q) => {
    const conditions = [`te.org_id = $1`, `t.kind = 'integration'`];
    const values: unknown[] = [orgId];
    const push = (sql: string, value: unknown) => {
      values.push(value);
      conditions.push(sql.replace('?', `$${values.length}`));
    };
    if (filters.integrationId) push(`t.integration_id = ?`, filters.integrationId);
    if (filters.agentId) push(`te.agent_id = ?`, filters.agentId);
    if (filters.status) push(`te.status = ?`, filters.status);
    if (filters.action) push(`te.tool_key ILIKE ?`, `%${filters.action}%`);
    if (filters.from && !Number.isNaN(Date.parse(filters.from))) push(`te.created_at >= ?`, filters.from);
    if (filters.to && !Number.isNaN(Date.parse(filters.to))) push(`te.created_at <= ?`, filters.to);
    const limit = Math.min(Math.max(Number(filters.limit ?? 100), 1), 300);
    values.push(limit);
    const { rows } = await q.query<any>(
      `SELECT te.id, te.tool_key, te.status, te.duration_ms, te.requires_approval,
              te.created_at, te.finished_at, te.agent_id, a.name AS agent_name,
              t.integration_id,
              i.name AS integration_name, i.provider
       FROM tool_executions te
       JOIN tools t ON t.id = te.tool_id
       JOIN integrations i ON i.id = t.integration_id
       LEFT JOIN agents a ON a.id = te.agent_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY te.created_at DESC
       LIMIT $${values.length}`,
      values,
    );
    const summary = await q.query<any>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE te.status = 'success')::int AS success,
              COUNT(*) FILTER (WHERE te.status = 'error')::int AS failed,
              COUNT(*) FILTER (WHERE te.status = 'pending_approval')::int AS pending,
              COALESCE(AVG(te.duration_ms) FILTER (WHERE te.duration_ms IS NOT NULL), 0)::int AS avg_ms
       FROM tool_executions te JOIN tools t ON t.id = te.tool_id
       WHERE te.org_id = $1 AND t.kind = 'integration'`,
      [orgId],
    );
    return {
      executions: rows.map((row: any) => ({
        id: row.id,
        toolKey: row.tool_key,
        status: row.status,
        // Tool arguments can carry emails/message bodies; never return them
        // to the browser. Only key names are surfaced.
        argumentKeys: argumentKeys(row.arguments),
        error: row.error,
        durationMs: row.duration_ms,
        requiresApproval: row.requires_approval,
        createdAt: row.created_at,
        finishedAt: row.finished_at,
        agentId: row.agent_id,
        agentName: row.agent_name,
        integrationId: row.integration_id,
        integrationName: row.integration_name,
        provider: row.provider,
      })),
      summary: {
        total: Number(summary.rows[0]?.total ?? 0),
        success: Number(summary.rows[0]?.success ?? 0),
        failed: Number(summary.rows[0]?.failed ?? 0),
        pending: Number(summary.rows[0]?.pending ?? 0),
        avgMs: Number(summary.rows[0]?.avg_ms ?? 0),
      },
    };
  });
}
