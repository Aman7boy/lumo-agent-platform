import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import {
  createApplication,
  createCredential,
  getApplication,
  handoverApplication,
  listApplications,
  revokeApplication,
  revokeCredential,
  rotateCredential,
  updateApplication,
} from '../services/client-applications.js';

export const applicationsRouter = Router();
applicationsRouter.use(requireAuth, requireOrg);

const environmentSchema = z.enum(['development', 'staging', 'production']);

const createSchema = z.object({
  name: z.string().trim().min(2).max(120),
  domain: z.string().trim().min(3).max(300),
  environment: environmentSchema.optional(),
  agentIds: z.array(z.string().uuid()).max(50).optional(),
  allowedCapabilities: z.array(z.string().max(60)).max(20).optional(),
});

const updateSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  domain: z.string().trim().min(3).max(300).optional(),
  environment: environmentSchema.optional(),
  agentIds: z.array(z.string().uuid()).max(50).optional(),
  allowedCapabilities: z.array(z.string().max(60)).max(20).optional(),
  status: z.enum(['active', 'suspended']).optional(),
});

applicationsRouter.get(
  '/',
  requirePermission('application.read'),
  asyncHandler(async (req, res) => {
    res.json({ applications: await listApplications(req.auth.orgId!) });
  }),
);

applicationsRouter.post(
  '/',
  requirePermission('application.write'),
  asyncHandler(async (req, res) => {
    const input = createSchema.parse(req.body ?? {});
    const result = await createApplication(req.auth.orgId!, req.auth.user!.id, input);
    res.status(201).json({
      ...result,
      note: 'Store clientSecret on your application server only. It is shown once and is never sent to browser JavaScript.',
    });
  }),
);

applicationsRouter.get(
  '/:id',
  requirePermission('application.read'),
  asyncHandler(async (req, res) => {
    res.json(await getApplication(req.auth.orgId!, req.params.id));
  }),
);

applicationsRouter.patch(
  '/:id',
  requirePermission('application.write'),
  asyncHandler(async (req, res) => {
    const input = updateSchema.parse(req.body ?? {});
    await updateApplication(req.auth.orgId!, req.auth.user!.id, req.params.id, input);
    res.json(await getApplication(req.auth.orgId!, req.params.id));
  }),
);

applicationsRouter.delete(
  '/:id',
  requirePermission('application.write'),
  asyncHandler(async (req, res) => {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 300) : undefined;
    res.json(await revokeApplication(req.auth.orgId!, req.auth.user!.id, req.params.id, reason));
  }),
);

applicationsRouter.post(
  '/:id/credentials',
  requirePermission('application.write'),
  asyncHandler(async (req, res) => {
    const input = z.object({ label: z.string().trim().max(80).nullable().optional() }).parse(req.body ?? {});
    const result = await createCredential(req.auth.orgId!, req.auth.user!.id, req.params.id, input.label ?? null);
    res.status(201).json({
      ...result,
      note: 'Store clientSecret on your application server only. It is shown once.',
    });
  }),
);

applicationsRouter.post(
  '/:id/credentials/rotate',
  requirePermission('application.write'),
  asyncHandler(async (req, res) => {
    const input = z.object({ label: z.string().trim().max(80).nullable().optional() }).parse(req.body ?? {});
    const result = await rotateCredential(req.auth.orgId!, req.auth.user!.id, req.params.id, input.label ?? null);
    res.json({
      ...result,
      note: 'All previous credentials and access tokens for this application stop working immediately. Store the new clientSecret once.',
    });
  }),
);

applicationsRouter.post(
  '/:id/credentials/:credentialId/revoke',
  requirePermission('application.write'),
  asyncHandler(async (req, res) => {
    const input = z.object({ reason: z.string().trim().max(200).optional() }).parse(req.body ?? {});
    res.json(
      await revokeCredential(
        req.auth.orgId!,
        req.auth.user!.id,
        req.params.id,
        req.params.credentialId,
        input.reason ?? 'revoked',
      ),
    );
  }),
);

applicationsRouter.post(
  '/:id/handover',
  requirePermission('application.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        domain: z.string().trim().min(3).max(300),
        environment: environmentSchema,
        rotateCredential: z.boolean().optional(),
        notes: z.string().trim().max(500).optional(),
      })
      .parse(req.body ?? {});
    res.json(await handoverApplication(req.auth.orgId!, req.auth.user!.id, req.params.id, input));
  }),
);
