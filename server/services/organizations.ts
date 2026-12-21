import crypto from 'node:crypto';
import { dbOne, dbQuery, withTransaction, type Q } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import type { OrgRole } from '../types.js';
import type { WorkspaceType } from '../lib/workspace-identity.js';
import { recordAudit } from '../lib/audit.js';
import { getPlatformSettings } from './auth.js';

export interface OrgSummary {
  id: string;
  name: string;
  slug: string;
  role: OrgRole;
  planId: string;
  planName: string;
  status: string;
  type: WorkspaceType;
  parentWorkspaceId: string | null;
  memberCount?: number;
  agentCount?: number;
}

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return base || 'workspace';
}

export interface CreateWorkspaceInput {
  type?: WorkspaceType;
  /** Agency workspace id for a client workspace. The agency gains no data access. */
  parentWorkspaceId?: string | null;
}

export async function createOrganization(
  userId: string,
  name: string,
  input: CreateWorkspaceInput = {},
): Promise<{ id: string; slug: string }> {
  const cleanName = name.trim();
  if (cleanName.length < 2) throw ApiError.badRequest('Workspace name must be at least 2 characters');
  const settings = await getPlatformSettings();
  const planId = settings.defaultPlan ?? 'free';

  return withTransaction(async (q) => {
    const plan = await q.query<{ id: string }>('SELECT id FROM plans WHERE id = $1', [planId]);
    if (!plan.rows.length) throw ApiError.badRequest('Default plan is not configured');
    const workspaceType = input.type ?? 'business';
    const parentId = input.parentWorkspaceId ?? null;
    if (parentId) {
      if (workspaceType === 'agency') throw ApiError.badRequest('An agency workspace cannot be a client workspace');
      const parent = await q.query<{ workspace_type: string }>('SELECT workspace_type FROM organizations WHERE id = $1 AND deleted_at IS NULL', [parentId]);
      if (!parent.rows.length) throw ApiError.notFound('Agency workspace not found');
      if (parent.rows[0]!.workspace_type !== 'agency') throw ApiError.badRequest('The parent workspace must be an agency workspace');
    }

    let slug = slugify(cleanName);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const existing = await q.query<{ id: string }>('SELECT id FROM organizations WHERE slug = $1', [slug]);
      if (!existing.rows.length) break;
      slug = `${slugify(cleanName)}-${Math.random().toString(36).slice(2, 6)}`;
    }

    const workspaceId = crypto.randomUUID();
    const { rows } = await q.query<{ id: string; slug: string }>(
      `INSERT INTO organizations (id, name, slug, plan_id, owner_user_id, workspace_type, parent_workspace_id, integration_identity)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, slug`,
      [workspaceId, cleanName, slug, planId, userId, workspaceType, parentId, `workspace_${workspaceId.replace(/-/g, '')}`],
    );
    const org = rows[0]!;
    await q.query(`INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner')`, [
      org.id,
      userId,
    ]);
    await q.query(
      `INSERT INTO subscriptions (org_id, plan_id, status, provider) VALUES ($1, $2, 'active', 'none')
       ON CONFLICT (org_id) DO NOTHING`,
      [org.id, planId],
    );
    await recordAudit(
      { query: q.query.bind(q), exec: q.exec.bind(q) } as Q,
      { orgId: org.id, actorUserId: userId, action: 'organization.created', resourceType: 'organization', resourceId: org.id, metadata: { type: workspaceType, parentWorkspaceId: parentId } },
    );
    return org;
  });
}

export async function listMemberships(userId: string): Promise<OrgSummary[]> {
  const { rows } = await dbQuery<{
    id: string;
    name: string;
    slug: string;
    role: OrgRole;
    plan_id: string;
    plan_name: string;
    status: string;
    workspace_type: WorkspaceType;
    parent_workspace_id: string | null;
    member_count: number;
    agent_count: number;
  }>(
    `SELECT o.id, o.name, o.slug, om.role, o.plan_id, p.name AS plan_name, o.status, o.workspace_type, o.parent_workspace_id,
            (SELECT COUNT(*)::int FROM organization_members m WHERE m.org_id = o.id AND m.status = 'active') AS member_count,
            (SELECT COUNT(*)::int FROM agents a WHERE a.org_id = o.id AND a.deleted_at IS NULL) AS agent_count
     FROM organization_members om
     JOIN organizations o ON o.id = om.org_id
     JOIN plans p ON p.id = o.plan_id
     WHERE om.user_id = $1 AND om.status = 'active' AND o.deleted_at IS NULL
     ORDER BY o.created_at ASC`,
    [userId],
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    slug: row.slug,
    role: row.role,
    planId: row.plan_id,
    planName: row.plan_name,
    status: row.status,
    type: row.workspace_type,
    parentWorkspaceId: row.parent_workspace_id,
    memberCount: row.member_count,
    agentCount: row.agent_count,
  }));
}

export async function resolveMembership(
  userId: string,
  orgId: string,
): Promise<{
  orgId: string; role: OrgRole; orgStatus: string;
  orgType: 'individual' | 'business' | 'agency';
  parentWorkspaceId: string | null;
  integrationIdentity: string;
} | null> {
  const row = await dbOne<{ org_id: string; role: OrgRole; status: string; workspace_type: string; parent_workspace_id: string | null; integration_identity: string }>(
    `SELECT om.org_id, om.role, o.status, o.workspace_type, o.parent_workspace_id, o.integration_identity
     FROM organization_members om JOIN organizations o ON o.id = om.org_id
     WHERE om.user_id = $1 AND om.org_id = $2 AND om.status = 'active' AND o.deleted_at IS NULL`,
    [userId, orgId],
  );
  if (!row) return null;
  return {
    orgId: row.org_id, role: row.role, orgStatus: row.status,
    orgType: row.workspace_type as 'individual' | 'business' | 'agency',
    parentWorkspaceId: row.parent_workspace_id,
    integrationIdentity: row.integration_identity,
  };
}

export async function listMembers(orgId: string) {
  return withTransaction(async (q) => {
    const { rows } = await q.query(
      `SELECT om.id, om.user_id, om.role, om.status, om.created_at, u.name, u.email, u.last_login_at
       FROM organization_members om JOIN users u ON u.id = om.user_id
       WHERE om.org_id = $1 ORDER BY om.created_at ASC`,
      [orgId],
    );
    return rows;
  });
}

export async function updateMemberRole(
  orgId: string,
  memberId: string,
  role: OrgRole,
  actorUserId: string,
): Promise<void> {
  if (role === 'owner') throw ApiError.badRequest('Transfer ownership instead of assigning the owner role');
  await withTransaction(async (q) => {
    const target = await q.query<{ user_id: string; role: string }>(
      'SELECT user_id, role FROM organization_members WHERE id = $1 AND org_id = $2',
      [memberId, orgId],
    );
    const member = target.rows[0];
    if (!member) throw ApiError.notFound('Member not found');
    if (member.role === 'owner') throw ApiError.forbidden('The workspace owner role cannot be changed.', 'owner_role_immutable');
    await q.query('UPDATE organization_members SET role = $1 WHERE id = $2', [role, memberId]);
    await recordAudit(q, {
      orgId,
      actorUserId,
      action: 'member.role_updated',
      resourceType: 'member',
      resourceId: memberId,
      metadata: { role },
    });
  });
}

export async function removeMember(orgId: string, memberId: string, actorUserId: string): Promise<void> {
  await withTransaction(async (q) => {
    const target = await q.query<{ user_id: string; role: string }>(
      'SELECT user_id, role FROM organization_members WHERE id = $1 AND org_id = $2',
      [memberId, orgId],
    );
    const member = target.rows[0];
    if (!member) throw ApiError.notFound('Member not found');
    if (member.role === 'owner') throw ApiError.forbidden('The workspace owner cannot be removed.', 'owner_removal_forbidden');
    await q.query('DELETE FROM organization_members WHERE id = $1', [memberId]);
    await recordAudit(q, {
      orgId,
      actorUserId,
      action: 'member.removed',
      resourceType: 'member',
      resourceId: member.user_id,
    });
  });
}

export async function inviteMember(
  orgId: string,
  actorUserId: string,
  email: string,
  role: Exclude<OrgRole, 'owner'>,
): Promise<{ token: string; expiresAt: string; invitationId: string }> {
  const cleanEmail = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) throw ApiError.badRequest('Enter a valid email address');
  return withTransaction(async (q) => {
    const existingMember = await q.query(
      `SELECT 1 FROM organization_members om JOIN users u ON u.id = om.user_id
       WHERE om.org_id = $1 AND u.email = $2`,
      [orgId, cleanEmail],
    );
    if (existingMember.rows.length) throw ApiError.conflict('That person is already a member');

    const token = randomToken(24);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO invitations (org_id, email, role, token_hash, invited_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (org_id, email) DO UPDATE
         SET role = EXCLUDED.role, token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at,
             accepted_at = NULL, revoked_at = NULL
       RETURNING id`,
      [orgId, cleanEmail, role, sha256(token), actorUserId, expiresAt],
    );
    await recordAudit(q, {
      orgId,
      actorUserId,
      action: 'member.invited',
      resourceType: 'invitation',
      resourceId: rows[0]!.id,
      metadata: { email: cleanEmail, role },
    });
    return { token, expiresAt, invitationId: rows[0]!.id };
  });
}

export async function listInvitations(orgId: string) {
  return withTransaction(async (q) => {
    const { rows } = await q.query(
      `SELECT i.id, i.email, i.role, i.expires_at, i.accepted_at, i.created_at, u.name AS invited_by_name
       FROM invitations i LEFT JOIN users u ON u.id = i.invited_by
       WHERE i.org_id = $1 ORDER BY i.created_at DESC`,
      [orgId],
    );
    return rows;
  });
}

export async function revokeInvitation(orgId: string, invitationId: string, actorUserId: string): Promise<void> {
  await withTransaction(async (q) => {
    await q.query('DELETE FROM invitations WHERE id = $1 AND org_id = $2', [invitationId, orgId]);
    await recordAudit(q, { orgId, actorUserId, action: 'member.invitation_revoked', resourceType: 'invitation', resourceId: invitationId });
  });
}

export async function acceptInvitation(token: string, userId: string, userEmail: string) {
  return withTransaction(async (q) => {
    const { rows } = await q.query<{ id: string; org_id: string; role: OrgRole; email: string; expires_at: string; accepted_at: string | null }>(
      'SELECT id, org_id, role, email, expires_at, accepted_at FROM invitations WHERE token_hash = $1',
      [sha256(token)],
    );
    const invite = rows[0];
    if (!invite) throw ApiError.notFound('This invitation is no longer valid');
    if (invite.accepted_at) throw ApiError.conflict('This invitation has already been used');
    if (new Date(invite.expires_at).getTime() < Date.now()) throw ApiError.badRequest('This invitation has expired');
    if (invite.email.toLowerCase() !== userEmail.toLowerCase()) {
      throw ApiError.forbidden(`This invitation was sent to ${invite.email}. Sign in with that email to accept it.`, 'invitation_email_mismatch');
    }
    await q.query(
      `INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'`,
      [invite.org_id, userId, invite.role],
    );
    await q.query('UPDATE invitations SET accepted_at = now() WHERE id = $1', [invite.id]);
    await recordAudit(q, {
      orgId: invite.org_id,
      actorUserId: userId,
      action: 'member.joined',
      resourceType: 'invitation',
      resourceId: invite.id,
    });
    const org = await q.query<{ id: string; name: string; slug: string }>(
      'SELECT id, name, slug FROM organizations WHERE id = $1',
      [invite.org_id],
    );
    return org.rows[0]!;
  });
}

export async function updateOrganization(
  orgId: string,
  actorUserId: string,
  patch: { name?: string; slug?: string },
): Promise<void> {
  await withTransaction(async (q) => {
    if (patch.slug) {
      const clean = slugify(patch.slug);
      const taken = await q.query('SELECT 1 FROM organizations WHERE slug = $1 AND id <> $2', [clean, orgId]);
      if (taken.rows.length) throw ApiError.conflict('That workspace URL is already taken');
      await q.query('UPDATE organizations SET slug = $1, updated_at = now() WHERE id = $2', [clean, orgId]);
    }
    if (patch.name) {
      if (patch.name.trim().length < 2) throw ApiError.badRequest('Workspace name is too short');
      await q.query('UPDATE organizations SET name = $1, updated_at = now() WHERE id = $2', [patch.name.trim(), orgId]);
    }
    await recordAudit(q, { orgId, actorUserId, action: 'organization.updated', metadata: patch });
  });
}

export async function getOrganization(orgId: string) {
  return withTransaction(async (q) => {
    const { rows } = await q.query(
      `SELECT o.id, o.name, o.slug, o.plan_id, o.status, o.settings, o.created_at, p.name AS plan_name,
              s.status AS subscription_status, s.current_period_end, s.cancel_at_period_end
       FROM organizations o JOIN plans p ON p.id = o.plan_id
       LEFT JOIN subscriptions s ON s.org_id = o.id
       WHERE o.id = $1`,
      [orgId],
    );
    return rows[0] ?? null;
  });
}
