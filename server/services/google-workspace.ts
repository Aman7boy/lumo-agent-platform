import { dbQuery, withTenant } from '../db/index.js';
import { decryptJson, encryptJson } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { refreshAccessToken, oauthScopesFor } from '../lib/oauth.js';
import {
  beginOAuth,
  connectionScopeOf,
  ensureFreshCredentials,
  isUserScopedConnectionScope,
  parseMetadata,
  revokeConnection,
  testConnection,
  syncCredentialTool,
} from './integration-center.js';
import { googleWorkspaceConnector } from './google-connectors.js';
import {
  getGoogleRuntime,
  publicGoogleConfig,
  refreshGoogleRuntime,
  type GoogleRuntime,
} from './google-workspace-config.js';

/**
 * Tenant Google Workspace connections. A connection is owned by one
 * organization; every read/write below runs through withTenant so PostgreSQL
 * RLS scopes it to that organization, and every query also filters org_id.
 */

const INTEGRATION_ID = 'google_workspace';

export type GoogleWorkspaceStatus =
  | 'not_configured'
  | 'incomplete'
  | 'ready_to_connect'
  | 'connected'
  | 'token_expired'
  | 'connection_error'
  | 'disabled';

export interface GoogleConnectionView {
  id: string;
  integrationId: string;
  accountEmail: string | null;
  accountId: string | null;
  name: string;
  status: string;
  tokenStatus: 'valid' | 'expired' | 'unknown';
  tokenExpiresAt: string | null;
  scopes: string[];
  connectionScope: string;
  ownerUserId: string | null;
  ownerName: string | null;
  lastSyncedAt: string | null;
  lastVerifiedAt: string | null;
  lastUsedAt: string | null;
  lastError: string | null;
  createdAt: string;
  agents: { id: string; name: string; preferred: boolean }[];
}

function tokenStatusOf(status: string, tokenExpiresAt: string | null): 'valid' | 'expired' | 'unknown' {
  if (status === 'error') return 'unknown';
  if (!tokenExpiresAt) return 'valid';
  return new Date(tokenExpiresAt).getTime() < Date.now() ? 'expired' : 'valid';
}

export async function listGoogleConnections(orgId: string, userId?: string | null): Promise<GoogleConnectionView[]> {
  const { rows, agents } = await withTenant({ orgId }, async (q) => {
    const rows = await q.query<any>(
      `SELECT id, integration_id, name, status, account_label, scopes, token_expires_at, last_synced_at,
              last_verified_at, last_used_at, last_error, created_at, created_by, metadata, external_account_id
       FROM integration_credentials
       WHERE org_id = $1 AND integration_id = $2 AND revoked_at IS NULL
         AND ($3::text IS NULL
              OR COALESCE(metadata->'ownership'->>'ownership', metadata->>'connectionScope', 'org_workspace') NOT IN ('personal', 'org_member')
              OR created_by::text = $3)
       ORDER BY created_at DESC`,
      [orgId, INTEGRATION_ID, userId ?? null],
    );
    const agents = await q.query<{ agent_id: string; name: string; preferred_credential_id: string | null }>(
      `SELECT a.id AS agent_id, a.name, aip.preferred_credential_id
       FROM agents a
       JOIN agent_integration_permissions aip ON aip.agent_id = a.id AND aip.integration_id = $2
        AND aip.deleted_at IS NULL AND aip.enabled = true
       WHERE a.org_id = $1 AND a.deleted_at IS NULL
       ORDER BY a.name`,
      [orgId, INTEGRATION_ID],
    );
    return { rows: rows.rows, agents: agents.rows };
  });

  const ownerNames = new Map<string, string>();
  for (const id of new Set(rows.map((row: any) => row.created_by).filter(Boolean))) {
    const owner = (await dbQuery<{ name: string }>('SELECT name FROM users WHERE id = $1', [id])).rows[0];
    if (owner?.name) ownerNames.set(String(id), owner.name);
  }

  return rows.map((row: any) => {
    const metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata || '{}') : row.metadata ?? {};
    return {
      id: row.id,
      integrationId: row.integration_id,
      accountEmail: row.account_label ?? null,
      accountId: metadata.external_id ?? row.external_account_id ?? null,
      name: row.name,
      status: row.status,
      tokenStatus: tokenStatusOf(row.status, row.token_expires_at),
      tokenExpiresAt: row.token_expires_at ?? null,
      scopes: row.scopes ?? [],
      connectionScope: metadata.connectionScope ?? 'org_workspace',
      ownerUserId: row.created_by ?? null,
      ownerName: row.created_by ? ownerNames.get(String(row.created_by)) ?? null : null,
      lastSyncedAt: row.last_synced_at ?? null,
      lastVerifiedAt: row.last_verified_at ?? null,
      lastUsedAt: row.last_used_at ?? null,
      lastError: row.last_error ?? null,
      createdAt: row.created_at,
      agents: agents
        .filter((agent) => agent.preferred_credential_id === row.id)
        .map((agent) => ({ id: agent.agent_id, name: agent.name, preferred: true })),
    };
  });
}

export function overallStatus(runtime: GoogleRuntime, connections: GoogleConnectionView[]): GoogleWorkspaceStatus {
  if (!runtime.enabled) return 'disabled';
  if (!runtime.configured) return 'not_configured';
  if (!runtime.complete) return 'incomplete';
  if (connections.some((connection) => connection.status === 'connected')) return 'connected';
  if (connections.some((connection) => connection.status === 'error')) return 'connection_error';
  if (connections.some((connection) => connection.tokenStatus === 'expired')) return 'token_expired';
  return 'ready_to_connect';
}

export async function getGoogleWorkspaceStatus(orgId: string, userId?: string | null) {
  const runtime = await refreshGoogleRuntime();
  const connections = await listGoogleConnections(orgId, userId);
  const status = overallStatus(runtime, connections);
  const enabledScopes = oauthScopesFor(INTEGRATION_ID);
  return {
    status,
    configuration: publicGoogleConfig(runtime),
    connectionSummary: {
      total: connections.length,
      connected: connections.filter((connection) => connection.status === 'connected').length,
      errors: connections.filter((connection) => connection.status === 'error').length,
      expired: connections.filter((connection) => connection.tokenStatus === 'expired').length,
      lastSyncedAt:
        connections
          .map((connection) => connection.lastSyncedAt)
          .filter(Boolean)
          .sort()
          .reverse()[0] ?? null,
    },
    scopes: enabledScopes,
    sheetsApiEnabled: runtime.sheetsApiEnabled,
    driveApiEnabled: runtime.driveApiEnabled,
    connections,
  };
}

export async function startGoogleConnect(
  orgId: string,
  userId: string,
  input: { returnPath?: string | null; connectionScope?: 'personal' | 'org_member' | 'org_workspace' } = {},
) {
  const runtime = await refreshGoogleRuntime();
  if (!runtime.enabled) throw ApiError.forbidden('Google Workspace is disabled by the platform owner.', 'integration_disabled_globally');
  if (!runtime.configured) throw ApiError.badRequest('Google Workspace is not configured yet. Ask the platform owner to complete Google configuration.');
  if (!runtime.complete) {
    throw ApiError.badRequest(`Google configuration is incomplete: ${runtime.missingFields.map((field) => field.label).join('; ')}`);
  }
  if (!runtime.sheetsApiEnabled && !runtime.driveApiEnabled) throw ApiError.badRequest('Google Sheets and Google Drive are both disabled in platform configuration.');
  return beginOAuth(
    orgId,
    userId,
    INTEGRATION_ID,
    input.returnPath ?? '/app/integrations/google-workspace',
    input.connectionScope ?? 'org_workspace',
  );
}

export async function testGoogleAccount(orgId: string, userId: string, credentialId: string) {
  return testConnection(orgId, userId, credentialId);
}

export async function refreshGoogleAccount(orgId: string, userId: string, credentialId: string) {
  const credential = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT id, integration_id, credentials_enc, token_expires_at FROM integration_credentials
       WHERE id = $1 AND org_id = $2 AND integration_id = $3 AND revoked_at IS NULL`,
      [credentialId, orgId, INTEGRATION_ID],
    );
    return rows[0] ?? null;
  });
  if (!credential) throw ApiError.notFound('Google connection not found');
  const tokens = decryptJson<Record<string, any>>(credential.credentials_enc);
  if (!tokens.refresh_token) {
    throw ApiError.badRequest('This connection has no refresh token. Reconnect the Google account to grant offline access.');
  }
  const refreshed = await refreshAccessToken(INTEGRATION_ID, String(tokens.refresh_token));
  const next = {
    access_token: refreshed.accessToken,
    refresh_token: refreshed.refreshToken ?? tokens.refresh_token,
    token_type: refreshed.tokenType,
    scope: refreshed.scope ?? tokens.scope,
  };
  await withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `UPDATE integration_credentials SET credentials_enc = $2, token_expires_at = $3, status = 'connected',
              last_error = NULL, updated_at = now() WHERE id = $1`,
      [credentialId, encryptJson(next), refreshed.expiresAt],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'google_workspace.token_refreshed',
      resourceType: 'integration_credential',
      resourceId: credentialId,
    });
  });
  return { ok: true, tokenExpiresAt: refreshed.expiresAt };
}

export async function disconnectGoogleAccount(orgId: string, userId: string, credentialId: string) {
  await revokeConnection(orgId, userId, credentialId);
  return { ok: true };
}

async function loadUsableConnection(orgId: string, credentialId: string, userId?: string | null) {
  const credential = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT id, integration_id, status, credentials_enc, token_expires_at, created_by, metadata FROM integration_credentials
       WHERE id = $1 AND org_id = $2 AND integration_id = $3 AND revoked_at IS NULL`,
      [credentialId, orgId, INTEGRATION_ID],
    );
    return rows[0] ?? null;
  });
  if (!credential) throw ApiError.notFound('Google connection not found');
  const scope = connectionScopeOf(parseMetadata(credential.metadata));
  if (isUserScopedConnectionScope(scope) && (!userId || credential.created_by !== userId)) {
    throw ApiError.forbidden('This account belongs to another user.', 'connection_user_mismatch');
  }
  if (credential.status !== 'connected') {
    throw ApiError.badRequest(`This Google connection is ${credential.status}. Test or reconnect it first.`);
  }
  return credential;
}

/** Runs a Google operation for the UI (browse Drive, list Sheets) on one connection. */
export async function runGoogleConnectionOperation(
  orgId: string,
  credentialId: string,
  operation: string,
  args: Record<string, unknown> = {},
  userId?: string | null,
) {
  const credential = await loadUsableConnection(orgId, credentialId, userId);
  let tokens = decryptJson<Record<string, any>>(credential.credentials_enc);
  tokens = await ensureFreshCredentials(orgId, {
    id: credential.id,
    integration_id: credential.integration_id,
    credentials: tokens,
    token_expires_at: credential.token_expires_at ?? null,
  });
  const result = await googleWorkspaceConnector.execute(tokens, operation, args);
  await withTenant({ orgId, userId: userId ?? undefined }, async (q) => {
    await q.query(
      `UPDATE integration_credentials SET last_used_at = now(), last_synced_at = now(), updated_at = now() WHERE id = $1`,
      [credentialId],
    );
  });
  return result;
}

export async function listAgentGoogleAccess(orgId: string, userId?: string | null) {
  const connections = await listGoogleConnections(orgId, userId);
  const agents = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT a.id, a.name, a.status,
              COALESCE(aip.enabled, false) AS enabled,
              aip.preferred_credential_id,
              (SELECT COUNT(*)::int FROM agent_tools at JOIN tools t ON t.id = at.tool_id
                WHERE at.agent_id = a.id AND t.integration_id = $2 AND at.enabled) AS tool_count
       FROM agents a
       LEFT JOIN agent_integration_permissions aip ON aip.agent_id = a.id AND aip.integration_id = $2 AND aip.deleted_at IS NULL
       WHERE a.org_id = $1 AND a.deleted_at IS NULL
       ORDER BY a.name`,
      [orgId, INTEGRATION_ID],
    );
    return rows;
  });
  return {
    agents: agents.map((row: any) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      enabled: Boolean(row.enabled),
      preferredCredentialId: row.preferred_credential_id ?? null,
      preferredAccountEmail:
        connections.find((connection) => connection.id === row.preferred_credential_id)?.accountEmail ?? null,
      toolCount: Number(row.tool_count ?? 0),
    })),
    connections: connections.map((connection) => ({ id: connection.id, accountEmail: connection.accountEmail, status: connection.status })),
  };
}

export async function setAgentGoogleAccess(
  orgId: string,
  userId: string,
  agentId: string,
  input: { enabled: boolean; credentialId?: string | null },
) {
  await withTenant({ orgId, userId }, async (q) => {
    const agent = await q.query('SELECT id FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [agentId, orgId]);
    if (!agent.rows.length) throw ApiError.notFound('Agent not found in this workspace');
    if (input.credentialId) {
      const credential = await q.query<{ created_by: string | null; metadata: unknown }>(
        `SELECT created_by, metadata FROM integration_credentials WHERE id = $1 AND org_id = $2 AND integration_id = $3 AND revoked_at IS NULL`,
        [input.credentialId, orgId, INTEGRATION_ID],
      );
      if (!credential.rows.length) throw ApiError.notFound('That Google account does not belong to this workspace');
      const scope = connectionScopeOf(parseMetadata(credential.rows[0]!.metadata));
      if (isUserScopedConnectionScope(scope) && credential.rows[0]!.created_by !== userId) {
        throw ApiError.forbidden('This personal account belongs to another user and cannot be assigned to an agent.', 'connection_user_mismatch');
      }
    }
    const previous = await q.query<{ preferred_credential_id: string | null }>(
      `SELECT preferred_credential_id FROM agent_integration_permissions
       WHERE org_id = $1 AND agent_id = $2 AND integration_id = $3 AND deleted_at IS NULL`,
      [orgId, agentId, INTEGRATION_ID],
    );
    const preferred = input.credentialId !== undefined ? input.credentialId : input.enabled ? previous.rows[0]?.preferred_credential_id ?? null : null;
    await q.query(
      `INSERT INTO agent_integration_permissions (org_id, agent_id, integration_id, enabled, preferred_credential_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (agent_id, integration_id) DO UPDATE
         SET enabled = EXCLUDED.enabled, preferred_credential_id = EXCLUDED.preferred_credential_id,
             deleted_at = NULL, updated_at = now()`,
      [orgId, agentId, INTEGRATION_ID, input.enabled, input.enabled ? preferred : null, userId],
    );
    // Every Google Workspace tool is one agent tool row; enabling the
    // integration assigns all of them, disabling removes them.
    if (input.enabled) {
      const tools = await q.query<{ id: string }>(
        `SELECT id FROM tools WHERE org_id = $1 AND integration_id = $2 AND is_enabled = true`,
        [orgId, INTEGRATION_ID],
      );
      for (const tool of tools.rows) {
        await q.query(
          `INSERT INTO agent_tools (org_id, agent_id, tool_id, enabled) VALUES ($1,$2,$3,true)
           ON CONFLICT (agent_id, tool_id) DO UPDATE SET enabled = true`,
          [orgId, agentId, tool.id],
        );
      }
    } else {
      await q.query(
        `DELETE FROM agent_tools WHERE agent_id = $1 AND tool_id IN (
           SELECT id FROM tools WHERE org_id = $2 AND integration_id = $3)`,
        [agentId, orgId, INTEGRATION_ID],
      );
    }
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: input.enabled ? 'google_workspace.agent_access_enabled' : 'google_workspace.agent_access_disabled',
      resourceType: 'agent',
      resourceId: agentId,
      metadata: { integrationId: INTEGRATION_ID, credentialId: input.enabled ? preferred : null },
    });
  });
  // Make sure the workspace tool rows exist even if the last account was
  // connected before this feature was deployed.
  const connections = await withTenant({ orgId }, async (q) =>
    q.query<{ id: string }>(
      `SELECT id FROM integration_credentials WHERE org_id = $1 AND integration_id = $2 AND revoked_at IS NULL LIMIT 1`,
      [orgId, INTEGRATION_ID],
    ),
  );
  if (connections.rows.length) {
    await withTenant({ orgId, userId }, async (q) => syncCredentialTool(q, orgId, connections.rows[0]!.id));
  }
  return listAgentGoogleAccess(orgId, userId);
}

export async function googleWorkspaceRuntimeForOrg(orgId: string, userId?: string | null) {
  await getGoogleRuntime().catch(() => null);
  return getGoogleWorkspaceStatus(orgId, userId);
}
