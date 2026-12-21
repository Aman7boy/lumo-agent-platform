import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission, requirePlatformAdmin } from '../middleware/auth.js';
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

googleWorkspaceRouter.get(
  '/status',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    res.json(await getGoogleWorkspaceStatus(req.auth.orgId!));
  }),
);

googleWorkspaceRouter.get(
  '/connections',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    res.json({ connections: await listGoogleConnections(req.auth.orgId!) });
  }),
);

googleWorkspaceRouter.post(
  '/oauth/start',
  requirePermission('integration.connect'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        returnPath: z.string().max(200).optional(),
        connectionScope: z.enum(['personal', 'org_member', 'org_workspace']).optional(),
      })
      .parse(req.body ?? {});
    res.json(await startGoogleConnect(req.auth.orgId!, req.auth.user!.id, input));
  }),
);

googleWorkspaceRouter.post(
  '/connections/:id/test',
  requirePermission('integration.write'),
  asyncHandler(async (req, res) => {
    const result = await testGoogleAccount(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.status(result.ok ? 200 : 502).json(result);
  }),
);

googleWorkspaceRouter.post(
  '/connections/:id/refresh',
  requirePermission('integration.write'),
  asyncHandler(async (req, res) => {
    res.json(await refreshGoogleAccount(req.auth.orgId!, req.auth.user!.id, req.params.id));
  }),
);

googleWorkspaceRouter.delete(
  '/connections/:id',
  requirePermission('integration.disconnect'),
  asyncHandler(async (req, res) => {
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
    res.json(await listAgentGoogleAccess(req.auth.orgId!));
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
