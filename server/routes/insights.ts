import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import { withTenant } from '../db/index.js';
import { getOverview, getUsageAnalytics } from '../services/dashboard.js';
import { getUsageSummary } from '../services/usage.js';
import { cancelSubscription, changePlan, getBillingOverview, listPublicPlans } from '../services/billing.js';
import { storage } from '../lib/storage.js';

export const insightsRouter = Router();
insightsRouter.use(requireAuth, requireOrg);

insightsRouter.get(
  '/overview',
  requirePermission('org.read'),
  asyncHandler(async (req, res) => {
    res.json(await getOverview(req.auth.orgId!));
  }),
);

insightsRouter.get(
  '/usage',
  requirePermission('usage.read'),
  asyncHandler(async (req, res) => {
    const days = Number(req.query.days ?? 30);
    res.json(await getUsageAnalytics(req.auth.orgId!, days));
  }),
);

insightsRouter.get(
  '/usage/summary',
  requirePermission('usage.read'),
  asyncHandler(async (req, res) => {
    res.json({ usage: await getUsageSummary(req.auth.orgId!) });
  }),
);

insightsRouter.get(
  '/notifications',
  asyncHandler(async (req, res) => {
    const notifications = await withTenant({ orgId: req.auth.orgId! }, async (q) => {
      const { rows } = await q.query(
        `SELECT id, type, title, body, link, read_at, created_at FROM notifications
         WHERE org_id = $1 ORDER BY created_at DESC LIMIT 30`,
        [req.auth.orgId!],
      );
      return rows;
    });
    res.json({ notifications, unread: notifications.filter((row: any) => !row.read_at).length });
  }),
);

insightsRouter.post(
  '/notifications/read',
  asyncHandler(async (req, res) => {
    await withTenant({ orgId: req.auth.orgId! }, async (q) => {
      await q.query('UPDATE notifications SET read_at = now() WHERE org_id = $1 AND read_at IS NULL', [req.auth.orgId!]);
    });
    res.json({ ok: true });
  }),
);

insightsRouter.get(
  '/billing',
  requirePermission('billing.read'),
  asyncHandler(async (req, res) => {
    res.json(await getBillingOverview(req.auth.orgId!));
  }),
);

insightsRouter.post(
  '/billing/change-plan',
  requirePermission('billing.manage'),
  asyncHandler(async (req, res) => {
    const input = z.object({ planId: z.string().min(1).max(40) }).parse(req.body);
    res.json(await changePlan(req.auth.orgId!, req.auth.user!.id, input.planId));
  }),
);

insightsRouter.post(
  '/billing/cancel',
  requirePermission('billing.manage'),
  asyncHandler(async (req, res) => {
    res.json(await cancelSubscription(req.auth.orgId!, req.auth.user!.id));
  }),
);

export const publicPlansRouter = Router();
publicPlansRouter.get(
  '/plans',
  asyncHandler(async (_req, res) => {
    res.json({ plans: await listPublicPlans(), storage: storage().describe() });
  }),
);
