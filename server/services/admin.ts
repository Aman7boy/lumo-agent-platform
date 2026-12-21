import { dbDriver, withPlatform } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { storage } from '../lib/storage.js';
import { jobStats, registeredJobTypes } from './jobs.js';
import { getPlatformSettings, setPlatformSetting } from './auth.js';
import { isPlatformOwner, invalidateSecurityPolicyCache, recordSecurityEvent } from './security.js';
import { brandName } from '../../shared/brand.js';

export async function platformStats() {
  return withPlatform(async (q) => {
    const totals = await q.query<any>(
      `SELECT
         (SELECT COUNT(*)::int FROM organizations) AS organizations,
         (SELECT COUNT(*)::int FROM organizations WHERE status = 'suspended') AS suspended_orgs,
         (SELECT COUNT(*)::int FROM users) AS users,
         (SELECT COUNT(*)::int FROM users WHERE is_platform_admin) AS admins,
         (SELECT COUNT(*)::int FROM agents WHERE deleted_at IS NULL) AS agents,
         (SELECT COUNT(*)::int FROM conversations) AS conversations,
         (SELECT COUNT(*)::int FROM messages) AS messages,
         (SELECT COUNT(*)::int FROM knowledge_sources) AS knowledge_sources,
         (SELECT COUNT(*)::int FROM workflows) AS workflows,
         (SELECT COALESCE(SUM(quantity), 0) FROM usage_records WHERE kind IN ('tokens_in','tokens_out') AND created_at >= date_trunc('month', now())) AS tokens_month,
         (SELECT COUNT(*)::int FROM tool_executions WHERE created_at >= date_trunc('month', now())) AS tools_month,
         (SELECT COALESCE(SUM(quantity), 0) FROM usage_records WHERE kind = 'voice_chars' AND created_at >= date_trunc('month', now())) AS voice_month`,
    );
    const signups = await q.query<any>(
      `SELECT d::date AS day, (SELECT COUNT(*)::int FROM users u WHERE u.created_at::date = d::date) AS users
       FROM generate_series((now()::date - 13), now()::date, interval '1 day') AS d ORDER BY d`,
    );
    const plans = await q.query<any>(
      `SELECT p.id, p.name, COUNT(o.id)::int AS organizations FROM plans p
       LEFT JOIN organizations o ON o.plan_id = p.id GROUP BY p.id, p.name ORDER BY p.sort_order`,
    );
    return {
      totals: totals.rows[0]!,
      signups: signups.rows,
      planDistribution: plans.rows,
    };
  });
}

export async function listOrganizations(search?: string) {
  return withPlatform(async (q) => {
    const params: unknown[] = [];
    let where = '';
    if (search) {
      params.push(`%${search}%`);
      where = `WHERE o.name ILIKE $1 OR o.slug ILIKE $1`;
    }
    const { rows } = await q.query(
      `SELECT o.id, o.name, o.slug, o.status, o.plan_id, p.name AS plan_name, o.created_at,
              u.email AS owner_email, u.name AS owner_name,
              (SELECT COUNT(*)::int FROM organization_members m WHERE m.org_id = o.id AND m.status = 'active') AS members,
              (SELECT COUNT(*)::int FROM agents a WHERE a.org_id = o.id AND a.deleted_at IS NULL) AS agents,
              (SELECT COUNT(*)::int FROM conversations c WHERE c.org_id = o.id) AS conversations,
              (SELECT COALESCE(SUM(quantity), 0) FROM usage_records r
                WHERE r.org_id = o.id AND r.kind IN ('tokens_in','tokens_out')
                  AND r.created_at >= date_trunc('month', now())) AS tokens_month
       FROM organizations o
       JOIN plans p ON p.id = o.plan_id
       LEFT JOIN users u ON u.id = o.owner_user_id
       ${where}
       ORDER BY o.created_at DESC LIMIT 100`,
      params,
    );
    return rows;
  });
}

export async function setOrganizationStatus(orgId: string, adminUserId: string, status: 'active' | 'suspended', reason?: string) {
  await withPlatform(async (q) => {
    const { rowCount } = await q.query('UPDATE organizations SET status = $2, suspended_reason = $3, updated_at = now() WHERE id = $1', [
      orgId,
      status,
      status === 'suspended' ? reason ?? 'Suspended by platform administrator' : null,
    ]);
    if (!rowCount) throw ApiError.notFound('Organization not found');
    await recordAudit(q, {
      orgId,
      actorUserId: adminUserId,
      action: status === 'suspended' ? 'platform.organization_suspended' : 'platform.organization_reactivated',
      resourceType: 'organization',
      resourceId: orgId,
      metadata: { reason },
    });
  });
}

export async function listPlatformUsers(search?: string) {
  return withPlatform(async (q) => {
    const params: unknown[] = [];
    let where = '';
    if (search) {
      params.push(`%${search}%`);
      where = 'WHERE u.email ILIKE $1 OR u.name ILIKE $1';
    }
    const { rows } = await q.query(
      `SELECT u.id, u.email, u.name, u.status, u.is_platform_admin, u.is_platform_owner,
              u.email_verified_at, u.mfa_enabled, u.locked_until, u.created_at, u.last_login_at,
              (SELECT COUNT(*)::int FROM organization_members m WHERE m.user_id = u.id) AS workspaces
       FROM users u ${where} ORDER BY u.created_at DESC LIMIT 100`,
      params,
    );
    return rows;
  });
}

export async function setUserStatus(userId: string, adminUserId: string, status: 'active' | 'suspended') {
  if (userId === adminUserId) throw ApiError.badRequest('You cannot suspend your own account');
  await withPlatform(async (q) => {
    const { rowCount } = await q.query('UPDATE users SET status = $2, updated_at = now() WHERE id = $1', [userId, status]);
    if (!rowCount) throw ApiError.notFound('User not found');
    if (status === 'suspended') await q.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
    await recordAudit(q, {
      orgId: null,
      actorUserId: adminUserId,
      action: status === 'suspended' ? 'platform.user_suspended' : 'platform.user_reactivated',
      resourceType: 'user',
      resourceId: userId,
    });
  });
}

export async function setUserPlatformAdmin(userId: string, adminUserId: string, isAdmin: boolean) {
  if (userId === adminUserId && !isAdmin) throw ApiError.badRequest('You cannot remove your own platform access');
  // Only the platform owner may create or revoke platform administrators.
  if (!(await isPlatformOwner(adminUserId))) {
    throw ApiError.forbidden('Only the platform owner can change platform administrator access.', 'platform_owner_required');
  }
  await withPlatform(async (q) => {
    const target = await q.query<{ is_platform_owner: boolean }>('SELECT is_platform_owner FROM users WHERE id = $1', [userId]);
    if (!target.rows.length) throw ApiError.notFound('User not found');
    if (target.rows[0]!.is_platform_owner) throw ApiError.forbidden('The platform owner account cannot be demoted.', 'platform_owner_immutable');
    await q.query('UPDATE users SET is_platform_admin = $2, updated_at = now() WHERE id = $1', [userId, isAdmin]);
    await recordAudit(q, {
      orgId: null,
      actorUserId: adminUserId,
      action: isAdmin ? 'platform.admin_granted' : 'platform.admin_revoked',
      resourceType: 'user',
      resourceId: userId,
    });
    await q.query(
      `INSERT INTO security_events (user_id, type, severity, metadata) VALUES ($1, $2, 'critical', $3)`,
      [userId, isAdmin ? 'platform.admin_granted' : 'platform.admin_revoked', JSON.stringify({ actorUserId: adminUserId })],
    );
  });
}

export async function listAllPlans() {
  return withPlatform(async (q) => {
    const { rows } = await q.query(
      `SELECT p.*, (SELECT COUNT(*)::int FROM organizations o WHERE o.plan_id = p.id) AS organizations
       FROM plans p ORDER BY p.sort_order`,
    );
    return rows;
  });
}

export async function upsertPlan(adminUserId: string, input: Record<string, any>) {
  if (!input.id?.trim()) throw ApiError.badRequest('Plan id is required');
  await withPlatform(async (q) => {
    await q.query(
      `INSERT INTO plans (id, name, description, price_cents, currency, interval, agent_limit, member_limit,
                          monthly_token_limit, monthly_tool_limit, monthly_voice_chars, storage_mb, features,
                          is_public, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name, description = EXCLUDED.description, price_cents = EXCLUDED.price_cents,
         currency = EXCLUDED.currency, interval = EXCLUDED.interval, agent_limit = EXCLUDED.agent_limit,
         member_limit = EXCLUDED.member_limit, monthly_token_limit = EXCLUDED.monthly_token_limit,
         monthly_tool_limit = EXCLUDED.monthly_tool_limit, monthly_voice_chars = EXCLUDED.monthly_voice_chars,
         storage_mb = EXCLUDED.storage_mb, features = EXCLUDED.features, is_public = EXCLUDED.is_public,
         sort_order = EXCLUDED.sort_order`,
      [
        input.id.trim(),
        input.name ?? input.id,
        input.description ?? null,
        input.priceCents ?? 0,
        input.currency ?? 'usd',
        input.interval ?? 'month',
        input.agentLimit ?? null,
        input.memberLimit ?? null,
        input.monthlyTokenLimit ?? null,
        input.monthlyToolLimit ?? null,
        input.monthlyVoiceChars ?? null,
        input.storageMb ?? null,
        JSON.stringify(input.features ?? {}),
        input.isPublic ?? true,
        input.sortOrder ?? 99,
      ],
    );
    await recordAudit(q, { orgId: null, actorUserId: adminUserId, action: 'platform.plan_saved', resourceType: 'plan', resourceId: input.id });
  });
}

export async function deletePlan(adminUserId: string, planId: string) {
  await withPlatform(async (q) => {
    const used = await q.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM organizations WHERE plan_id = $1', [planId]);
    if ((used.rows[0]?.count ?? 0) > 0) throw ApiError.conflict('This plan is assigned to one or more workspaces');
    await q.query('DELETE FROM plans WHERE id = $1', [planId]);
    await recordAudit(q, { orgId: null, actorUserId: adminUserId, action: 'platform.plan_deleted', resourceType: 'plan', resourceId: planId });
  });
}

export async function listAuditLogs(filters: { orgId?: string; action?: string; limit?: number }) {
  return withPlatform(async (q) => {
    const params: unknown[] = [];
    const conditions: string[] = [];
    if (filters.orgId) {
      params.push(filters.orgId);
      conditions.push(`a.org_id = $${params.length}`);
    }
    if (filters.action) {
      params.push(`%${filters.action}%`);
      conditions.push(`a.action ILIKE $${params.length}`);
    }
    params.push(Math.min(filters.limit ?? 100, 300));
    const { rows } = await q.query(
      `SELECT a.id, a.org_id, a.action, a.resource_type, a.resource_id, a.metadata, a.ip, a.created_at,
              u.email AS actor_email, o.name AS org_name
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_user_id
       LEFT JOIN organizations o ON o.id = a.org_id
       ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
       ORDER BY a.created_at DESC LIMIT $${params.length}`,
      params,
    );
    return rows;
  });
}

export async function systemHealth() {
  const started = Date.now();
  const dbLatency = await withPlatform(async (q) => {
    await q.query('SELECT 1');
    return Date.now() - started;
  });
  const jobs = await jobStats();
  const settings = await getPlatformSettings();
  return {
    status: dbLatency < 1000 ? 'healthy' : 'degraded',
    database: { driver: dbDriver(), latencyMs: dbLatency },
    storage: { driver: storage().describe() },
    jobs: { counts: jobs.counts, recent: jobs.recent, handlerTypes: registeredJobTypes() },
    runtime: {
      uptimeSeconds: Math.round(process.uptime()),
      memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      nodeVersion: process.version,
      env: process.env.NODE_ENV ?? 'development',
    },
    settings,
  };
}

export async function updatePlatformSettings(
  adminUserId: string,
  input: { general?: Record<string, any>; billing?: Record<string, any>; security?: Record<string, any> },
) {
  if (input.general) {
    const current = await getPlatformSettings();
    // Written field by field so a platform settings save can only ever touch the
    // platform's own identity. Customer workspace/company names are stored on the
    // organization and never reach this row.
    await setPlatformSetting('general', {
      signupEnabled: input.general.signupEnabled ?? current.signupEnabled,
      defaultPlan: input.general.defaultPlan ?? current.defaultPlan,
      supportEmail: input.general.supportEmail === undefined ? current.supportEmail : input.general.supportEmail,
      platformName: brandName(input.general.platformName ?? current.platformName),
    });
  }
  if (input.billing) {
    await setPlatformSetting('billing', {
      paymentProvider: 'none',
      currency: 'usd',
      configured: false,
      ...input.billing,
    });
  }
  if (input.security) {
    const current = await getPlatformSettings();
    await setPlatformSetting('security', {
      requireEmailVerification:
        input.security.requireEmailVerification === undefined
          ? current.security.requireEmailVerification
          : Boolean(input.security.requireEmailVerification),
    });
    invalidateSecurityPolicyCache();
  }
  await withPlatform(async (q) => {
    await recordAudit(q, { orgId: null, actorUserId: adminUserId, action: 'platform.settings_updated', metadata: input });
  });
}
