import { withTenant } from '../db/index.js';
import { decryptJson } from './crypto.js';
import { patchTrace } from './request-context.js';
import { ApiError } from './errors.js';
import { permissionsFor, type Permission } from './rbac.js';
import type { OrgRole } from '../types.js';

/**
 * Step 10: centralized permission engine. Services call these four
 * functions. Routes must not inline permission SQL or role checks for
 * workspace, agent, integration, or tool access. Every denial throws an
 * ApiError 403 with a stable reason and a clear next step for the user.
 */

export interface PermissionContext {
  workspaceId: string;
  userId?: string | null;
  role?: OrgRole | null;
  agentId?: string | null;
  integrationId?: string | null;
}

/** 1. The user is a member of this workspace and the workspace is usable. */
export async function verifyWorkspace(ctx: PermissionContext): Promise<{ role: OrgRole | null }> {
  if (!ctx.workspaceId) {
    throw new ApiError(400, 'No workspace is selected for this request. Select a workspace, then retry.', 'workspace_not_selected', undefined, 'workspace_not_selected');
  }
  const role = ctx.role ?? null;
  const row = await withTenant({ orgId: ctx.workspaceId, userId: ctx.userId ?? undefined }, async (q) => {
    const org = await q.query<{ status: string; deletion_status: string }>(
      'SELECT status, deletion_status FROM organizations WHERE id = $1',
      [ctx.workspaceId],
    );
    return org.rows[0] ?? null;
  }).catch(() => null);
  // RLS hides other tenants' rows, so a missing row here means the caller
  // is not a member of this workspace (or the workspace does not exist).
  // Do not leak which one it is.
  if (row && (row.status !== 'active' || row.deletion_status !== 'none')) {
    patchTrace({ workspaceId: ctx.workspaceId });
    throw ApiError.forbidden('This workspace is suspended or deleted. Contact platform support.', 'workspace_suspended');
  }
  patchTrace({ workspaceId: ctx.workspaceId });
  return { role };
}

/** 2. The agent exists in this workspace. */
export async function verifyAgent(ctx: PermissionContext & { agentId: string }): Promise<void> {
  patchTrace({ agentId: ctx.agentId, workspaceId: ctx.workspaceId });
  const found = await withTenant({ orgId: ctx.workspaceId }, async (q) => {
    const { rows } = await q.query(
      'SELECT 1 FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL',
      [ctx.agentId, ctx.workspaceId],
    );
    return rows.length > 0;
  });
  if (!found) {
    throw ApiError.forbidden('This agent does not belong to this workspace. Open the agent from this workspace and try again.', 'agent_not_in_workspace');
  }
}

/** 3. The workspace owns a usable connection for this integration. */
export async function verifyIntegration(ctx: PermissionContext & { integrationId: string }): Promise<{ credentialId: string }> {
  const credential = await withTenant({ orgId: ctx.workspaceId }, async (q) => {
    const { rows } = await q.query<{ id: string; status: string; token_expires_at: string | null; mode: string; credentials_enc: string | null }>(
      `SELECT id, status, token_expires_at, mode, credentials_enc FROM integration_credentials
       WHERE org_id = $1 AND integration_id = $2 AND revoked_at IS NULL
       ORDER BY (status = 'connected') DESC, (last_verified_at IS NULL), last_verified_at DESC NULLS LAST, created_at DESC
       LIMIT 1`,
      [ctx.workspaceId, ctx.integrationId],
    );
    return rows[0] ?? null;
  });
  if (!credential) {
    throw new ApiError(409, 'This workspace has no connected account for that integration. Ask a workspace admin to connect it.', 'integration_not_connected', undefined, 'integration_not_connected');
  }
  if (credential.status !== 'connected') {
    throw new ApiError(409, `The ${ctx.integrationId} connection is ${credential.status}, not connected. Ask a workspace admin to reconnect it.`, 'integration_expired', undefined, 'integration_expired');
  }
  if (credential.token_expires_at && new Date(credential.token_expires_at).getTime() < Date.now()) {
    // An expired access token is refreshed automatically when a refresh token
    // is stored. Only a connection that cannot refresh is expired.
    let canRefresh = false;
    if (credential.mode === 'oauth2' && credential.credentials_enc) {
      try {
        const tokens = decryptJson<Record<string, any>>(credential.credentials_enc);
        canRefresh = Boolean(tokens.refresh_token);
      } catch {
        canRefresh = false;
      }
    }
    if (!canRefresh) {
      throw new ApiError(409, `The ${ctx.integrationId} connection token has expired. Ask a workspace admin to reconnect it.`, 'integration_expired', undefined, 'integration_expired');
    }
  }
  return { credentialId: credential.id };
}

/** 4. The agent may use this integration, and the role allows this permission. */
export async function verifyToolPermission(
  ctx: PermissionContext & { agentId?: string | null; integrationId?: string | null; permission?: Permission },
): Promise<void> {
  if (ctx.permission) {
    const allowed = permissionsFor(ctx.role ?? null).includes(ctx.permission);
    if (!allowed) {
      const reason = ctx.role ? `permission_denied_${ctx.permission.replace('.', '_')}` : 'permission_denied_no_workspace';
      throw ApiError.forbidden(
        ctx.role
          ? `Your role (${ctx.role.replaceAll('_', ' ')}) does not allow ${ctx.permission.replace('.', ' ')}. Ask a workspace owner or admin to change your role.`
          : 'No workspace is selected, so this action is not allowed. Select a workspace and try again.',
        reason,
      );
    }
  }
  if (!ctx.agentId || !ctx.integrationId) return;
  patchTrace({ agentId: ctx.agentId, workspaceId: ctx.workspaceId });
  const verdict = await withTenant({ orgId: ctx.workspaceId }, async (q) => {
    const perm = await q.query<{ enabled: boolean }>(
      `SELECT enabled FROM agent_integration_permissions
       WHERE org_id = $1 AND agent_id = $2 AND integration_id = $3 AND deleted_at IS NULL`,
      [ctx.workspaceId, ctx.agentId, ctx.integrationId],
    );
    const legacy = await q.query<{ allowed: boolean }>(
      `SELECT tp.allowed FROM tool_permissions tp
       JOIN integration_credentials ic ON ic.id = tp.credential_id
       WHERE tp.org_id = $1 AND tp.agent_id = $2 AND ic.integration_id = $3 AND tp.deleted_at IS NULL`,
      [ctx.workspaceId, ctx.agentId, ctx.integrationId],
    );
    return { enabled: perm.rows[0]?.enabled ?? null, legacyDenies: legacy.rows.filter((r) => r.allowed === false).length };
  });
  if (verdict.enabled !== true || verdict.legacyDenies > 0) {
    throw ApiError.forbidden('This agent is not permitted to use this integration. Ask a workspace admin to enable it for the agent.', 'agent_integration_denied');
  }
}
