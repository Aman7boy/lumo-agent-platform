import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import { createTool, deleteTool, listTools, testHttpTool, updateTool } from '../services/tools.js';
import { pendingApprovals, resumeAfterApproval, toolExecutionLog } from '../services/chat.js';
import {





} from '../services/integrations.js';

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
