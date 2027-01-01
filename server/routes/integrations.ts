import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, ApiError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import { config } from '../config.js';
import {
  availableComposioActions,
  composioCatalogHealth,
  beginComposioConnect,
  beginOAuth,
  completeComposioCallback,
  completeOAuth,
  diagnostics,
  getProviderDiagnostics,
  createAction,
  deleteAction,
  getCatalog,
  getCatalogDetail,
  getConnectionAccess,
  listActions,
  listConnections,
  listIntegrationExecutions,
  revokeConnection,
  saveCredentialConnection,
  setComposioActions,
  setConnectionAgents,
  testAction,
  testConnection,
  updateAction,
} from '../services/integration-center.js';
import {
  listAgentToolPermissions,
  setAgentToolPermission,
  listAgentIntegrationPermissions,
  setAgentIntegrationPermission,
  setWorkspacePreferredCredential,
  clearWorkspacePreferredCredential,
  setAgentPreferredConnection,
} from '../services/integration-gateway.js';
import { assertConnectScopeAllowed, assertConnectionManageAllowed } from '../lib/rbac.js';
import { dbQuery, withTenant } from '../db/index.js';
import { emitEvent } from '../services/webhooks.js';
import { handleComposioWebhook } from '../services/composio-platform.js';
import { composioConfigured } from '../lib/composio.js';

export const integrationsRouter = Router();

function redirect(res: any, returnPath: string, params: Record<string, string>) {
  const query = new URLSearchParams(params).toString();
  // Only a same-site absolute path is allowed; `//host` would be an open redirect.
  const safe = returnPath.startsWith('/') && !returnPath.startsWith('//');
  const base = safe ? returnPath : '/app/integrations';
  res.redirect(`${base}${base.includes('?') ? '&' : '?'}${query}`);
}

/* ------------------------------ OAuth callbacks ----------------------------- */
/* Mounted before authentication: the provider redirects the browser here and
 * the signed/hashed state record — not a browser session — proves the request. */

integrationsRouter.get(
  '/oauth/callback',
  asyncHandler(async (req, res) => {
    const state = String(req.query.state ?? '');
    try {
      const result = await completeOAuth({
        state,
        sessionUserId: req.auth?.user?.id ?? undefined,
        code: req.query.code ? String(req.query.code) : undefined,
        error: req.query.error ? String(req.query.error_description ?? req.query.error) : undefined,
      });
      redirect(res, result.returnPath, { connected: result.integrationId, connection: result.connectionId });
    } catch (error) {
      const message = (error as Error).message;
      // The state row may be unknown, so fall back to the default page.
      redirect(res, '/app/integrations', { error: message.slice(0, 240) });
    }
  }),
);

integrationsRouter.get(
  '/composio/callback',
  asyncHandler(async (req, res) => {
    const first = (value: unknown) => (Array.isArray(value) ? value[0] : value);
    try {
      const result = await completeComposioCallback({
        sessionUserId: req.auth?.user?.id ?? undefined,
        state: req.query.state !== undefined ? String(first(req.query.state) ?? '') : undefined,
        connectedAccountId:
          req.query.connected_account_id !== undefined || req.query.connectedAccountId !== undefined
            ? String(first(req.query.connected_account_id ?? req.query.connectedAccountId) ?? '')
            : undefined,
        status: req.query.status !== undefined ? String(first(req.query.status) ?? '') : undefined,
        error: req.query.error !== undefined ? String(first(req.query.error_description ?? req.query.error) ?? '') : undefined,
      });
      const params: Record<string, string> = result.ready
        ? { connected: 'composio' }
        : result.status === 'pending'
          ? { pending: 'composio' }
          : { failed: 'composio' };
      if (result.accountLabel) params.account = result.accountLabel;
      if (result.error) params.error = result.error.slice(0, 240);
      redirect(res, '/app/integrations', params);
    } catch (error) {
      logger.error('composio callback failed', { error: (error as Error).message, stack: (error as Error).stack });
      redirect(res, '/app/integrations', { error: (error as Error).message.slice(0, 240) });
    }
  }),
);

/* Mounted before authentication: Composio posts lifecycle events here and
 * the HMAC signature over the raw body proves the delivery. */

integrationsRouter.post(
  '/composio/webhook',
  asyncHandler(async (req, res) => {
    const header = (name: string) => {
      const value = req.headers[name];
      return Array.isArray(value) ? value[0] : value;
    };
    const result = await handleComposioWebhook({
      webhookId: header('webhook-id'),
      webhookTimestamp: header('webhook-timestamp'),
      webhookSignature: header('webhook-signature'),
      rawBody: (req as any).rawBody as Buffer | undefined,
    });
    res.status(result.status).json(result.body);
  }),
);

/* -------------------------- authenticated workspace ------------------------- */

integrationsRouter.use(requireAuth, requireOrg);

integrationsRouter.get(
  '/',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    const [integrations, connections] = await Promise.all([getCatalog(req.auth.orgId!), listConnections(req.auth.orgId!, req.auth.user!.id)]);
    const composioHealth = composioCatalogHealth();
    res.json({
      integrations,
      connections,
      composio: { configured: composioConfigured(), ok: composioHealth.ok, message: composioHealth.message },
    });
  }),
);

integrationsRouter.get(
  '/connections',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    res.json({ connections: await listConnections(req.auth.orgId!, req.auth.user!.id) });
  }),
);

integrationsRouter.get(
  '/executions',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    const query = z
      .object({
        integrationId: z.string().optional(),
        agentId: z.string().uuid().optional(),
        status: z.string().optional(),
        action: z.string().optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(300).optional(),
      })
      .parse(req.query);
    res.json(await listIntegrationExecutions(req.auth.orgId!, query));
  }),
);

integrationsRouter.get(
  '/agents/:agentId/tools',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    const rows = await withTenant({ orgId: req.auth.orgId! }, async (q) =>
      q.query<any>(
        `SELECT t.id, t.key, t.name, t.description, t.integration_id, i.name AS integration_name, at.enabled
         FROM agent_tools at JOIN tools t ON t.id = at.tool_id
         LEFT JOIN integrations i ON i.id = t.integration_id
         WHERE at.org_id = $1 AND at.agent_id = $2 AND t.kind = 'integration'
         ORDER BY i.name, t.name`,
        [req.auth.orgId!, req.params.agentId],
      ),
    );
    res.json({
      tools: rows.rows.map((row: any) => ({
        id: row.id,
        key: row.key,
        name: row.name,
        description: row.description,
        integrationId: row.integration_id,
        integrationName: row.integration_name,
        enabled: row.enabled,
      })),
    });
  }),
);

const connectionScopeSchema = z.enum(['personal', 'org_member', 'org_workspace']);

integrationsRouter.get(
  '/diagnostics',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    res.json(await diagnostics(req.auth.orgId!));
  }),
);

integrationsRouter.get(
  '/:id/diagnostics',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    res.json(await getProviderDiagnostics(req.params.id));
  }),
);

integrationsRouter.get(
  '/:id',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    res.json(await getCatalogDetail(req.auth.orgId!, req.params.id));
  }),
);

integrationsRouter.post(
  '/:id/credentials',
  requirePermission('integration.connect'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ name: z.string().max(60).optional(), connectionScope: connectionScopeSchema.optional(), credentials: z.record(z.string(), z.string()) })
      .parse(req.body);
    const saved = await saveCredentialConnection(
      req.auth.orgId!,
      req.auth.user!.id,
      req.params.id,
      input.name ?? 'default',
      input.credentials,
      input.connectionScope ?? 'org_workspace',
    );
    res.status(201).json(saved);
  }),
);

integrationsRouter.post(
  '/:id/oauth/start',
  asyncHandler(async (req, res) => {
    const input = z.object({ returnPath: z.string().max(200).optional(), connectionScope: connectionScopeSchema.optional() }).parse(req.body ?? {});
    const scope = input.connectionScope ?? 'personal';
    assertConnectScopeAllowed(req.auth.role, scope);
    res.json(await beginOAuth(req.auth.orgId!, req.auth.user!.id, req.params.id, input.returnPath, scope));
  }),
);

integrationsRouter.post(
  '/composio/:toolkit/start',
  asyncHandler(async (req, res) => {
    const toolkit = z.string().min(2).max(80).regex(/^[a-z0-9_-]+$/i).parse(req.params.toolkit);
    const input = z
      .object({ connectionScope: connectionScopeSchema.optional(), credentialId: z.string().uuid().optional() })
      .parse(req.body ?? {});
    const scope = input.connectionScope ?? 'personal';
    assertConnectScopeAllowed(req.auth.role, scope);
    const member = scope === 'org_member'
      ? (await dbQuery<{ id: string }>('SELECT id FROM organization_members WHERE org_id = $1 AND user_id = $2', [req.auth.orgId!, req.auth.user!.id])).rows[0]?.id
      : undefined;
    if (scope === 'org_member' && !member) throw ApiError.forbidden('Organization membership not found.', 'agent_not_in_workspace');
    const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim();
    const forwardedHost = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim();
    const publicBaseUrl = forwardedHost ? `${forwardedProto || req.protocol || 'https'}://${forwardedHost}` : undefined;
    try {
      res.json(await beginComposioConnect({
        orgId: req.auth.orgId!,
        ownership: scope,
        userId: req.auth.user!.id,
        memberId: member,
        toolkitSlug: toolkit,
        publicBaseUrl,
        credentialId: input.credentialId,
      }));
    } catch (error) {
      logger.error('composio connect start failed', { orgId: req.auth.orgId, userId: req.auth.user!.id, toolkit, error: (error as Error).message });
      throw error;
    }
  }),
);

integrationsRouter.post(
  '/connections/:id/test',
  asyncHandler(async (req, res) => {
    const access = await getConnectionAccess(req.auth.orgId!, req.params.id);
    if (!access) throw ApiError.notFound('Connection not found');
    assertConnectionManageAllowed(req.auth.role, req.auth.user!.id, access, 'integration.write');
    const result = await testConnection(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.status(result.ok ? 200 : 502).json(result);
  }),
);

integrationsRouter.put(
  '/connections/:id/preferred',
  requirePermission('integration.write'),
  asyncHandler(async (req, res) => {
    res.json(await setWorkspacePreferredCredential(req.auth.orgId!, req.auth.user!.id, req.params.id));
  }),
);

integrationsRouter.delete(
  '/connections/:id/preferred',
  requirePermission('integration.write'),
  asyncHandler(async (req, res) => {
    res.json(await clearWorkspacePreferredCredential(req.auth.orgId!, req.auth.user!.id, req.params.id));
  }),
);

integrationsRouter.delete(
  '/connections/:id',
  asyncHandler(async (req, res) => {
    const access = await getConnectionAccess(req.auth.orgId!, req.params.id);
    if (!access) throw ApiError.notFound('Connection not found');
    assertConnectionManageAllowed(req.auth.role, req.auth.user!.id, access, 'integration.disconnect');
    await revokeConnection(req.auth.orgId!, req.auth.user!.id, req.params.id);
    await emitEvent(req.auth.orgId!, 'integration.disconnected', { credentialId: req.params.id });
    res.json({ ok: true });
  }),
);

integrationsRouter.get(
  '/agents/:agentId/tool-permissions',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    res.json({ permissions: await listAgentToolPermissions(req.auth.orgId!, req.params.agentId) });
  }),
);

integrationsRouter.put(
  '/agents/:agentId/tool-permissions',
  requirePermission('agent.tool_permissions'),
  asyncHandler(async (req, res) => {
    const input = z.object({ credentialId: z.string().uuid(), allowed: z.boolean() }).parse(req.body);
    await setAgentToolPermission(req.auth.orgId!, req.auth.user!.id, req.params.agentId, input.credentialId, input.allowed);
    res.json({ permissions: await listAgentToolPermissions(req.auth.orgId!, req.params.agentId) });
  }),
);

integrationsRouter.get(
  '/agents/:agentId/integration-permissions',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    res.json({ permissions: await listAgentIntegrationPermissions(req.auth.orgId!, req.params.agentId) });
  }),
);

integrationsRouter.put(
  '/agents/:agentId/integration-permissions',
  requirePermission('agent.integration_permissions'),
  asyncHandler(async (req, res) => {
    const input = z.object({ integrationId: z.string().min(1).max(120), enabled: z.boolean() }).parse(req.body);
    await setAgentIntegrationPermission(req.auth.orgId!, req.auth.user!.id, req.params.agentId, input.integrationId, input.enabled);
    res.json({ permissions: await listAgentIntegrationPermissions(req.auth.orgId!, req.params.agentId) });
  }),
);

integrationsRouter.put(
  '/agents/:agentId/preferred-account',
  requirePermission('agent.integration_permissions'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ integrationId: z.string().min(1).max(120), credentialId: z.string().uuid().nullable() })
      .parse(req.body);
    await setAgentPreferredConnection(
      req.auth.orgId!,
      req.auth.user!.id,
      req.params.agentId,
      input.integrationId,
      input.credentialId,
    );
    res.json({ ok: true });
  }),
);

integrationsRouter.get(
  '/connections/:id/agents',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    const { assignedAgents } = await import('../services/integration-center.js');
    res.json({ agents: await assignedAgents(req.auth.orgId!, req.params.id) });
  }),
);

integrationsRouter.put(
  '/connections/:id/agents',
  requirePermission('integration.write'),
  asyncHandler(async (req, res) => {
    const input = z.object({ agentIds: z.array(z.string().uuid()).max(200) }).parse(req.body);
    res.json(await setConnectionAgents(req.auth.orgId!, req.auth.user!.id, req.params.id, input.agentIds));
  }),
);

integrationsRouter.get(
  '/connections/:id/actions',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    res.json({ actions: await availableComposioActions(req.auth.orgId!, req.params.id) });
  }),
);

integrationsRouter.post(
  '/connections/:id/actions',
  requirePermission('integration.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        actions: z.array(z.object({ slug: z.string().min(1).max(160), requiresApproval: z.boolean().optional() })).max(200),
      })
      .parse(req.body);
    res.json(await setComposioActions(req.auth.orgId!, req.auth.user!.id, req.params.id, input.actions));
  }),
);

integrationsRouter.get(
  '/connections/:id/custom-actions',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    res.json({ actions: await listActions(req.auth.orgId!, req.params.id) });
  }),
);

const actionSchema = z.object({
  name: z.string().min(2).max(120),
  description: z.string().max(1000).optional(),
  key: z.string().max(48).optional(),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
  path: z.string().min(1).max(500),
  headers: z.record(z.string(), z.string()).optional(),
  query: z.record(z.string(), z.string()).optional(),
  body: z.any().optional(),
  schema: z.record(z.string(), z.any()).optional(),
  requiresApproval: z.boolean().optional(),
  isEnabled: z.boolean().optional(),
});

integrationsRouter.post(
  '/connections/:id/custom-actions',
  requirePermission('integration.write'),
  asyncHandler(async (req, res) => {
    const input = actionSchema.parse(req.body);
    res.status(201).json(await createAction(req.auth.orgId!, req.auth.user!.id, req.params.id, input));
  }),
);

integrationsRouter.patch(
  '/actions/:actionId',
  requirePermission('integration.write'),
  asyncHandler(async (req, res) => {
    const input = actionSchema.partial().parse(req.body);
    res.json(await updateAction(req.auth.orgId!, req.auth.user!.id, req.params.actionId, input));
  }),
);

integrationsRouter.delete(
  '/actions/:actionId',
  requirePermission('integration.write'),
  asyncHandler(async (req, res) => {
    await deleteAction(req.auth.orgId!, req.auth.user!.id, req.params.actionId);
    res.json({ ok: true });
  }),
);

integrationsRouter.post(
  '/actions/:actionId/test',
  requirePermission('integration.write'),
  asyncHandler(async (req, res) => {
    const input = z.object({ arguments: z.record(z.string(), z.any()).optional() }).parse(req.body ?? {});
    res.json(await testAction(req.auth.orgId!, req.params.actionId, input.arguments ?? {}));
  }),
);

/** Public base URL hint for provider consoles. */
integrationsRouter.get(
  '/oauth/redirect-uri',
  requirePermission('integration.read'),
  asyncHandler(async (_req, res) => {
    res.json({ redirectUri: `${config.appUrl.replace(/\/+$/, '')}/api/integrations/oauth/callback` });
  }),
);
