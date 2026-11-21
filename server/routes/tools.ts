import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import { createTool, deleteTool, listTools, testHttpTool, updateTool } from '../services/tools.js';
import { pendingApprovals, resumeAfterApproval, toolExecutionLog } from '../services/chat.js';
import {
  deleteCredential,
  integrationOperations,
  listCatalog,
  saveCredentials,
  testCredential,
} from '../services/integrations.js';
import { emitEvent } from '../services/webhooks.js';

export const toolsRouter = Router();
toolsRouter.use(requireAuth, requireOrg);

const toolSchema = z.object({
  name: z.string().min(2).max(120),
  description: z.string().min(5).max(1000),
  key: z.string().max(48).optional(),
  category: z.string().max(60).optional(),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
  url: z.string().max(2000),
  headers: z.record(z.string(), z.string()).optional(),
  query: z.record(z.string(), z.string()).optional(),
  body: z.any().optional(),
  timeoutMs: z.number().int().min(1000).max(60000).optional(),
  schema: z.record(z.string(), z.any()).optional(),
  requiresApproval: z.boolean().optional(),
  isEnabled: z.boolean().optional(),
});

toolsRouter.get(
  '/',
  requirePermission('tool.read'),
  asyncHandler(async (req, res) => {
    res.json({ tools: await listTools(req.auth.orgId!) });
  }),
);

toolsRouter.post(
  '/',
  requirePermission('tool.write'),
  asyncHandler(async (req, res) => {
    const input = toolSchema.parse(req.body);
    res.status(201).json(await createTool(req.auth.orgId!, req.auth.user!.id, input));
  }),
);

toolsRouter.patch(
  '/:id',
  requirePermission('tool.write'),
  asyncHandler(async (req, res) => {
    const input = toolSchema.partial().parse(req.body);
    await updateTool(req.auth.orgId!, req.auth.user!.id, req.params.id, input);
    res.json({ ok: true });
  }),
);

toolsRouter.delete(
  '/:id',
  requirePermission('tool.write'),
  asyncHandler(async (req, res) => {
    await deleteTool(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.json({ ok: true });
  }),
);

toolsRouter.post(
  '/:id/test',
  requirePermission('tool.write'),
  asyncHandler(async (req, res) => {
    const input = z.object({ arguments: z.record(z.string(), z.any()).optional() }).parse(req.body ?? {});
    const result = await testHttpTool(req.auth.orgId!, req.params.id, input.arguments ?? {});
    res.json(result);
  }),
);

toolsRouter.get(
  '/executions',
  requirePermission('tool.read'),
  asyncHandler(async (req, res) => {
    res.json({ executions: await toolExecutionLog(req.auth.orgId!, Number(req.query.limit ?? 100)) });
  }),
);

toolsRouter.get(
  '/approvals',
  requirePermission('tool.read'),
  asyncHandler(async (req, res) => {
    res.json({ approvals: await pendingApprovals(req.auth.orgId!) });
  }),
);

toolsRouter.post(
  '/approvals/:id/approve',
  requirePermission('tool.approve'),
  asyncHandler(async (req, res) => {
    const result = await resumeAfterApproval(req.auth.orgId!, req.params.id, true, req.auth.user!.id);
    res.json(result);
  }),
);

toolsRouter.post(
  '/approvals/:id/reject',
  requirePermission('tool.approve'),
  asyncHandler(async (req, res) => {
    const result = await resumeAfterApproval(req.auth.orgId!, req.params.id, false, req.auth.user!.id);
    res.json(result);
  }),
);

export const integrationsRouter = Router();
integrationsRouter.use(requireAuth, requireOrg);

integrationsRouter.get(
  '/',
  requirePermission('integration.read'),
  asyncHandler(async (req, res) => {
    const catalog = await listCatalog(req.auth.orgId!);
    res.json({
      integrations: catalog.map((item) => ({ ...item, operations: integrationOperations(item.id) })),
    });
  }),
);

integrationsRouter.post(
  '/:id/credentials',
  requirePermission('integration.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        name: z.string().max(60).optional(),
        credentials: z.record(z.string(), z.string()),
      })
      .parse(req.body);
    const saved = await saveCredentials(
      req.auth.orgId!,
      req.auth.user!.id,
      req.params.id,
      input.name ?? 'default',
      input.credentials,
    );
    res.status(201).json(saved);
  }),
);

integrationsRouter.post(
  '/credentials/:id/test',
  requirePermission('integration.write'),
  asyncHandler(async (req, res) => {
    const result = await testCredential(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.status(result.ok ? 200 : 502).json(result);
  }),
);

integrationsRouter.delete(
  '/credentials/:id',
  requirePermission('integration.write'),
  asyncHandler(async (req, res) => {
    await deleteCredential(req.auth.orgId!, req.auth.user!.id, req.params.id);
    await emitEvent(req.auth.orgId!, 'integration.disconnected', { credentialId: req.params.id });
    res.json({ ok: true });
  }),
);
