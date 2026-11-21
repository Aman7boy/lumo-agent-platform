import { Router } from 'express';
import { z } from 'zod';
import { withTenant } from '../db/index.js';
import { asyncHandler } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import {
  WEBHOOK_EVENTS,
  createEndpoint,
  deleteEndpoint,
  deliveryStats,
  listDeliveries,
  listEndpoints,
  retryDelivery,
  rotateSecret,
  testEndpoint,
  updateEndpoint,
} from '../services/webhooks.js';

export const webhooksRouter = Router();
webhooksRouter.use(requireAuth, requireOrg);

const endpointSchema = z.object({
  name: z.string().min(2).max(120),
  url: z.string().url().max(2000),
  description: z.string().max(500).nullable().optional(),
  events: z.array(z.string().max(80)).max(50).optional(),
  isEnabled: z.boolean().optional(),
});

async function audit(orgId: string, userId: string, action: string, resourceId: string, metadata: Record<string, unknown> = {}) {
  await withTenant({ orgId, userId }, async (q) => {
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action,
      resourceType: 'webhook_endpoint',
      resourceId,
      metadata,
    });
  });
}

webhooksRouter.get(
  '/',
  requirePermission('webhook.read'),
  asyncHandler(async (req, res) => {
    const [endpoints, stats] = await Promise.all([
      listEndpoints(req.auth.orgId!),
      deliveryStats(req.auth.orgId!),
    ]);
    res.json({ endpoints, stats, events: WEBHOOK_EVENTS });
  }),
);

webhooksRouter.post(
  '/',
  requirePermission('webhook.write'),
  asyncHandler(async (req, res) => {
    const input = endpointSchema.parse(req.body);
    const result = await createEndpoint(req.auth.orgId!, req.auth.user!.id, input);
    await audit(req.auth.orgId!, req.auth.user!.id, 'webhook.created', result.endpoint.id, {
      name: input.name,
      url: result.endpoint.url,
      events: result.endpoint.events,
    });
    // The signing secret is returned exactly once.
    res.status(201).json(result);
  }),
);

webhooksRouter.patch(
  '/:id',
  requirePermission('webhook.write'),
  asyncHandler(async (req, res) => {
    const input = endpointSchema.partial().parse(req.body);
    await updateEndpoint(req.auth.orgId!, req.params.id, input);
    await audit(req.auth.orgId!, req.auth.user!.id, 'webhook.updated', req.params.id, {
      isEnabled: input.isEnabled,
      events: input.events,
    });
    res.json({ endpoint: (await listEndpoints(req.auth.orgId!)).find((row) => row.id === req.params.id) ?? null });
  }),
);

webhooksRouter.delete(
  '/:id',
  requirePermission('webhook.write'),
  asyncHandler(async (req, res) => {
    await deleteEndpoint(req.auth.orgId!, req.params.id);
    await audit(req.auth.orgId!, req.auth.user!.id, 'webhook.deleted', req.params.id);
    res.json({ ok: true });
  }),
);

webhooksRouter.post(
  '/:id/rotate-secret',
  requirePermission('webhook.write'),
  asyncHandler(async (req, res) => {
    const result = await rotateSecret(req.auth.orgId!, req.params.id);
    await audit(req.auth.orgId!, req.auth.user!.id, 'webhook.secret_rotated', req.params.id);
    res.json(result);
  }),
);

webhooksRouter.post(
  '/:id/test',
  requirePermission('webhook.write'),
  asyncHandler(async (req, res) => {
    const result = await testEndpoint(req.auth.orgId!, req.params.id);
    await audit(req.auth.orgId!, req.auth.user!.id, 'webhook.tested', req.params.id, {
      ok: result.ok,
      status: result.status,
    });
    res.status(result.ok ? 200 : 502).json(result);
  }),
);

webhooksRouter.get(
  '/deliveries',
  requirePermission('webhook.read'),
  asyncHandler(async (req, res) => {
    const deliveries = await listDeliveries(req.auth.orgId!, {
      endpointId: typeof req.query.endpointId === 'string' ? req.query.endpointId : null,
      status: typeof req.query.status === 'string' ? req.query.status : null,
      limit: Number(req.query.limit ?? 100),
    });
    res.json({ deliveries, stats: await deliveryStats(req.auth.orgId!) });
  }),
);

webhooksRouter.post(
  '/deliveries/:id/retry',
  requirePermission('webhook.write'),
  asyncHandler(async (req, res) => {
    const result = await retryDelivery(req.auth.orgId!, req.params.id);
    await audit(req.auth.orgId!, req.auth.user!.id, 'webhook.delivery_retried', req.params.id);
    res.status(202).json(result);
  }),
);
