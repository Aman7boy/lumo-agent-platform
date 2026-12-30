import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { requireAuth, requirePlatformAdmin } from '../middleware/auth.js';
import {
  deletePlan,
  listAllPlans,
  listAuditLogs,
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
import { listProviderHealth, setProviderEnabled } from '../services/admin-integrations.js';
import { getComposioPlatformStatus, saveComposioPlatformSettings } from '../services/composio-platform.js';
import {
  cancelOrganizationDeletion,
  getAgentAdminDetail,
  getOrganizationDetail,
  listDeletionQueue,
  listGlobalAgents,
  listOrganizationsPaged,
  parseAgentQuery,
  parseOrgQuery,
  platformUsage,
  purgeOrganization,
  requestOrganizationDeletion,
  setAgentPlatformDisabled,
  updateOrganizationAsAdmin,
} from '../services/admin-console.js';
import { setPlanByAdmin } from '../services/billing.js';
import { getPlatformSettings } from '../services/auth.js';
import { ocrPlatformStatus } from '../services/ocr/status.js';
import { revokeApplicationAsPlatform, runtimeOverview } from '../services/client-applications.js';
import { dbQuery, withPlatform } from '../db/index.js';
import { platformBrowserStatus } from '../services/browser.js';

export const adminRouter = Router();
adminRouter.use(requireAuth, requirePlatformAdmin);

adminRouter.get(
  '/stats',
  asyncHandler(async (_req, res) => {
    res.json(await platformStats());
  }),
);

/* ----------------------- centralized runtime console --------------------- */

adminRouter.get(
  '/runtime',
  asyncHandler(async (_req, res) => {
    res.json(await runtimeOverview());
  }),
);

/* ------------------------ browser worker monitoring ---------------------- */

adminRouter.get(
  '/browser/status',
  asyncHandler(async (_req, res) => {
    res.json(await platformBrowserStatus());
  }),
);

adminRouter.put(
  '/browser/limits/:orgId',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        maxConcurrent: z.number().int().min(1).max(20).nullable().optional(),
        dailyRunLimit: z.number().int().min(0).max(100000).nullable().optional(),
        maxDurationMs: z.number().int().min(1000).max(3600000).nullable().optional(),
      })
      .parse(req.body ?? {});
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.orgId)) {
      res.status(400).json({ error: { code: 'bad_request', message: 'A valid organization id is required' } });
      return;
    }
    const exists = await dbQuery('SELECT 1 FROM organizations WHERE id = $1', [req.params.orgId]);
    if (!exists.rows.length) {
      res.status(404).json({ error: { code: 'not_found', message: 'Organization not found' } });
      return;
    }
    const row = await dbQuery(
      `INSERT INTO browser_org_limits (org_id, max_concurrent, daily_run_limit, max_duration_ms)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (org_id) DO UPDATE SET max_concurrent = EXCLUDED.max_concurrent,
         daily_run_limit = EXCLUDED.daily_run_limit, max_duration_ms = EXCLUDED.max_duration_ms, updated_at = now()
       RETURNING *`,
      [req.params.orgId, input.maxConcurrent ?? null, input.dailyRunLimit ?? null, input.maxDurationMs ?? null],
    );
    res.json({ limits: row.rows[0] });
  }),
);

adminRouter.post(
  '/runtime/applications/:id/revoke',
  asyncHandler(async (req, res) => {
    const input = z.object({ reason: z.string().trim().max(300).optional() }).parse(req.body ?? {});
    res.json(await revokeApplicationAsPlatform(req.params.id, req.auth.user!.id, input.reason));
  }),
);

adminRouter.get(
  '/organizations',
  asyncHandler(async (req, res) => {
    res.json(await listOrganizationsPaged(parseOrgQuery(req.query as Record<string, unknown>)));
  }),
);

adminRouter.get(
  '/organizations/:id',
  asyncHandler(async (req, res) => {
    res.json(await getOrganizationDetail(req.params.id));
  }),
);

adminRouter.patch(
  '/organizations/:id',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        name: z.string().trim().min(2).max(120).optional(),
        slug: z.string().trim().min(2).max(60).optional(),
        planId: z.string().min(1).optional(),
        status: z.enum(['active', 'suspended']).optional(),
        suspendedReason: z.string().max(500).nullable().optional(),
        quotas: z
          .object({
            monthlyTokenLimit: z.number().int().min(0).nullable().optional(),
            monthlyToolLimit: z.number().int().min(0).nullable().optional(),
            storageMb: z.number().int().min(0).nullable().optional(),
            agentLimit: z.number().int().min(0).nullable().optional(),
            memberLimit: z.number().int().min(0).nullable().optional(),
          })
          .optional(),
      })
      .parse(req.body);
    await updateOrganizationAsAdmin(req.params.id, req.auth.user!.id, input);
    res.json(await getOrganizationDetail(req.params.id));
  }),
);

adminRouter.post(
  '/organizations/:id/deletion',
  asyncHandler(async (req, res) => {
    const input = z
      .object({ reason: z.string().max(500).optional(), recoveryDays: z.number().int().min(1).max(90).optional() })
      .parse(req.body ?? {});
    res.status(202).json(await requestOrganizationDeletion(req.params.id, req.auth.user!.id, input));
  }),
);

adminRouter.post(
  '/organizations/:id/deletion/cancel',
  asyncHandler(async (req, res) => {
    await cancelOrganizationDeletion(req.params.id, req.auth.user!.id);
    res.json({ ok: true });
  }),
);

adminRouter.post(
  '/organizations/:id/purge',
  asyncHandler(async (req, res) => {
    // Requires the literal confirmation string so a mis-click cannot destroy data.
    const input = z.object({ confirm: z.literal('DELETE') }).parse(req.body ?? {});
    void input;
    res.json(await purgeOrganization(req.params.id, req.auth.user!.id));
  }),
);

adminRouter.get(
  '/deletions',
  asyncHandler(async (_req, res) => {
    res.json(await listDeletionQueue());
  }),
);

adminRouter.get(
  '/agents',
  asyncHandler(async (req, res) => {
    res.json(await listGlobalAgents(parseAgentQuery(req.query as Record<string, unknown>)));
  }),
);

adminRouter.get(
  '/agents/:id',
  asyncHandler(async (req, res) => {
    res.json(await getAgentAdminDetail(req.params.id));
  }),
);

adminRouter.post(
  '/agents/:id/platform-disabled',
  asyncHandler(async (req, res) => {
    const input = z.object({ disabled: z.boolean(), reason: z.string().max(500).optional() }).parse(req.body);
    await setAgentPlatformDisabled(req.params.id, req.auth.user!.id, input.disabled, input.reason);
    res.json({ ok: true });
  }),
);

adminRouter.get(
  '/usage',
  asyncHandler(async (_req, res) => {
    res.json(await platformUsage());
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

/** OCR engine, language models, worker state, failures and timing. */
adminRouter.get(
  '/ocr',
  asyncHandler(async (_req, res) => {
    res.json(await ocrPlatformStatus());
  }),
);

adminRouter.post(
  '/ocr/recheck',
  asyncHandler(async (_req, res) => {
    res.json({ ok: true, status: await ocrPlatformStatus() });
  }),
);

adminRouter.get(
  '/integration-providers',
  asyncHandler(async (_req, res) => {
    res.json(await listProviderHealth());
  }),
);

adminRouter.patch(
  '/integration-providers/:id',
  asyncHandler(async (req, res) => {
    const input = z.object({ enabled: z.boolean() }).parse(req.body);
    res.json(await setProviderEnabled(req.auth.user!.id, req.params.id, input.enabled, req.ip));
  }),
);

adminRouter.get(
  '/composio-settings',
  asyncHandler(async (_req, res) => {
    res.json(await getComposioPlatformStatus());
  }),
);

adminRouter.post(
  '/composio-settings/test',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        apiKey: z.string().min(1).max(500).optional(),
        baseUrl: z.string().url().max(500).optional(),
      })
      .parse(req.body ?? {});
    const { probeComposioAccess } = await import('../lib/composio.js');
    const probe = await probeComposioAccess({ apiKey: input.apiKey, baseUrl: input.baseUrl });
    res.status(probe.ok ? 200 : 502).json(probe);
  }),
);

adminRouter.patch(
  '/composio-settings',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        apiKey: z.string().trim().max(500).nullable().optional(),
        clearApiKey: z.boolean().optional(),
        baseUrl: z.string().url().max(500).nullable().optional(),
        webhookUrl: z.string().url().max(1000).nullable().optional(),
        webhookSecret: z.string().trim().max(500).nullable().optional(),
        clearWebhookSecret: z.boolean().optional(),
        enableWebhooks: z.boolean().optional(),
      })
      .parse(req.body ?? {});
    const result = await saveComposioPlatformSettings(req.auth.user!.id, req.ip ?? null, input);
    res.json(result);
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
