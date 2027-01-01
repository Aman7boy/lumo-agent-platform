import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, ApiError } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission, requirePlatformAdmin } from '../middleware/auth.js';
import { assertConnectScopeAllowed, assertConnectionManageAllowed, type Permission } from '../lib/rbac.js';
import { getConnectionAccess } from '../services/integration-center.js';
import {
  disconnectGoogleAccount,
  getGoogleWorkspaceStatus,
  listAgentGoogleAccess,
  listGoogleConnections,
  refreshGoogleAccount,
  runGoogleConnectionOperation,
  setAgentGoogleAccess,
  startGoogleConnect,
  testGoogleAccount,
} from '../services/google-workspace.js';
import {
  getGoogleRuntime,
  publicGoogleConfig,
  refreshGoogleRuntime,
  saveGoogleConfig,
  setGoogleConfigEnabled,
  testGoogleConfiguration,
} from '../services/google-workspace-config.js';

/** Tenant Google Workspace routes: /api/google-workspace */
export const googleWorkspaceRouter = Router();
googleWorkspaceRouter.use(requireAuth, requireOrg);

/** A Google connection in this workspace that the caller is allowed to manage. */
async function assertGoogleConnectionAccess(
  req: any,
  credentialId: string,
  sharedPermission: Permission,
) {
  const access = await getConnectionAccess(req.auth.orgId!, credentialId);
  if (!access || access.integrationId !== 'google_workspace') throw ApiError.notFound('Google connection not found');
  assertConnectionManageAllowed(req.auth.role, req.auth.user!.id, access, sharedPermission);
  return access;
}

googleWorkspaceRouter.get(
  '/status',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    res.json(await getGoogleWorkspaceStatus(req.auth.orgId!, req.auth.user!.id));
  }),
);

googleWorkspaceRouter.get(
  '/connections',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    res.json({ connections: await listGoogleConnections(req.auth.orgId!, req.auth.user!.id) });
  }),
);

googleWorkspaceRouter.post(
  '/oauth/start',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        returnPath: z.string().max(200).optional(),
        connectionScope: z.enum(['personal', 'org_member', 'org_workspace']).optional(),
      })
      .parse(req.body ?? {});
    const scope = input.connectionScope ?? 'org_workspace';
    // Any active member can authorize their own account. A shared workspace
    // account still needs the owner/admin connect permission.
    assertConnectScopeAllowed(req.auth.role, scope);
    res.json(await startGoogleConnect(req.auth.orgId!, req.auth.user!.id, { ...input, connectionScope: scope }));
  }),
);

googleWorkspaceRouter.post(
  '/connections/:id/test',
  asyncHandler(async (req, res) => {
    await assertGoogleConnectionAccess(req, req.params.id, 'integration.write');
    const result = await testGoogleAccount(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.status(result.ok ? 200 : 502).json(result);
  }),
);

googleWorkspaceRouter.post(
  '/connections/:id/refresh',
  asyncHandler(async (req, res) => {
    await assertGoogleConnectionAccess(req, req.params.id, 'integration.write');
    res.json(await refreshGoogleAccount(req.auth.orgId!, req.auth.user!.id, req.params.id));
  }),
);

googleWorkspaceRouter.delete(
  '/connections/:id',
  asyncHandler(async (req, res) => {
    await assertGoogleConnectionAccess(req, req.params.id, 'integration.disconnect');
    res.json(await disconnectGoogleAccount(req.auth.orgId!, req.auth.user!.id, req.params.id));
  }),
);

googleWorkspaceRouter.get(
  '/connections/:id/drive',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    const query = z
      .object({
        folderId: z.string().max(200).optional(),
        q: z.string().max(300).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
      })
      .parse(req.query);
    await assertGoogleConnectionAccess(req, req.params.id, 'integration.read');
    const result = query.q
      ? await runGoogleConnectionOperation(req.auth.orgId!, req.params.id, 'drive_search', {
          query: query.q,
          ...(query.folderId ? { folderId: query.folderId } : {}),
          limit: query.limit ?? 50,
        }, req.auth.user!.id)
      : await runGoogleConnectionOperation(req.auth.orgId!, req.params.id, 'drive_browse', {
          ...(query.folderId ? { folderId: query.folderId } : {}),
          limit: query.limit ?? 100,
        }, req.auth.user!.id);
    res.json(result);
  }),
);

googleWorkspaceRouter.get(
  '/connections/:id/sheets',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    const query = z
      .object({
        q: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
      })
      .parse(req.query);
    await assertGoogleConnectionAccess(req, req.params.id, 'integration.read');
    const result = query.q
      ? await runGoogleConnectionOperation(req.auth.orgId!, req.params.id, 'sheets_search', { query: query.q, limit: query.limit ?? 30 }, req.auth.user!.id)
      : await runGoogleConnectionOperation(req.auth.orgId!, req.params.id, 'sheets_list', { limit: query.limit ?? 30 }, req.auth.user!.id);
    res.json(result);
  }),
);

googleWorkspaceRouter.get(
  '/agents',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    res.json(await listAgentGoogleAccess(req.auth.orgId!, req.auth.user!.id));
  }),
);

googleWorkspaceRouter.put(
  '/agents/:agentId',
  requirePermission('agent.integration_permissions'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        enabled: z.boolean(),
        credentialId: z.string().uuid().nullable().optional(),
      })
      .parse(req.body);
    res.json(await setAgentGoogleAccess(req.auth.orgId!, req.auth.user!.id, req.params.agentId, input));
  }),
);

/** Platform-owner Google configuration routes: /api/admin/google-workspace */
export const adminGoogleWorkspaceRouter = Router();
adminGoogleWorkspaceRouter.use(requireAuth, requirePlatformAdmin);

adminGoogleWorkspaceRouter.get(
  '/config',
  asyncHandler(async (_req, res) => {
    const runtime = await refreshGoogleRuntime();
    res.json({ config: publicGoogleConfig(runtime), status: publicGoogleConfig(runtime).status });
  }),
);

const saveSchema = z.object({
  clientId: z.string().trim().max(300).optional(),
  clientSecret: z.string().trim().max(500).optional(),
  redirectUri: z.string().trim().max(500).optional(),
  authorizeUrl: z.string().trim().max(500).optional(),
  tokenUrl: z.string().trim().max(500).optional(),
  apiBaseUrl: z.string().trim().max(500).optional(),
  sheetsApiEnabled: z.boolean().optional(),
  driveApiEnabled: z.boolean().optional(),
  scopes: z.union([z.array(z.string()), z.string()]).optional(),
});

adminGoogleWorkspaceRouter.put(
  '/config',
  asyncHandler(async (req, res) => {
    const input = saveSchema.parse(req.body ?? {});
    const result = await saveGoogleConfig(req.auth.user!.id, input);
    res.json(result);
  }),
);

adminGoogleWorkspaceRouter.post(
  '/config/test',
  asyncHandler(async (req, res) => {
    const input = saveSchema.partial().parse(req.body ?? {});
    const result = await testGoogleConfiguration(req.auth.user!.id, input);
    res.status(result.ok ? 200 : 502).json(result);
  }),
);

adminGoogleWorkspaceRouter.post(
  '/config/enable',
  asyncHandler(async (req, res) => {
    res.json({ config: await setGoogleConfigEnabled(req.auth.user!.id, true) });
  }),
);

adminGoogleWorkspaceRouter.post(
  '/config/disable',
  asyncHandler(async (req, res) => {
    res.json({ config: await setGoogleConfigEnabled(req.auth.user!.id, false) });
  }),
);

adminGoogleWorkspaceRouter.post(
  '/config/replace-credentials',
  asyncHandler(async (req, res) => {
    const input = saveSchema.parse(req.body ?? {});
    if (!input.clientSecret) {
      res.status(400).json({ error: { code: 'bad_request', message: 'Enter the new Google Client Secret to replace the stored credentials' } });
      return;
    }
    const result = await saveGoogleConfig(req.auth.user!.id, input, { replaceCredentials: true });
    res.json(result);
  }),
);
