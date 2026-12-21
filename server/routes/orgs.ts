import { Router } from 'express';
import { z } from 'zod';
import { withTenant } from '../db/index.js';
import { asyncHandler, ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import {
  createOrganization,
  getOrganization,
  inviteMember,
  listInvitations,
  listMembers,
  listMemberships,
  removeMember,
  revokeInvitation,
  updateMemberRole,
  updateOrganization,
} from '../services/organizations.js';
import { publicBaseUrl } from '../lib/base-url.js';

export const orgsRouter = Router();

orgsRouter.use(requireAuth);

orgsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const workspaces = await listMemberships(req.auth.user!.id);
    res.json({ workspaces });
  }),
);

orgsRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        name: z.string().min(2).max(80),
        type: z.enum(['individual', 'business', 'agency']).optional(),
        parentWorkspaceId: z.string().uuid().optional(),
      })
      .parse(req.body);
    const org = await createOrganization(req.auth.user!.id, input.name, { type: input.type, parentWorkspaceId: input.parentWorkspaceId ?? null });
    const workspaces = await listMemberships(req.auth.user!.id);
    res.status(201).json({ organization: org, workspaces });
  }),
);

orgsRouter.get(
  '/current',
  requireOrg,
  requirePermission('org.read'),
  asyncHandler(async (req, res) => {
    const org = await getOrganization(req.auth.orgId!);
    if (!org) throw ApiError.notFound('Workspace not found');
    res.json({ organization: org, role: req.auth.role });
  }),
);

orgsRouter.patch(
  '/current',
  requireOrg,
  requirePermission('org.update'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ name: z.string().min(2).max(80).optional(), slug: z.string().min(2).max(40).optional() })
      .parse(req.body);
    await updateOrganization(req.auth.orgId!, req.auth.user!.id, input);
    res.json({ organization: await getOrganization(req.auth.orgId!) });
  }),
);

orgsRouter.get(
  '/current/members',
  requireOrg,
  requirePermission('member.read'),
  asyncHandler(async (req, res) => {
    res.json({ members: await listMembers(req.auth.orgId!) });
  }),
);

orgsRouter.patch(
  '/current/members/:memberId',
  requireOrg,
  requirePermission('member.update'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ role: z.enum(['admin', 'agent_manager', 'member', 'viewer']) })
      .parse(req.body);
    await updateMemberRole(req.auth.orgId!, req.params.memberId, input.role, req.auth.user!.id);
    res.json({ members: await listMembers(req.auth.orgId!) });
  }),
);

orgsRouter.delete(
  '/current/members/:memberId',
  requireOrg,
  requirePermission('member.remove'),
  asyncHandler(async (req, res) => {
    await removeMember(req.auth.orgId!, req.params.memberId, req.auth.user!.id);
    res.json({ members: await listMembers(req.auth.orgId!) });
  }),
);

orgsRouter.get(
  '/current/invitations',
  requireOrg,
  requirePermission('member.read'),
  asyncHandler(async (req, res) => {
    res.json({ invitations: await listInvitations(req.auth.orgId!) });
  }),
);

orgsRouter.post(
  '/current/invitations',
  requireOrg,
  requirePermission('member.invite'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ email: z.string().email(), role: z.enum(['admin', 'agent_manager', 'member', 'viewer']) })
      .parse(req.body);
    const invite = await inviteMember(req.auth.orgId!, req.auth.user!.id, input.email, input.role);
    res.status(201).json({
      invitation: invite,
      inviteUrl: `${publicBaseUrl()}/invite/${invite.token}`,
      note: 'No email provider is configured, so share this link directly. It expires in 7 days.',
    });
  }),
);

orgsRouter.delete(
  '/current/invitations/:id',
  requireOrg,
  requirePermission('member.invite'),
  asyncHandler(async (req, res) => {
    await revokeInvitation(req.auth.orgId!, req.params.id, req.auth.user!.id);
    res.json({ invitations: await listInvitations(req.auth.orgId!) });
  }),
);

orgsRouter.get(
  '/current/audit',
  requireOrg,
  requirePermission('audit.read'),
  asyncHandler(async (req, res) => {
    const limit = Math.min(Number(req.query.limit ?? 50), 200);
    const logs = await withTenant({ orgId: req.auth.orgId!, userId: req.auth.user!.id }, async (q) => {
      const { rows } = await q.query(
        `SELECT a.id, a.action, a.resource_type, a.resource_id, a.metadata, a.created_at,
                u.name AS actor_name, u.email AS actor_email
         FROM audit_logs a LEFT JOIN user_directory u ON u.id = a.actor_user_id
         WHERE a.org_id = $1 ORDER BY a.created_at DESC LIMIT $2`,
        [req.auth.orgId!, limit],
      );
      return rows;
    });
    res.json({ logs });
  }),
);

orgsRouter.post(
  '/current/leave',
  requireOrg,
  asyncHandler(async (req, res) => {
    if (req.auth.role === 'owner') throw ApiError.badRequest('The owner cannot leave the workspace');
    await withTenant({ orgId: req.auth.orgId!, userId: req.auth.user!.id }, async (q) => {
      await q.query('DELETE FROM organization_members WHERE org_id = $1 AND user_id = $2', [
        req.auth.orgId!,
        req.auth.user!.id,
      ]);
      await recordAudit(q, {
        orgId: req.auth.orgId!,
        actorUserId: req.auth.user!.id,
        action: 'member.left',
      });
    });
    res.json({ workspaces: await listMemberships(req.auth.user!.id) });
  }),
);
