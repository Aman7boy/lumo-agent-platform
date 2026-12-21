import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, ApiError } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import { config } from '../config.js';
import {
  availableComposioActions,
  beginComposioConnect,
  beginOAuth,
  completeComposioConnection,
  completeOAuth,
  diagnostics,
  getProviderDiagnostics,
  createAction,
  deleteAction,
  getCatalog,
  getCatalogDetail,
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
import { listAgentToolPermissions, setAgentToolPermission, listAgentIntegrationPermissions, setAgentIntegrationPermission } from '../services/integration-gateway.js';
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
    const connectedAccountId = String(req.query.connected_account_id ?? req.query.connectedAccountId ?? '');
    try {
      if (!connectedAccountId) throw ApiError.badRequest('Composio did not return a connected account id');
      const row = (
        await dbQuery<{ org_id: string }>(
          'SELECT org_id FROM integration_credentials WHERE external_account_id = $1 LIMIT 1',
          [connectedAccountId],
        )
      ).rows[0];
      if (!row) throw ApiError.notFound('This connection was not started from a workspace');
      const result = await completeComposioConnection(row.org_id, connectedAccountId);
      redirect(res, '/app/integrations', {
        ...(result.ready ? { connected: 'composio' } : { pending: 'composio' }),
        ...(result.accountLabel ? { account: result.accountLabel } : {}),
      });
    } catch (error) {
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
    const [integrations, connections] = await Promise.all([getCatalog(req.auth.orgId!), listConnections(req.auth.orgId!)]);
    res.json({
      integrations,
      connections,
      composio: { configured: composioConfigured() },
    });
  }),
);

integrationsRouter.get(
  '/connections',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    res.json({ connections: await listConnections(req.auth.orgId!) });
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
  requirePermission('integration.connect'),
  asyncHandler(async (req, res) => {
    const input = z.object({ returnPath: z.string().max(200).optional(), connectionScope: connectionScopeSchema.optional() }).parse(req.body ?? {});
    res.json(await beginOAuth(req.auth.orgId!, req.auth.user!.id, req.params.id, input.returnPath, input.connectionScope ?? 'org_workspace'));
  }),
);

integrationsRouter.post(
  '/composio/:toolkit/start',
  requirePermission('integration.connect'),
  asyncHandler(async (req, res) => {
    const toolkit = z.string().min(2).max(80).regex(/^[a-z0-9_-]+$/i).parse(req.params.toolkit);
    const input = z.object({ connectionScope: connectionScopeSchema.optional() }).parse(req.body ?? {});
    const scope = input.connectionScope ?? 'org_workspace';
    const member = scope === 'org_member'
      ? (await dbQuery<{ id: string }>('SELECT id FROM organization_members WHERE org_id = $1 AND user_id = $2', [req.auth.orgId!, req.auth.user!.id])).rows[0]?.id
      : undefined;
    if (scope === 'org_member' && !member) throw ApiError.forbidden('Organization membership not found.', 'agent_not_in_workspace');
    res.json(await beginComposioConnect({
      orgId: req.auth.orgId!,
      ownership: scope,
      userId: req.auth.user!.id,
      memberId: member,
      toolkitSlug: toolkit,
    }));
  }),
);

integrationsRouter.post(
  '/connections/:id/test',
  requirePermission('integration.write'),
  asyncHandler(async (req, res) => {
    const result = await testConnection(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.status(result.ok ? 200 : 502).json(result);
  }),
);

integrationsRouter.delete(
  '/connections/:id',
  requirePermission('integration.disconnect'),
  asyncHandler(async (req, res) => {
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
