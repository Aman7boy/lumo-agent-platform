import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import {
  createAccessChannel,
  createClient,
  createClientIdentity,
  createDeployment,
  createOnboardingInvite,
  connectTelegramChannel,
  connectWhatsAppChannel,
  decideApproval,
  deliveryStats,
  ensurePrivateLink,
  getClient,
  getDeployment,
  linkChannelIdentity,
  listApprovals,
  listChannelSessions,
  listClients,
  listClientsForPicker,
  listDeliveryActivity,
  listDeployments,
  listIdentityLinks,
  listOnboardingInvites,
  publishDeployment,
  revokeAccessChannel,
  revokeChannelSession,
  revokeOnboardingInvite,
  rollbackDeployment,
  setDeploymentStatus,
  unlinkChannelIdentity,
  updateAccessChannel,
  updateClient,
  updateDeployment,
} from '../services/delivery.js';

export const deliveryRouter = Router();
deliveryRouter.use(requireAuth, requireOrg);

deliveryRouter.get(
  '/stats',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json(await deliveryStats(req.auth.orgId!));
  }),
);

/* Clients */

deliveryRouter.get(
  '/clients',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json({ clients: await listClients(req.auth.orgId!) });
  }),
);

deliveryRouter.get(
  '/clients-picker',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json({ clients: await listClientsForPicker(req.auth.orgId!) });
  }),
);

deliveryRouter.post(
  '/clients',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        name: z.string().min(1).max(160),
        type: z.enum(['individual', 'business', 'organization', 'team']).optional(),
        contactEmail: z.string().email().nullish(),
        contactPhone: z.string().max(40).nullish(),
      })
      .parse(req.body);
    res.status(201).json(await createClient(req.auth.orgId!, req.auth.user!.id, input));
  }),
);

deliveryRouter.get(
  '/clients/:id',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json(await getClient(req.auth.orgId!, req.params.id));
  }),
);

deliveryRouter.patch(
  '/clients/:id',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        name: z.string().min(1).max(160).optional(),
        type: z.enum(['individual', 'business', 'organization', 'team']).optional(),
        contactEmail: z.string().email().nullish(),
        contactPhone: z.string().max(40).nullish(),
        status: z.enum(['active', 'suspended', 'archived']).optional(),
      })
      .parse(req.body);
    res.json(await updateClient(req.auth.orgId!, req.auth.user!.id, req.params.id, input));
  }),
);

deliveryRouter.post(
  '/clients/:id/identities',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ displayName: z.string().max(160).nullish(), email: z.string().email().nullish() })
      .parse(req.body);
    res.status(201).json(await createClientIdentity(req.auth.orgId!, req.params.id, input));
  }),
);

deliveryRouter.get(
  '/clients/:id/links',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json({ links: await listIdentityLinks(req.auth.orgId!, req.params.id) });
  }),
);

deliveryRouter.post(
  '/clients/:id/links',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        identityId: z.string().uuid(),
        channel: z.enum(['link', 'whatsapp', 'telegram', 'widget']),
        externalId: z.string().min(1).max(200),
      })
      .parse(req.body);
    res.status(201).json(
      await linkChannelIdentity(req.auth.orgId!, req.auth.user!.id, input.identityId, input.channel, input.externalId),
    );
  }),
);

deliveryRouter.delete(
  '/links/:linkId',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    res.json(await unlinkChannelIdentity(req.auth.orgId!, req.auth.user!.id, req.params.linkId));
  }),
);

/* Deployments */

deliveryRouter.get(
  '/deployments',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json({ deployments: await listDeployments(req.auth.orgId!) });
  }),
);

deliveryRouter.post(
  '/deployments',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        clientId: z.string().uuid(),
        agentId: z.string().uuid(),
        name: z.string().min(1).max(160).optional(),
        settings: z.record(z.string(), z.any()).optional(),
      })
      .parse(req.body);
    res.status(201).json(await createDeployment(req.auth.orgId!, req.auth.user!.id, input));
  }),
);

deliveryRouter.get(
  '/deployments/:id',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json(await getDeployment(req.auth.orgId!, req.params.id));
  }),
);

deliveryRouter.patch(
  '/deployments/:id',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ name: z.string().min(1).max(160).optional(), settings: z.record(z.string(), z.any()).optional() })
      .parse(req.body);
    res.json(await updateDeployment(req.auth.orgId!, req.auth.user!.id, req.params.id, input));
  }),
);

deliveryRouter.post(
  '/deployments/:id/publish',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    res.json(await publishDeployment(req.auth.orgId!, req.auth.user!.id, req.params.id));
  }),
);

deliveryRouter.post(
  '/deployments/:id/status',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z.object({ status: z.enum(['active', 'paused', 'suspended', 'archived']) }).parse(req.body);
    res.json(await setDeploymentStatus(req.auth.orgId!, req.auth.user!.id, req.params.id, input.status));
  }),
);

deliveryRouter.post(
  '/deployments/:id/rollback',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z.object({ versionId: z.string().uuid() }).parse(req.body);
    res.json(await rollbackDeployment(req.auth.orgId!, req.auth.user!.id, req.params.id, input.versionId));
  }),
);

deliveryRouter.post(
  '/deployments/:id/link',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    res.status(201).json(await ensurePrivateLink(req.auth.orgId!, req.auth.user!.id, req.params.id));
  }),
);

deliveryRouter.post(
  '/deployments/:id/invites',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ email: z.string().email().nullish(), expiresInDays: z.number().int().min(1).max(30).optional() })
      .parse(req.body ?? {});
    res.status(201).json(await createOnboardingInvite(req.auth.orgId!, req.auth.user!.id, req.params.id, input));
  }),
);

deliveryRouter.get(
  '/deployments/:id/channels',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    const deployment = await getDeployment(req.auth.orgId!, req.params.id);
    res.json({ channels: deployment.channels });
  }),
);

deliveryRouter.post(
  '/deployments/:id/channels',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        channel: z.enum(['link', 'widget']),
        accessMode: z.enum(['public', 'password', 'otp', 'magic_link', 'account', 'invite']).optional(),
        password: z.string().min(4).max(200).optional(),
        allowedDomains: z.array(z.string().max(200)).max(50).optional(),
        config: z.record(z.string(), z.any()).optional(),
      })
      .parse(req.body);
    res.status(201).json(await createAccessChannel(req.auth.orgId!, req.auth.user!.id, req.params.id, input));
  }),
);

deliveryRouter.post(
  '/deployments/:id/channels/whatsapp',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        phoneNumberId: z.string().min(3).max(80).optional(),
        wabaId: z.string().max(80).optional(),
        accessToken: z.string().min(10).max(4000).optional(),
        appSecret: z.string().min(10).max(400).optional(),
        verifyToken: z.string().min(3).max(200).optional(),
        graphVersion: z.string().max(20).optional(),
        useConfiguredProvider: z.boolean().optional(),
      })
      .parse(req.body ?? {});
    res.status(201).json(await connectWhatsAppChannel(req.auth.orgId!, req.auth.user!.id, req.params.id, input));
  }),
);

deliveryRouter.post(
  '/deployments/:id/channels/telegram',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ botToken: z.string().min(10).max(200).optional(), useConfiguredProvider: z.boolean().optional() })
      .parse(req.body ?? {});
    res.status(201).json(await connectTelegramChannel(req.auth.orgId!, req.auth.user!.id, req.params.id, input.botToken));
  }),
);

/* Channels */

deliveryRouter.patch(
  '/channels/:channelId',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        status: z.enum(['active', 'disabled']).optional(),
        accessMode: z.enum(['public', 'password', 'otp', 'magic_link', 'account', 'invite']).optional(),
        password: z.string().min(4).max(200).optional(),
        allowedDomains: z.array(z.string().max(200)).max(50).optional(),
        config: z.record(z.string(), z.any()).optional(),
      })
      .parse(req.body);
    res.json(await updateAccessChannel(req.auth.orgId!, req.auth.user!.id, req.params.channelId, input));
  }),
);

deliveryRouter.delete(
  '/channels/:channelId',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    res.json(await revokeAccessChannel(req.auth.orgId!, req.auth.user!.id, req.params.channelId));
  }),
);

deliveryRouter.get(
  '/channels/:channelId/sessions',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json({ sessions: await listChannelSessions(req.auth.orgId!, req.params.channelId) });
  }),
);

deliveryRouter.delete(
  '/sessions/:sessionId',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    res.json(await revokeChannelSession(req.auth.orgId!, req.auth.user!.id, req.params.sessionId));
  }),
);

/* Delivery operations */

deliveryRouter.get(
  '/invites',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    const deploymentId = typeof req.query.deploymentId === 'string' ? req.query.deploymentId : undefined;
    res.json({ invites: await listOnboardingInvites(req.auth.orgId!, deploymentId) });
  }),
);

deliveryRouter.delete(
  '/invites/:inviteId',
  requirePermission('deployment.write'),
  asyncHandler(async (req, res) => {
    res.json(await revokeOnboardingInvite(req.auth.orgId!, req.auth.user!.id, req.params.inviteId));
  }),
);

deliveryRouter.get(
  '/activity',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json({
      activity: await listDeliveryActivity(req.auth.orgId!, {
        deploymentId: typeof req.query.deploymentId === 'string' ? req.query.deploymentId : undefined,
        limit: typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined,
      }),
    });
  }),
);

deliveryRouter.get(
  '/approvals',
  requirePermission('deployment.read'),
  asyncHandler(async (req, res) => {
    res.json({
      approvals: await listApprovals(req.auth.orgId!, {
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        deploymentId: typeof req.query.deploymentId === 'string' ? req.query.deploymentId : undefined,
      }),
    });
  }),
);

deliveryRouter.post(
  '/approvals/:approvalId/decide',
  requirePermission('tool.approve'),
  asyncHandler(async (req, res) => {
    const input = z.object({ approved: z.boolean() }).parse(req.body);
    res.json(await decideApproval(req.auth.orgId!, req.auth.user!.id, req.params.approvalId, input.approved));
  }),
);
