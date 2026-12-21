import { withTenant } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { beginComposioConnect, executeComposioAction, syncComposioConnection } from './integration-center.js';
import { loadCredential } from './integrations.js';
import { verifyAgent, verifyIntegration, verifyToolPermission } from '../lib/permissions.js';

/**
 * The Integration Gateway is the only thing an agent may talk to.
 *
 *   Agent -> Integration Gateway -> IntegrationProvider -> Composio -> Google / Slack / ...
 *
 * Agents never hold a Composio user id, a connected-account id, an access
 * token, or a provider URL. The gateway resolves the workspace, checks the
 * agent-level tool permission, then delegates to a provider adapter. The
 * provider key stored on the connection decides which adapter runs, so a
 * future NativeGoogleProvider, NativeMicrosoftProvider, ZapierProvider or
 * MCPProvider can be added without changing an agent, a tool, or a prompt.
 */

export type IntegrationProviderKey = 'composio' | 'native' | 'mcp' | 'custom_api';

export interface ProviderConnectionContext {
  workspaceId: string;
  userId: string;
  integrationId: string;
  credentialId: string;
  credentialName?: string | null;
}

export interface ProviderConnectStart {
  provider: IntegrationProviderKey;
  redirectUrl: string | null;
  state: string | null;
  expiresAt: string | null;
  meta?: Record<string, unknown>;
}

export interface ProviderStatus {
  provider: IntegrationProviderKey;
  connected: boolean;
  status: string;
  accountLabel: string | null;
  error: string | null;
}

export interface ExecuteRequest {
  workspaceId: string;
  agentId?: string | null;
  /** Resolved by the gateway. Agents pass integrationId, never a connection id. */
  credentialId?: string;
  integrationId?: string;
  toolSlug?: string;
  operation?: string;
  actionId?: string;
  args: Record<string, unknown> | null | undefined;
  meta?: Record<string, unknown>;
}

export interface IntegrationProvider {
  readonly key: IntegrationProviderKey;
  connect(ctx: ProviderConnectionContext): Promise<ProviderConnectStart>;
  disconnect(ctx: ProviderConnectionContext): Promise<{ ok: true }>;
  status(ctx: ProviderConnectionContext): Promise<ProviderStatus>;
  refresh(ctx: ProviderConnectionContext): Promise<ProviderStatus>;
  execute(req: ExecuteRequest): Promise<{ ok: boolean; data: unknown; error?: string; durationMs: number }>;
}

/** Internal detail about a credential, never returned to the browser. */
interface CredentialDetail {
  id: string;
  orgId: string;
  integrationId: string;
  provider: IntegrationProviderKey;
  mode: string;
  status: string;
  externalAccountId: string | null;
}

async function loadCredentialDetail(workspaceId: string, credentialId: string): Promise<CredentialDetail> {
  return withTenant({ orgId: workspaceId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT id, org_id, integration_id, provider, mode, status, external_account_id, revoked_at
       FROM integration_credentials WHERE id = $1 AND org_id = $2`,
      [credentialId, workspaceId],
    );
    const row = rows[0];
    if (!row || row.revoked_at) throw ApiError.notFound('Connection not found');
    return {
      id: row.id, orgId: row.org_id, integrationId: row.integration_id,
      provider: (row.provider ?? (row.mode === 'composio' ? 'composio' : 'native')) as IntegrationProviderKey,
      mode: row.mode, status: row.status, externalAccountId: row.external_account_id ?? null,
    };
  });
}

async function testComposioConnection(workspaceId: string, credentialId: string) {
  const account = await syncComposioConnection(workspaceId, credentialId);
  return {
    ok: account.status === 'ACTIVE',
    accountLabel: account.accountLabel ?? account.alias ?? null,
    message: account.status === 'ACTIVE' ? 'Composio connection active' : `Composio reports this connection as ${account.status}`,
  };
}

async function recordGatewayAudit(
  workspaceId: string,
  userId: string | null,
  action: string,
  credentialId: string,
  meta: Record<string, unknown> = {},
): Promise<void> {
  try {
    await withTenant({ orgId: workspaceId, userId: userId ?? undefined }, async (q) => {
      await recordAudit(q, {
        orgId: workspaceId,
        actorUserId: userId ?? undefined,
        action,
        resourceType: 'integration_credential',
        resourceId: credentialId,
        metadata: meta,
      });
    });
  } catch {
    /* audit failure must not break the tool call that already succeeded */
  }
}

/**
 * Permission Service. The two checks the spec requires, in one place:
 *  1. The agent belongs to this workspace (agent row exists under org_id,
 *     not soft-deleted).
 *  2. The agent is enabled for this workspace integration
 *     (agent_integration_permissions).
 *
 * Legacy agent_tools assignment still gates which tools an agent may call
 * at all (enforced by the tool engine), and an explicit deny in the old
 * per-connection tool_permissions (migration 031) still wins: it is the
 * stricter of the two records. A missing permission row denies by default
 * for agents; direct workspace calls (no agentId) are not agent calls.
 */
export type ProviderType = 'COMPOSIO' | 'GOOGLE_NATIVE' | 'MICROSOFT_NATIVE' | 'MCP' | 'ZAPIER' | 'NATIVE' | 'CUSTOM_API';

export function providerTypeOf(provider: string | null | undefined, mode?: string | null): ProviderType {
  const key = (provider ?? '').toLowerCase();
  if (key === 'composio' || mode === 'composio') return 'COMPOSIO';
  if (key === 'google_native') return 'GOOGLE_NATIVE';
  if (key === 'microsoft_native') return 'MICROSOFT_NATIVE';
  if (key === 'mcp') return 'MCP';
  if (key === 'zapier') return 'ZAPIER';
  if (key === 'custom_api') return 'CUSTOM_API';
  return 'NATIVE';
}

export interface AgentIntegrationPermissionRecord {
  id: string;
  agentId: string;
  integrationId: string;
  workspaceId: string;
  enabled: boolean;
  createdAt: string;
  createdBy: string | null;
}

export async function assertAgentIntegrationPermission(
  workspaceId: string,
  agentId: string | null | undefined,
  integrationId: string,
): Promise<void> {
  if (!agentId) return; // direct workspace calls (connection test) are not agent calls
  await verifyAgent({ workspaceId, agentId });
  await verifyToolPermission({ workspaceId, agentId, integrationId });
}

/** Legacy per-connection deny check kept for direct callers. */
export async function assertAgentToolPermission(
  workspaceId: string,
  agentId: string | null | undefined,
  credentialId: string,
): Promise<void> {
  if (!agentId) return; // direct workspace calls (connection test) are not agent calls
  const result = await withTenant({ orgId: workspaceId }, async (q) => {
    const { rows } = await q.query<{ allowed: boolean | null }>(
      `SELECT allowed FROM tool_permissions
       WHERE org_id = $1 AND agent_id = $2 AND credential_id = $3 AND deleted_at IS NULL`,
      [workspaceId, agentId, credentialId],
    );
    return rows[0]?.allowed ?? null;
  });
  if (result === false) {
    throw ApiError.forbidden('This agent is not permitted to use this connection. Ask a workspace admin to enable it for the agent.', 'agent_connection_denied');
  }
}

export async function setAgentIntegrationPermission(
  workspaceId: string,
  actorUserId: string,
  agentId: string,
  integrationId: string,
  enabled: boolean,
): Promise<void> {
  await withTenant({ orgId: workspaceId, userId: actorUserId }, async (q) => {
    const agent = await q.query('SELECT id FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [agentId, workspaceId]);
    if (!agent.rows.length) throw ApiError.notFound('Agent not found in this workspace');
    const integration = await q.query('SELECT id FROM integrations WHERE id = $1', [integrationId]);
    if (!integration.rows.length) throw ApiError.notFound('Unknown integration');
    await q.query(
      `INSERT INTO agent_integration_permissions (org_id, agent_id, integration_id, enabled, created_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (agent_id, integration_id) DO UPDATE
         SET enabled = EXCLUDED.enabled, created_by = EXCLUDED.created_by, deleted_at = NULL, updated_at = now()`,
      [workspaceId, agentId, integrationId, enabled, actorUserId],
    );
    await recordAudit(q, {
      orgId: workspaceId, actorUserId, action: enabled ? 'agent_integration_permission.granted' : 'agent_integration_permission.denied',
      resourceType: 'agent', resourceId: agentId, metadata: { integrationId, enabled },
    });
  });
}

export async function listAgentIntegrationPermissions(workspaceId: string, agentId: string): Promise<AgentIntegrationPermissionRecord[]> {
  return withTenant({ orgId: workspaceId }, async (q) => {
    const { rows } = await q.query(
      `SELECT id, agent_id, integration_id, org_id, enabled, created_at, created_by
       FROM agent_integration_permissions
       WHERE org_id = $1 AND agent_id = $2 AND deleted_at IS NULL
       ORDER BY created_at ASC`,
      [workspaceId, agentId],
    );
    return rows.map((row: any) => ({
      id: row.id, agentId: row.agent_id, integrationId: row.integration_id, workspaceId: row.org_id,
      enabled: row.enabled, createdAt: row.created_at, createdBy: row.created_by ?? null,
    }));
  });
}

export async function setAgentToolPermission(
  workspaceId: string,
  actorUserId: string,
  agentId: string,
  credentialId: string,
  allowed: boolean,
): Promise<void> {
  await loadCredentialDetail(workspaceId, credentialId);
  await withTenant({ orgId: workspaceId, userId: actorUserId }, async (q) => {
    const agent = await q.query('SELECT id FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [agentId, workspaceId]);
    if (!agent.rows.length) throw ApiError.notFound('Agent not found in this workspace');
    await q.query(
      `INSERT INTO tool_permissions (org_id, agent_id, credential_id, allowed, created_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (agent_id, credential_id) DO UPDATE
         SET allowed = EXCLUDED.allowed, created_by = EXCLUDED.created_by, deleted_at = NULL, updated_at = now()`,
      [workspaceId, agentId, credentialId, allowed, actorUserId],
    );
    // Keep the per-integration permission layer in sync: this legacy
    // per-connection choice maps to the integration it belongs to.
    const conn = await q.query<{ integration_id: string }>(
      'SELECT integration_id FROM integration_credentials WHERE id = $1 AND org_id = $2',
      [credentialId, workspaceId],
    );
    if (conn.rows.length) {
      await q.query(
        `INSERT INTO agent_integration_permissions (org_id, agent_id, integration_id, enabled, created_by)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (agent_id, integration_id) DO UPDATE SET enabled = EXCLUDED.enabled, created_by = EXCLUDED.created_by, deleted_at = NULL, updated_at = now()`,
        [workspaceId, agentId, conn.rows[0]!.integration_id, allowed, actorUserId],
      );
    }
    await recordAudit(q, {
      orgId: workspaceId, actorUserId, action: allowed ? 'tool_permission.granted' : 'tool_permission.denied',
      resourceType: 'agent', resourceId: agentId, metadata: { credentialId, allowed },
    });
  });
}

export async function listAgentToolPermissions(workspaceId: string, agentId: string) {
  return withTenant({ orgId: workspaceId }, async (q) => {
    const { rows } = await q.query(
      `SELECT tp.id, tp.agent_id, tp.credential_id, tp.allowed, tp.created_at, tp.updated_at,
              ic.integration_id, ic.name AS credential_name, ic.status
       FROM tool_permissions tp
       JOIN integration_credentials ic ON ic.id = tp.credential_id
       WHERE tp.org_id = $1 AND tp.agent_id = $2 AND tp.deleted_at IS NULL
       ORDER BY tp.created_at ASC`,
      [workspaceId, agentId],
    );
    return rows;
  });
}

/**
 * The hidden Composio provider. It owns every Composio fact: the platform
 * api key, the connected-account id, the workspace Composio user id and the
 * slug mapping. Nothing outside this class needs those values.
 *
 * The workspace's Composio user id is the workspace integration identity
 * (workspace_<uuid>) for workspace-scope connections, derived in
 * integration-center.composioUserId. A personal connection keeps the
 * member-scoped id. Either way the platform owner's account is never used:
 * beginComposioConnect requires a tenant user and a connected credential
 * row in the tenant workspace.
 */
class ComposioProvider implements IntegrationProvider {
  readonly key = 'composio' as const;

  async connect(ctx: ProviderConnectionContext): Promise<ProviderConnectStart> {
    const started = await beginComposioConnect({ orgId: ctx.workspaceId, ownership: 'org_workspace', userId: ctx.userId, toolkitSlug: ctx.integrationId });
    return {
      provider: this.key,
      redirectUrl: started.redirectUrl ?? null,
      state: started.connectedAccountId ?? null,
      expiresAt: null,
      meta: { connectedAccountId: started.connectedAccountId },
    };
  }

  async disconnect(ctx: ProviderConnectionContext): Promise<{ ok: true }> {
    const { revokeConnection } = await import('./integration-center.js');
    await revokeConnection(ctx.workspaceId, ctx.userId, ctx.credentialId);
    return { ok: true };
  }

  async status(ctx: ProviderConnectionContext): Promise<ProviderStatus> {
    const credential = await loadCredentialDetail(ctx.workspaceId, ctx.credentialId);
    if (credential.status !== 'connected') {
      return { provider: this.key, connected: false, status: credential.status, accountLabel: null, error: null };
    }
    try {
      const tested = await testComposioConnection(ctx.workspaceId, ctx.credentialId);
      return {
        provider: this.key,
        connected: tested.ok,
        status: tested.ok ? 'connected' : 'error',
        accountLabel: tested.accountLabel ?? null,
        error: tested.ok ? null : (tested.message ?? 'Connection is not active'),
      };
    } catch (error) {
      return { provider: this.key, connected: false, status: 'error', accountLabel: null, error: (error as Error).message };
    }
  }

  async refresh(ctx: ProviderConnectionContext): Promise<ProviderStatus> {
    // Composio refreshes its own OAuth tokens; refresh means re-verifying
    // the connected account and recording the new verified timestamp.
    return this.status(ctx);
  }

  async execute(req: ExecuteRequest) {
    if (!req.toolSlug) throw ApiError.badRequest('This integration tool has no action configured');
    const started = Date.now();
    const data = await executeComposioAction(
      req.workspaceId,
      { credentialId: req.credentialId!, toolSlug: req.toolSlug, version: req.meta?.version as string | undefined },
      (req.args ?? {}) as Record<string, any>,
      req.agentId ?? null,
    );
    await recordGatewayAudit(req.workspaceId, null, 'integration.executed', req.credentialId!, {
      provider: 'composio', toolSlug: req.toolSlug, agentId: req.agentId ?? null, ok: true, durationMs: Date.now() - started,
    });
    return { ok: true, data, durationMs: Date.now() - started };
  }
}

/** Native OAuth/provider adapter placeholder behind the same interface.
 *  Execution still routes through integrations.executeIntegrationOperation,
 *  which owns the native connectors; this class exists so a future
 *  NativeGoogleProvider / NativeMicrosoftProvider can replace that branch
 *  without an agent-visible change. */
class NativeProvider implements IntegrationProvider {
  readonly key = 'native' as const;
  async connect(): Promise<ProviderConnectStart> { throw ApiError.badRequest('Use the integration connect flow for this provider'); }
  async disconnect(ctx: ProviderConnectionContext): Promise<{ ok: true }> {
    const { revokeConnection } = await import('./integration-center.js');
    await revokeConnection(ctx.workspaceId, ctx.userId, ctx.credentialId);
    return { ok: true };
  }
  async status(ctx: ProviderConnectionContext): Promise<ProviderStatus> {
    const credential = await loadCredentialDetail(ctx.workspaceId, ctx.credentialId);
    return { provider: this.key, connected: credential.status === 'connected', status: credential.status, accountLabel: null, error: null };
  }
  async refresh(ctx: ProviderConnectionContext): Promise<ProviderStatus> { return this.status(ctx); }
  async execute(req: ExecuteRequest) {
    if (req.actionId) {
      const { executeCustomApiAction } = await import('./integration-center.js');
      const data = await executeCustomApiAction(req.workspaceId, { credentialId: req.credentialId!, actionId: req.actionId }, (req.args ?? {}) as Record<string, any>, req.agentId ?? null);
      return { ok: true, data, durationMs: 0 };
    }
    const { executeNativeOperation } = await import('./integrations.js');
    const data = await executeNativeOperation(req.workspaceId, { credentialId: req.credentialId! }, (req.args ?? {}) as Record<string, any>, req.agentId ?? null);
    return { ok: true, data, durationMs: 0 };
  }
}

const PROVIDERS: Record<string, IntegrationProvider> = {
  composio: new ComposioProvider(),
  native: new NativeProvider(),
  google_native: new NativeProvider(),
  microsoft_native: new NativeProvider(),
  mcp: new NativeProvider(),
  zapier: new NativeProvider(),
  custom_api: new NativeProvider(),
};

export function integrationProvider(key: IntegrationProviderKey | string): IntegrationProvider {
  return PROVIDERS[key];
}

export function providerForCredential(credential: { provider?: string | null; mode?: string | null }): IntegrationProvider {
  const key = (credential.provider ?? (credential.mode === 'composio' ? 'composio' : 'native')) as IntegrationProviderKey;
  return PROVIDERS[key] ?? PROVIDERS.native;
}

/**
 * The single entry point agents use. Resolution order:
 * workspace -> connection -> provider -> permission -> execute -> audit.
 * The agent never learns which provider ran.
 */
export async function executeViaGateway(req: ExecuteRequest): Promise<{ ok: boolean; data: unknown; error?: string; durationMs: number }> {
  const started = Date.now();
  if (req.integrationId && !req.credentialId) await verifyIntegration({ workspaceId: req.workspaceId, integrationId: req.integrationId });
  const credentialId = req.credentialId ?? await resolveWorkspaceConnection(req.workspaceId, req.integrationId, req.agentId);
  const credential = await loadCredential(req.workspaceId, credentialId);
  const integrationId = req.integrationId ?? (credential as any).integration_id;
  const provider = req.actionId
    ? PROVIDERS.custom_api
    : providerForCredential({ provider: (credential as any).provider, mode: (credential as any).mode });
  await assertAgentIntegrationPermission(req.workspaceId, req.agentId, integrationId);
  const normalized: ExecuteRequest = { ...req, credentialId, integrationId };
  const result = (await provider.execute(normalized)) as { ok: boolean; data: unknown; error?: string; durationMs: number };
  await recordGatewayAudit(req.workspaceId, null, 'integration.executed', credentialId, {
    provider: provider.key, providerType: providerTypeOf((credential as any).provider, (credential as any).mode),
    integrationId, toolSlug: req.toolSlug, agentId: req.agentId ?? null, ok: result.ok, durationMs: result.durationMs,
  });
  return { ok: result.ok, data: result.data, error: result.error, durationMs: result.durationMs ?? (Date.now() - started) };
}

/**
 * Resolve the workspace-owned connection for an integration at call time.
 * Prefers the most recently verified connected row; falls back to any
 * connected row. Agents never see this id.
 */
export async function resolveWorkspaceConnection(
  workspaceId: string,
  integrationId?: string | null,
  agentId?: string | null,
): Promise<string> {
  if (!integrationId) throw ApiError.badRequest('No integration specified for this tool');
  return withTenant({ orgId: workspaceId }, async (q) => {
    // An agent may be configured to use a specific connected account when
    // the workspace has several accounts for one integration.
    if (agentId) {
      const preferred = await q.query<{ id: string }>(
        `SELECT c.id FROM agent_integration_permissions aip
         JOIN integration_credentials c ON c.id = aip.preferred_credential_id
         WHERE aip.org_id = $1 AND aip.agent_id = $2 AND aip.integration_id = $3
           AND aip.deleted_at IS NULL AND c.org_id = $1 AND c.integration_id = $3
           AND c.revoked_at IS NULL AND c.status = 'connected'
         LIMIT 1`,
        [workspaceId, agentId, integrationId],
      );
      if (preferred.rows.length) return preferred.rows[0]!.id;
    }
    const { rows } = await q.query<{ id: string }>(
      `SELECT id FROM integration_credentials
       WHERE org_id = $1 AND integration_id = $2 AND revoked_at IS NULL AND status = 'connected'
       ORDER BY (last_verified_at IS NULL), last_verified_at DESC NULLS LAST, created_at DESC
       LIMIT 1`,
      [workspaceId, integrationId],
    );
    if (!rows.length) throw new ApiError(409, 'This workspace has no connected account for that integration. Ask a workspace admin to connect it.', 'integration_not_connected', undefined, 'integration_not_connected');
    return rows[0]!.id;
  });
}

/** Chooses which connected account an agent uses for an integration. */
export async function setAgentPreferredConnection(
  workspaceId: string,
  actorUserId: string,
  agentId: string,
  integrationId: string,
  credentialId: string | null,
): Promise<void> {
  await withTenant({ orgId: workspaceId, userId: actorUserId }, async (q) => {
    const agent = await q.query('SELECT id FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [agentId, workspaceId]);
    if (!agent.rows.length) throw ApiError.notFound('Agent not found in this workspace');
    if (credentialId) {
      const credential = await q.query(
        `SELECT id FROM integration_credentials
         WHERE id = $1 AND org_id = $2 AND integration_id = $3 AND revoked_at IS NULL`,
        [credentialId, workspaceId, integrationId],
      );
      if (!credential.rows.length) throw ApiError.notFound('That connected account does not belong to this workspace and integration');
    }
    await q.query(
      `INSERT INTO agent_integration_permissions (org_id, agent_id, integration_id, enabled, preferred_credential_id, created_by)
       VALUES ($1,$2,$3,true,$4,$5)
       ON CONFLICT (agent_id, integration_id) DO UPDATE
         SET preferred_credential_id = EXCLUDED.preferred_credential_id, updated_at = now()`,
      [workspaceId, agentId, integrationId, credentialId, actorUserId],
    );
    await recordAudit(q, {
      orgId: workspaceId, actorUserId, action: 'agent_integration_permission.preferred_account_set',
      resourceType: 'agent', resourceId: agentId, metadata: { integrationId, credentialId },
    });
  });
}
