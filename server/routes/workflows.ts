import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import {
  cancelExecution,
  createWorkflow,
  decideWorkflowApproval,
  deleteWorkflow,
  getExecutionDetail,
  getWorkflow,
  listExecutions,
  listWorkflowApprovals,
  listWorkflows,
  queueWorkflowRun,
  retryExecution,
  updateWorkflow,
} from '../services/workflows.js';

export const workflowsRouter = Router();
workflowsRouter.use(requireAuth, requireOrg);

const stepSchema = z.object({
  type: z.enum(['agent', 'tool', 'condition', 'delay', 'notify', 'http', 'browser']),
  name: z.string().min(1).max(120),
  config: z.record(z.string(), z.any()).default({}),
});

const workflowSchema = z.object({
  name: z.string().min(2).max(160),
  description: z.string().max(1000).nullable().optional(),
  triggerType: z.enum(['manual', 'schedule', 'webhook', 'event']),
  triggerConfig: z
    .object({
      intervalMinutes: z.number().int().min(1).max(10080).optional(),
      token: z.string().max(200).optional(),
      agentId: z.string().uuid().optional(),
      event: z.string().max(80).optional(),
    })
    .passthrough()
    .optional(),
  isEnabled: z.boolean().optional(),
  steps: z.array(stepSchema).min(1).max(30),
});

workflowsRouter.get(
  '/',
  requirePermission('workflow.read'),
  asyncHandler(async (req, res) => {
    res.json({ workflows: await listWorkflows(req.auth.orgId!) });
  }),
);

workflowsRouter.post(
  '/',
  requirePermission('workflow.write'),
  asyncHandler(async (req, res) => {
    const input = workflowSchema.parse(req.body);
    res.status(201).json(await createWorkflow(req.auth.orgId!, req.auth.user!.id, input));
  }),
);

workflowsRouter.get(
  '/executions',
  requirePermission('workflow.read'),
  asyncHandler(async (req, res) => {
    res.json({
      executions: await listExecutions(
        req.auth.orgId!,
        typeof req.query.workflowId === 'string' ? req.query.workflowId : undefined,
      ),
    });
  }),
);

workflowsRouter.post(
  '/executions/:id/retry',
  requirePermission('workflow.run'),
  asyncHandler(async (req, res) => {
    res.json(await retryExecution(req.auth.orgId!, req.auth.user!.id, req.params.id));
  }),
);

workflowsRouter.get(
  '/executions/:id',
  requirePermission('workflow.read'),
  asyncHandler(async (req, res) => {
    res.json({ execution: await getExecutionDetail(req.auth.orgId!, req.params.id) });
  }),
);

workflowsRouter.post(
  '/executions/:id/cancel',
  requirePermission('workflow.run'),
  asyncHandler(async (req, res) => {
    res.json(await cancelExecution(req.auth.orgId!, req.auth.user!.id, req.params.id));
  }),
);

workflowsRouter.get(
  '/approvals',
  requirePermission('workflow.read'),
  asyncHandler(async (req, res) => {
    res.json({
      approvals: await listWorkflowApprovals(
        req.auth.orgId!,
        typeof req.query.status === 'string' ? req.query.status : undefined,
      ),
    });
  }),
);

workflowsRouter.post(
  '/approvals/:id/approve',
  requirePermission('tool.approve'),
  asyncHandler(async (req, res) => {
    res.json(await decideWorkflowApproval(req.auth.orgId!, req.auth.user!.id, req.params.id, true));
  }),
);

workflowsRouter.post(
  '/approvals/:id/reject',
  requirePermission('tool.approve'),
  asyncHandler(async (req, res) => {
    res.json(await decideWorkflowApproval(req.auth.orgId!, req.auth.user!.id, req.params.id, false));
  }),
);

workflowsRouter.get(
  '/:id',
  requirePermission('workflow.read'),
  asyncHandler(async (req, res) => {
    res.json(await getWorkflow(req.auth.orgId!, req.params.id));
  }),
);

workflowsRouter.patch(
  '/:id',
  requirePermission('workflow.write'),
  asyncHandler(async (req, res) => {
    const input = workflowSchema.partial().parse(req.body);
    await updateWorkflow(req.auth.orgId!, req.auth.user!.id, req.params.id, input);
    res.json(await getWorkflow(req.auth.orgId!, req.params.id));
  }),
);

workflowsRouter.delete(
  '/:id',
  requirePermission('workflow.write'),
  asyncHandler(async (req, res) => {
    await deleteWorkflow(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.json({ ok: true });
  }),
);

workflowsRouter.post(
  '/:id/run',
  requirePermission('workflow.run'),
  asyncHandler(async (req, res) => {
    const input = z.object({ input: z.record(z.string(), z.any()).optional() }).parse(req.body ?? {});
    const jobId = await queueWorkflowRun(req.auth.orgId!, req.params.id, 'manual', input.input ?? {}, {
      userId: req.auth.user?.id ?? null,
    });
    res.status(202).json({ queued: true, jobId });
  }),
);
