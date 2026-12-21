import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission, requirePlatformAdmin } from '../middleware/auth.js';
import {
  configurationCatalog,
  createConfigurationProvider,
  deleteConfigurationProvider,
  getConfigurationProvider,
  listConfigurationProviders,
  setConfigurationDefault,
  testConfigurationProvider,
  updateConfigurationProvider,
  type ConfigurationScope,
} from '../services/configuration.js';
import { getConfigCategory } from '../../shared/configuration-catalog.js';

const listQuery = z.object({ category: z.string().max(80).optional() });

function providerBody(req: any) {
  return req.body ?? {};
}

/** Workspace configuration routes: organization-owned providers plus read-only platform providers. */
export const configurationRouter = Router();
configurationRouter.use(requireAuth, requireOrg);

configurationRouter.get(
  '/catalog',
  requirePermission('provider.read'),
  asyncHandler(async (_req, res) => {
    res.json(configurationCatalog());
  }),
);

configurationRouter.get(
  '/providers',
  requirePermission('provider.read'),
  asyncHandler(async (req, res) => {
    const query = listQuery.parse(req.query);
    if (query.category && !getConfigCategory(query.category)) {
      res.status(400).json({ error: { code: 'bad_request', message: 'Unknown configuration category' } });
      return;
    }
    const scope: ConfigurationScope = { orgId: req.auth.orgId!, userId: req.auth.user!.id, isPlatform: false };
    res.json({ providers: await listConfigurationProviders(scope, query) });
  }),
);

configurationRouter.get(
  '/providers/:id',
  requirePermission('provider.read'),
  asyncHandler(async (req, res) => {
    const scope: ConfigurationScope = { orgId: req.auth.orgId!, userId: req.auth.user!.id, isPlatform: false };
    const result = await getConfigurationProvider(scope, req.params.id);
    res.json({ provider: result.view });
  }),
);

configurationRouter.post(
  '/providers',
  requirePermission('provider.write'),
  asyncHandler(async (req, res) => {
    const scope: ConfigurationScope = { orgId: req.auth.orgId!, userId: req.auth.user!.id, isPlatform: false };
    const result = await createConfigurationProvider(scope, providerBody(req));
    const created = await getConfigurationProvider(scope, result.id);
    res.status(201).json({ id: result.id, provider: created.view });
  }),
);

configurationRouter.patch(
  '/providers/:id',
  requirePermission('provider.write'),
  asyncHandler(async (req, res) => {
    const scope: ConfigurationScope = { orgId: req.auth.orgId!, userId: req.auth.user!.id, isPlatform: false };
    const result = await updateConfigurationProvider(scope, req.params.id, providerBody(req));
    const updated = await getConfigurationProvider(scope, req.params.id);
    res.json({ ...result, provider: updated.view });
  }),
);

configurationRouter.delete(
  '/providers/:id',
  requirePermission('provider.write'),
  asyncHandler(async (req, res) => {
    const scope: ConfigurationScope = { orgId: req.auth.orgId!, userId: req.auth.user!.id, isPlatform: false };
    res.json(await deleteConfigurationProvider(scope, req.params.id));
  }),
);

configurationRouter.post(
  '/providers/:id/test',
  requirePermission('provider.write'),
  asyncHandler(async (req, res) => {
    const scope: ConfigurationScope = { orgId: req.auth.orgId!, userId: req.auth.user!.id, isPlatform: false };
    const result = await testConfigurationProvider(scope, req.params.id);
    res.status(result.ok ? 200 : 502).json(result);
  }),
);

configurationRouter.post(
  '/providers/:id/default',
  requirePermission('provider.write'),
  asyncHandler(async (req, res) => {
    const scope: ConfigurationScope = { orgId: req.auth.orgId!, userId: req.auth.user!.id, isPlatform: false };
    res.json(await setConfigurationDefault(scope, req.params.id));
  }),
);

/** Platform-owner routes: global providers (org_id IS NULL), global defaults and enable/disable. */
export const adminConfigurationRouter = Router();
adminConfigurationRouter.use(requireAuth, requirePlatformAdmin);

adminConfigurationRouter.get(
  '/catalog',
  asyncHandler(async (_req, res) => {
    res.json(configurationCatalog());
  }),
);

adminConfigurationRouter.get(
  '/providers',
  asyncHandler(async (req, res) => {
    const query = listQuery.parse(req.query);
    const scope: ConfigurationScope = { orgId: null, userId: req.auth.user!.id, isPlatform: true };
    res.json({ providers: await listConfigurationProviders(scope, query) });
  }),
);

adminConfigurationRouter.get(
  '/providers/:id',
  asyncHandler(async (req, res) => {
    const scope: ConfigurationScope = { orgId: null, userId: req.auth.user!.id, isPlatform: true };
    const result = await getConfigurationProvider(scope, req.params.id);
    res.json({ provider: result.view });
  }),
);

adminConfigurationRouter.post(
  '/providers',
  asyncHandler(async (req, res) => {
    const scope: ConfigurationScope = { orgId: null, userId: req.auth.user!.id, isPlatform: true };
    const result = await createConfigurationProvider(scope, providerBody(req));
    const created = await getConfigurationProvider(scope, result.id);
    res.status(201).json({ id: result.id, provider: created.view });
  }),
);

adminConfigurationRouter.patch(
  '/providers/:id',
  asyncHandler(async (req, res) => {
    const scope: ConfigurationScope = { orgId: null, userId: req.auth.user!.id, isPlatform: true };
    const result = await updateConfigurationProvider(scope, req.params.id, providerBody(req));
    const updated = await getConfigurationProvider(scope, req.params.id);
    res.json({ ...result, provider: updated.view });
  }),
);

adminConfigurationRouter.delete(
  '/providers/:id',
  asyncHandler(async (req, res) => {
    const scope: ConfigurationScope = { orgId: null, userId: req.auth.user!.id, isPlatform: true };
    res.json(await deleteConfigurationProvider(scope, req.params.id));
  }),
);

adminConfigurationRouter.post(
  '/providers/:id/test',
  asyncHandler(async (req, res) => {
    const scope: ConfigurationScope = { orgId: null, userId: req.auth.user!.id, isPlatform: true };
    const result = await testConfigurationProvider(scope, req.params.id);
    res.status(result.ok ? 200 : 502).json(result);
  }),
);

adminConfigurationRouter.post(
  '/providers/:id/default',
  asyncHandler(async (req, res) => {
    const scope: ConfigurationScope = { orgId: null, userId: req.auth.user!.id, isPlatform: true };
    res.json(await setConfigurationDefault(scope, req.params.id));
  }),
);
