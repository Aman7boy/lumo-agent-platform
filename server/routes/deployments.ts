import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, ApiError } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import { dbQuery, withTenant } from '../db/index.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { recordAudit } from '../lib/audit.js';
import {
  connectTelegram,
  createDeployment,
  deleteDeployment,
  listDeployments,
  registerTelegramWebhook,
  updateDeployment,
} from '../services/deployments.js';
import { config } from '../config.js';

export const deploymentsRouter = Router();
deploymentsRouter.use(requireAuth, requireOrg);

deploymentsRouter.get(
  '/',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json({
      deployments: await listDeployments(
        req.auth.orgId!,
        typeof req.query.agentId === 'string' ? req.query.agentId : undefined,
      ),
    });
  }),
);

deploymentsRouter.post(
  '/',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        agentId: z.string().uuid(),
        channel: z.enum(['link', 'widget', 'telegram', 'api', 'webhook']),
        config: z.record(z.string(), z.any()).optional(),
      })
      .parse(req.body);
    res.status(201).json(await createDeployment(req.auth.orgId!, req.auth.user!.id, input));
  }),
);

deploymentsRouter.post(
  '/telegram',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z.object({ agentId: z.string().uuid(), botToken: z.string().min(10).max(200) }).parse(req.body);
    const result = await connectTelegram(req.auth.orgId!, req.auth.user!.id, input.agentId, input.botToken);
    res.status(201).json(result);
  }),
);

deploymentsRouter.post(
  '/:id/telegram/webhook',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const url = z
      .object({ webhookUrl: z.string().url().optional() })
      .parse(req.body ?? {});
    const webhookUrl = url.webhookUrl ?? `${config.appUrl.replace(/\/$/, '')}/api/public/telegram/${req.params.id}`;
    const result = await registerTelegramWebhook(req.params.id, webhookUrl);
    res.status(result.ok ? 200 : 502).json({ ...result, webhookUrl });
  }),
);

deploymentsRouter.patch(
  '/:id',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ status: z.enum(['active', 'disabled']).optional(), config: z.record(z.string(), z.any()).optional() })
      .parse(req.body);
    await updateDeployment(req.auth.orgId!, req.auth.user!.id, req.params.id, input);
    res.json({ ok: true });
  }),
);

deploymentsRouter.delete(
  '/:id',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    await deleteDeployment(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.json({ ok: true });
  }),
);

export const apiKeysRouter = Router();
apiKeysRouter.use(requireAuth, requireOrg);

apiKeysRouter.get(
  '/',
  requirePermission('apikey.read'),
  asyncHandler(async (req, res) => {
    const keys = await withTenant({ orgId: req.auth.orgId! }, async (q) => {
      const { rows } = await q.query(
        `SELECT id, name, prefix, scopes, last_used_at, revoked_at, created_at FROM api_keys
         WHERE org_id = $1 ORDER BY created_at DESC`,
        [req.auth.orgId!],
      );
      return rows;
    });
    res.json({ keys });
  }),
);

apiKeysRouter.post(
  '/',
  requirePermission('apikey.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ name: z.string().min(2).max(80), scopes: z.array(z.string()).optional() })
      .parse(req.body);
    const scopes = input.scopes?.length ? input.scopes : ['agents:run'];
    const raw = `nx_live_${randomToken(24).replace(/[-_]/g, '')}`;
    const prefix = raw.slice(0, 14);
    const key = await withTenant({ orgId: req.auth.orgId!, userId: req.auth.user!.id }, async (q) => {
      const { rows } = await q.query<{ id: string }>(
        `INSERT INTO api_keys (org_id, name, prefix, key_hash, scopes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [req.auth.orgId!, input.name.trim(), prefix, sha256(raw), scopes, req.auth.user!.id],
      );
      await recordAudit(q, {
        orgId: req.auth.orgId!,
        actorUserId: req.auth.user!.id,
        action: 'apikey.created',
        resourceType: 'api_key',
        resourceId: rows[0]!.id,
        metadata: { name: input.name, scopes },
      });
      return rows[0]!.id;
    });
    // The raw key is returned exactly once; only its hash is stored.
    res.status(201).json({ id: key, key: raw, prefix, scopes });
  }),
);

apiKeysRouter.delete(
  '/:id',
  requirePermission('apikey.write'),
  asyncHandler(async (req, res) => {
    await withTenant({ orgId: req.auth.orgId!, userId: req.auth.user!.id }, async (q) => {
      const { rowCount } = await q.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND org_id = $2', [
        req.params.id,
        req.auth.orgId!,
      ]);
      if (!rowCount) throw ApiError.notFound('API key not found');
      await recordAudit(q, {
        orgId: req.auth.orgId!,
        actorUserId: req.auth.user!.id,
        action: 'apikey.revoked',
        resourceType: 'api_key',
        resourceId: req.params.id,
      });
    });
    res.json({ ok: true });
  }),
);

export async function findApiKeyOwner(token: string) {
  const row = await dbQuery<{ id: string; org_id: string; scopes: string[]; revoked_at: string | null }>(
    'SELECT id, org_id, scopes, revoked_at FROM api_keys WHERE key_hash = $1',
    [sha256(token)],
  );
  return row.rows[0] ?? null;
}
