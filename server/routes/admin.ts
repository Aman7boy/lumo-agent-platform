import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { requireAuth, requirePlatformAdmin } from '../middleware/auth.js';
import {
  deletePlan,
  listAllPlans,
  listAuditLogs,
  listOrganizations,
  listPlatformUsers,
  platformStats,
  setOrganizationStatus,
  setUserPlatformAdmin,
  setUserStatus,
  systemHealth,
  updatePlatformSettings,
  upsertPlan,
} from '../services/admin.js';
import {
  createProvider,
  deleteProvider,
  discoverModels,
  listProviderModels,
  listProviders,
  testProvider,
  updateProvider,
} from '../services/providers.js';
import { listCatalog } from '../services/integrations.js';
import { setPlanByAdmin } from '../services/billing.js';
import { getPlatformSettings } from '../services/auth.js';
import { dbQuery, withPlatform } from '../db/index.js';

export const adminRouter = Router();
adminRouter.use(requireAuth, requirePlatformAdmin);

adminRouter.get(
  '/stats',
  asyncHandler(async (_req, res) => {
    res.json(await platformStats());
  }),
);

adminRouter.get(
  '/organizations',
  asyncHandler(async (req, res) => {
    res.json({ organizations: await listOrganizations(typeof req.query.search === 'string' ? req.query.search : undefined) });
  }),
);

adminRouter.post(
  '/organizations/:id/status',
  asyncHandler(async (req, res) => {
    const input = z.object({ status: z.enum(['active', 'suspended']), reason: z.string().max(500).optional() }).parse(req.body);
    await setOrganizationStatus(req.params.id, req.auth.user!.id, input.status, input.reason);
    res.json({ ok: true });
  }),
);

adminRouter.post(
  '/organizations/:id/plan',
  asyncHandler(async (req, res) => {
    const input = z.object({ planId: z.string().min(1), note: z.string().max(300).optional() }).parse(req.body);
    await setPlanByAdmin(req.params.id, input.planId, req.auth.user!.id, input.note ?? 'Assigned by platform administrator');
    res.json({ ok: true });
  }),
);

adminRouter.get(
  '/users',
  asyncHandler(async (req, res) => {
    res.json({ users: await listPlatformUsers(typeof req.query.search === 'string' ? req.query.search : undefined) });
  }),
);

adminRouter.post(
  '/users/:id/status',
  asyncHandler(async (req, res) => {
    const input = z.object({ status: z.enum(['active', 'suspended']) }).parse(req.body);
    await setUserStatus(req.params.id, req.auth.user!.id, input.status);
    res.json({ ok: true });
  }),
);

adminRouter.post(
  '/users/:id/platform-admin',
  asyncHandler(async (req, res) => {
    const input = z.object({ isPlatformAdmin: z.boolean() }).parse(req.body);
    await setUserPlatformAdmin(req.params.id, req.auth.user!.id, input.isPlatformAdmin);
    res.json({ ok: true });
  }),
);

adminRouter.get(
  '/plans',
  asyncHandler(async (_req, res) => {
    res.json({ plans: await listAllPlans() });
  }),
);

adminRouter.post(
  '/plans',
  asyncHandler(async (req, res) => {
    await upsertPlan(req.auth.user!.id, req.body ?? {});
    res.json({ plans: await listAllPlans() });
  }),
);

adminRouter.delete(
  '/plans/:id',
  asyncHandler(async (req, res) => {
    await deletePlan(req.auth.user!.id, req.params.id);
    res.json({ plans: await listAllPlans() });
  }),
);

adminRouter.get(
  '/providers',
  asyncHandler(async (_req, res) => {
    // Platform-wide provider catalog (org_id IS NULL).
    const providers = await withPlatform(async (q) => {
      const { rows } = await q.query(
        `SELECT p.id, p.name, p.kind, p.base_url, p.api_key_hint, p.capabilities, p.is_enabled, p.last_test_status,
                p.last_test_error, p.last_tested_at,
                (SELECT COUNT(*)::int FROM ai_models m WHERE m.provider_id = p.id) AS model_count
         FROM ai_providers p WHERE p.is_system ORDER BY p.name`,
      );
      return rows;
    });
    res.json({ providers });
  }),
);

adminRouter.post(
  '/providers',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        name: z.string().min(2).max(120),
        kind: z.enum(['openai', 'openai_compatible', 'anthropic', 'gemini', 'ollama']),
        baseUrl: z.string().url().max(500).nullable().optional(),
        apiKey: z.string().max(4000).nullable().optional(),
        timeoutMs: z.number().int().min(1000).max(300000).optional(),
        capabilities: z.array(z.string()).optional(),
      })
      .parse(req.body);
    const result = await createProvider({ orgId: null, userId: req.auth.user!.id, isSystem: true }, input);
    res.status(201).json(result);
  }),
);

adminRouter.patch(
  '/providers/:id',
  asyncHandler(async (req, res) => {
    await updateProvider(
      { orgId: null, userId: req.auth.user!.id, isSystem: true },
      req.params.id,
      req.body ?? {},
    );
    res.json({ ok: true });
  }),
);

adminRouter.delete(
  '/providers/:id',
  asyncHandler(async (req, res) => {
    await deleteProvider({ orgId: null, userId: req.auth.user!.id, isSystem: true }, req.params.id);
    res.json({ ok: true });
  }),
);

adminRouter.post(
  '/providers/:id/test',
  asyncHandler(async (req, res) => {
    const result = await testProvider({ orgId: null, userId: req.auth.user!.id, isSystem: true }, req.params.id);
    res.status(result.ok ? 200 : 502).json(result);
  }),
);

adminRouter.post(
  '/providers/:id/discover',
  asyncHandler(async (req, res) => {
    const result = await discoverModels({ orgId: null, userId: req.auth.user!.id, isSystem: true }, req.params.id);
    res.json({ ...result, models: await listProviderModels('', req.params.id) });
  }),
);

adminRouter.get(
  '/integrations',
  asyncHandler(async (_req, res) => {
    const integrations = await dbQuery(
      `SELECT id, name, category, description, auth_type, docs_url, capabilities, is_available,
              (SELECT COUNT(*)::int FROM integration_credentials c WHERE c.integration_id = integrations.id) AS connected_count
       FROM integrations ORDER BY sort_order, name`,
    );
    res.json({ integrations: integrations.rows });
  }),
);

adminRouter.get(
  '/audit',
  asyncHandler(async (req, res) => {
    res.json({
      logs: await listAuditLogs({
        orgId: typeof req.query.orgId === 'string' ? req.query.orgId : undefined,
        action: typeof req.query.action === 'string' ? req.query.action : undefined,
        limit: Number(req.query.limit ?? 100),
      }),
    });
  }),
);

adminRouter.get(
  '/health',
  asyncHandler(async (_req, res) => {
    res.json(await systemHealth());
  }),
);

adminRouter.get(
  '/settings',
  asyncHandler(async (_req, res) => {
    res.json({ settings: await getPlatformSettings() });
  }),
);

adminRouter.patch(
  '/settings',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        general: z
          .object({
            signupEnabled: z.boolean().optional(),
            defaultPlan: z.string().optional(),
            supportEmail: z.string().email().nullable().optional(),
            platformName: z.string().trim().min(2).max(80).optional(),
          })
          .optional(),
        billing: z
          .object({
            paymentProvider: z.enum(['none', 'manual', 'stripe']).optional(),
            configured: z.boolean().optional(),
            currency: z.string().max(8).optional(),
          })
          .optional(),
      })
      .parse(req.body);
    await updatePlatformSettings(req.auth.user!.id, input);
    res.json({ settings: await getPlatformSettings() });
  }),
);
