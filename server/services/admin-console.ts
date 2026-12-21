import { dbOne, dbQuery, withPlatform } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { storage, storageFor } from '../lib/storage.js';
import { logger } from '../lib/logger.js';

export interface OrgQuery {
  search?: string;
  status?: string;
  planId?: string;
  deletion?: string;
  sort?: 'created_at' | 'name' | 'status' | 'tokens_month' | 'agents';
  direction?: 'asc' | 'desc';
  page?: number;
  perPage?: number;
}

function firstParam(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function parseOrgQuery(query: Record<string, unknown>): OrgQuery {
  const sort = firstParam(query.sort);
  return {
    search: firstParam(query.search),
    status: firstParam(query.status),
    planId: firstParam(query.planId),
    deletion: firstParam(query.deletion),
    sort: (['created_at', 'name', 'status', 'tokens_month', 'agents'] as const).includes(sort as any)
      ? (sort as OrgQuery['sort'])
      : 'created_at',
    direction: firstParam(query.direction) === 'asc' ? 'asc' : 'desc',
    page: Math.max(1, Number.parseInt(String(query.page ?? '1'), 10) || 1),
    perPage: Math.min(100, Math.max(5, Number.parseInt(String(query.perPage ?? '25'), 10) || 25)),
  };
}

const ORG_SORTS: Record<NonNullable<OrgQuery['sort']>, string> = {
  created_at: 'o.created_at',
  name: 'o.name',
  status: 'o.status',
  tokens_month: 'tokens_month',
  agents: 'agents',
};

export async function listOrganizationsPaged(options: OrgQuery) {
  return withPlatform(async (q) => {
    const params: unknown[] = [];
    const conditions: string[] = [];
    if (options.search) {
      params.push(`%${options.search}%`);
      conditions.push(`(o.name ILIKE $${params.length} OR o.slug ILIKE $${params.length} OR u.email ILIKE $${params.length})`);
    }
    if (options.status) {
      params.push(options.status);
      conditions.push(`o.status = $${params.length}`);
    }
    if (options.planId) {
      params.push(options.planId);
      conditions.push(`o.plan_id = $${params.length}`);
    }
    if (options.deletion && options.deletion !== 'all') {
      params.push(options.deletion);
      conditions.push(`o.deletion_status = $${params.length}`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const direction = options.direction === 'asc' ? 'ASC' : 'DESC';

    const count = await q.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM organizations o LEFT JOIN users u ON u.id = o.owner_user_id ${where}`,
      params,
    );

    const offset = (options.page! - 1) * options.perPage!;
    params.push(options.perPage!, offset);
    const { rows } = await q.query<any>(
      `SELECT o.id, o.name, o.slug, o.status, o.plan_id, p.name AS plan_name, o.created_at, o.updated_at,
              o.deletion_status, o.deletion_purge_after, o.quotas,
              u.email AS owner_email, u.name AS owner_name,
              (SELECT COUNT(*)::int FROM organization_members m WHERE m.org_id = o.id AND m.status = 'active') AS members,
              (SELECT COUNT(*)::int FROM agents a WHERE a.org_id = o.id AND a.deleted_at IS NULL) AS agents,
              (SELECT COUNT(*)::int FROM conversations c WHERE c.org_id = o.id) AS conversations,
              (SELECT COUNT(*)::int FROM integration_credentials ic WHERE ic.org_id = o.id) AS integrations,
              (SELECT COALESCE(SUM(r.quantity), 0)::int FROM usage_records r
                WHERE r.org_id = o.id AND r.kind IN ('tokens_in','tokens_out')
                  AND r.created_at >= date_trunc('month', now())) AS tokens_month,
              (SELECT COALESCE(SUM(r.quantity), 0)::bigint FROM usage_records r
                WHERE r.org_id = o.id AND r.kind = 'storage_bytes') AS storage_bytes,
              GREATEST(
                o.updated_at,
                COALESCE((SELECT MAX(c.last_message_at) FROM conversations c WHERE c.org_id = o.id), o.updated_at),
                COALESCE((SELECT MAX(a.updated_at) FROM agents a WHERE a.org_id = o.id), o.updated_at)
              ) AS last_activity_at
       FROM organizations o
       JOIN plans p ON p.id = o.plan_id
       LEFT JOIN users u ON u.id = o.owner_user_id
       ${where}
       ORDER BY ${ORG_SORTS[options.sort!]} ${direction}, o.id
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    const total = count.rows[0]?.count ?? 0;
    return {
      organizations: rows,
      total,
      page: options.page!,
      perPage: options.perPage!,
      totalPages: Math.max(1, Math.ceil(total / options.perPage!)),
    };
  });
}

export async function getOrganizationDetail(orgId: string) {
  return withPlatform(async (q) => {
    const org = await q.query<any>(
      `SELECT o.*, p.name AS plan_name, p.price_cents, p.currency, p.agent_limit, p.member_limit,
              p.monthly_token_limit, p.monthly_tool_limit, p.storage_mb,
              u.email AS owner_email, u.name AS owner_name, u.id AS owner_id, u.last_login_at AS owner_last_login
       FROM organizations o
       JOIN plans p ON p.id = o.plan_id
       LEFT JOIN users u ON u.id = o.owner_user_id
       WHERE o.id = $1`,
      [orgId],
    );
    if (!org.rows.length) throw ApiError.notFound('Organization not found');

    const subscription = await q.query<any>(
      `SELECT status, provider, current_period_start, current_period_end, cancel_at_period_end
       FROM subscriptions WHERE org_id = $1`,
      [orgId],
    );
    const members = await q.query<any>(
      `SELECT m.id, m.user_id, m.role, m.status, m.created_at, u.name, u.email, u.last_login_at, u.status AS user_status
       FROM organization_members m JOIN users u ON u.id = m.user_id
       WHERE m.org_id = $1 ORDER BY m.created_at ASC`,
      [orgId],
    );
    const agents = await q.query<any>(
      `SELECT a.id, a.name, a.status, a.ai_model, a.platform_disabled_at, a.platform_disabled_reason,
              a.updated_at, a.created_at, p.name AS provider_name,
              (SELECT COUNT(*)::int FROM conversations c WHERE c.agent_id = a.id) AS conversations,
              (SELECT COUNT(*)::int FROM tool_executions t WHERE t.agent_id = a.id) AS tool_calls,
              (SELECT MAX(c.last_message_at) FROM conversations c WHERE c.agent_id = a.id) AS last_activity_at
       FROM agents a LEFT JOIN ai_providers p ON p.id = a.ai_provider_id
       WHERE a.org_id = $1 AND a.deleted_at IS NULL ORDER BY a.created_at DESC`,
      [orgId],
    );
    const integrations = await q.query<any>(
      `SELECT c.id, c.integration_id, i.name AS integration_name, c.name, c.status, c.last_verified_at,
              c.last_error, c.created_at
       FROM integration_credentials c LEFT JOIN integrations i ON i.id = c.integration_id
       WHERE c.org_id = $1 ORDER BY c.created_at DESC`,
      [orgId],
    );
    const deployments = await q.query<any>(
      `SELECT d.id, d.channel, d.status, d.last_activity_at, d.last_error, a.name AS agent_name
       FROM deployments d JOIN agents a ON a.id = d.agent_id
       WHERE d.org_id = $1 ORDER BY d.created_at DESC`,
      [orgId],
    );
    const usage = await q.query<any>(
      `SELECT kind, COALESCE(SUM(quantity), 0)::float AS quantity
       FROM usage_records WHERE org_id = $1 AND created_at >= date_trunc('month', now())
       GROUP BY kind`,
      [orgId],
    );
    const storageUsage = await q.query<any>(
      `SELECT COALESCE(SUM(quantity), 0)::bigint AS bytes FROM usage_records WHERE org_id = $1 AND kind = 'storage_bytes'`,
      [orgId],
    );
    const toolUsage = await q.query<any>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'error')::int AS failed,
              AVG(duration_ms)::int AS avg_ms
       FROM tool_executions WHERE org_id = $1 AND created_at >= date_trunc('month', now())`,
      [orgId],
    );
    const activity = await q.query<any>(
      `SELECT a.id, a.action, a.resource_type, a.resource_id, a.metadata, a.ip, a.created_at,
              u.email AS actor_email, u.name AS actor_name
       FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id
       WHERE a.org_id = $1 ORDER BY a.created_at DESC LIMIT 60`,
      [orgId],
    );
    const executions = await q.query<any>(
      `SELECT t.id, t.tool_key, t.status, t.error, t.duration_ms, t.created_at, ag.name AS agent_name
       FROM tool_executions t LEFT JOIN agents ag ON ag.id = t.agent_id
       WHERE t.org_id = $1 ORDER BY t.created_at DESC LIMIT 40`,
      [orgId],
    );
    const usageMap: Record<string, number> = {};
    for (const row of usage.rows) usageMap[row.kind] = Number(row.quantity);

    return {
      organization: org.rows[0],
      subscription: subscription.rows[0] ?? null,
      members: members.rows,
      agents: agents.rows,
      integrations: integrations.rows,
      deployments: deployments.rows,
      usage: {
        tokensIn: usageMap.tokens_in ?? 0,
        tokensOut: usageMap.tokens_out ?? 0,
        toolExecutions: usageMap.tool_execution ?? 0,
        voiceChars: usageMap.voice_chars ?? 0,
        embeddingTokens: usageMap.embedding_tokens ?? 0,
        storageBytes: Number(storageUsage.rows[0]?.bytes ?? 0),
        toolStats: toolUsage.rows[0] ?? { total: 0, failed: 0, avg_ms: 0 },
      },
      activity: activity.rows,
      executions: executions.rows,
    };
  });
}

export interface OrgAdminPatch {
  name?: string;
  slug?: string;
  planId?: string;
  status?: 'active' | 'suspended';
  suspendedReason?: string | null;
  quotas?: {
    monthlyTokenLimit?: number | null;
    monthlyToolLimit?: number | null;
    storageMb?: number | null;
    agentLimit?: number | null;
    memberLimit?: number | null;
  };
}

export async function updateOrganizationAsAdmin(orgId: string, actorUserId: string, patch: OrgAdminPatch) {
  await withPlatform(async (q) => {
    const existing = await q.query<any>('SELECT id, name, slug, plan_id, status, quotas FROM organizations WHERE id = $1', [orgId]);
    if (!existing.rows.length) throw ApiError.notFound('Organization not found');

    if (patch.name !== undefined) {
      if (patch.name.trim().length < 2) throw ApiError.badRequest('Organization name is too short');
      await q.query('UPDATE organizations SET name = $2, updated_at = now() WHERE id = $1', [orgId, patch.name.trim()]);
    }
    if (patch.slug !== undefined) {
      const clean = patch.slug
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40);
      if (clean.length < 2) throw ApiError.badRequest('Organization slug is too short');
      const taken = await q.query('SELECT 1 FROM organizations WHERE slug = $1 AND id <> $2', [clean, orgId]);
      if (taken.rows.length) throw ApiError.conflict('That organization URL is already taken');
      await q.query('UPDATE organizations SET slug = $1, updated_at = now() WHERE id = $2', [clean, orgId]);
    }
    if (patch.planId !== undefined) {
      const plan = await q.query('SELECT id FROM plans WHERE id = $1', [patch.planId]);
      if (!plan.rows.length) throw ApiError.badRequest('Unknown plan');
      await q.query('UPDATE organizations SET plan_id = $2, updated_at = now() WHERE id = $1', [orgId, patch.planId]);
      await q.query(
        `INSERT INTO subscriptions (org_id, plan_id, status, provider) VALUES ($1, $2, 'active', 'admin')
         ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, updated_at = now()`,
        [orgId, patch.planId],
      );
    }
    if (patch.status !== undefined) {
      await q.query('UPDATE organizations SET status = $2, suspended_reason = $3, updated_at = now() WHERE id = $1', [
        orgId,
        patch.status,
        patch.status === 'suspended' ? patch.suspendedReason ?? 'Suspended by platform administrator' : null,
      ]);
    }
    if (patch.quotas) {
      const merged = { ...(existing.rows[0]!.quotas ?? {}) };
      for (const [key, value] of Object.entries(patch.quotas)) {
        if (value === null) delete merged[key];
        else if (typeof value === 'number' && Number.isFinite(value) && value >= 0) merged[key] = Math.floor(value);
      }
      await q.query('UPDATE organizations SET quotas = $2::jsonb, updated_at = now() WHERE id = $1', [
        orgId,
        JSON.stringify(merged),
      ]);
    }
    await recordAudit(q, {
      orgId,
      actorUserId,
      action: 'platform.organization_updated',
      resourceType: 'organization',
      resourceId: orgId,
      metadata: { ...patch } as Record<string, unknown>,
    });
  });
}

/* ---------------------------- agent administration ------------------------ */

export interface AgentQuery {
  search?: string;
  status?: string;
  orgId?: string;
  page?: number;
  perPage?: number;
}

export function parseAgentQuery(query: Record<string, unknown>): AgentQuery {
  return {
    search: firstParam(query.search),
    status: firstParam(query.status),
    orgId: firstParam(query.orgId),
    page: Math.max(1, Number.parseInt(String(query.page ?? '1'), 10) || 1),
    perPage: Math.min(100, Math.max(5, Number.parseInt(String(query.perPage ?? '25'), 10) || 25)),
  };
}

export async function listGlobalAgents(options: AgentQuery) {
  return withPlatform(async (q) => {
    const params: unknown[] = [];
    const conditions: string[] = ['a.deleted_at IS NULL'];
    if (options.search) {
      params.push(`%${options.search}%`);
      conditions.push(`(a.name ILIKE $${params.length} OR o.name ILIKE $${params.length})`);
    }
    if (options.status) {
      params.push(options.status);
      conditions.push(`a.status = $${params.length}`);
    }
    if (options.orgId) {
      params.push(options.orgId);
      conditions.push(`a.org_id = $${params.length}`);
    }
    const where = `WHERE ${conditions.join(' AND ')}`;
    const count = await q.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM agents a JOIN organizations o ON o.id = a.org_id ${where}`,
      params,
    );
    params.push(options.perPage!, (options.page! - 1) * options.perPage!);
    const { rows } = await q.query<any>(
      `SELECT a.id, a.name, a.status, a.ai_model, a.platform_disabled_at, a.platform_disabled_reason,
              a.created_at, a.updated_at, a.org_id, o.name AS org_name, o.status AS org_status,
              p.name AS provider_name,
              (SELECT COUNT(*)::int FROM conversations c WHERE c.agent_id = a.id) AS conversations,
              (SELECT COUNT(*)::int FROM tool_executions t WHERE t.agent_id = a.id) AS tool_calls,
              (SELECT COUNT(*)::int FROM tool_executions t WHERE t.agent_id = a.id AND t.status = 'error') AS tool_errors,
              (SELECT MAX(c.last_message_at) FROM conversations c WHERE c.agent_id = a.id) AS last_activity_at
       FROM agents a JOIN organizations o ON o.id = a.org_id
       LEFT JOIN ai_providers p ON p.id = a.ai_provider_id
       ${where}
       ORDER BY a.created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const total = count.rows[0]?.count ?? 0;
    return {
      agents: rows,
      total,
      page: options.page!,
      perPage: options.perPage!,
      totalPages: Math.max(1, Math.ceil(total / options.perPage!)),
    };
  });
}

export async function setAgentPlatformDisabled(
  agentId: string,
  actorUserId: string,
  disabled: boolean,
  reason?: string | null,
) {
  await withPlatform(async (q) => {
    const agent = await q.query<{ org_id: string; name: string }>(
      'SELECT org_id, name FROM agents WHERE id = $1 AND deleted_at IS NULL',
      [agentId],
    );
    if (!agent.rows.length) throw ApiError.notFound('Agent not found');
    await q.query(
      `UPDATE agents SET platform_disabled_at = $2, platform_disabled_reason = $3, updated_at = now() WHERE id = $1`,
      [agentId, disabled ? new Date().toISOString() : null, disabled ? reason ?? 'Disabled by platform administrator' : null],
    );
    await recordAudit(q, {
      orgId: agent.rows[0]!.org_id,
      actorUserId,
      action: disabled ? 'platform.agent_disabled' : 'platform.agent_reenabled',
      resourceType: 'agent',
      resourceId: agentId,
      metadata: { reason: reason ?? null, name: agent.rows[0]!.name },
    });
  });
}

export async function getAgentAdminDetail(agentId: string) {
  return withPlatform(async (q) => {
    const agent = await q.query<any>(
      `SELECT a.*, o.name AS org_name, o.status AS org_status, p.name AS provider_name
       FROM agents a JOIN organizations o ON o.id = a.org_id
       LEFT JOIN ai_providers p ON p.id = a.ai_provider_id
       WHERE a.id = $1 AND a.deleted_at IS NULL`,
      [agentId],
    );
    if (!agent.rows.length) throw ApiError.notFound('Agent not found');
    const tools = await q.query<any>(
      `SELECT t.id, t.key, t.name, t.kind, at.enabled, at.requires_approval
       FROM agent_tools at JOIN tools t ON t.id = at.tool_id WHERE at.agent_id = $1`,
      [agentId],
    );
    const executions = await q.query<any>(
      `SELECT id, tool_key, status, error, duration_ms, created_at FROM tool_executions
       WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [agentId],
    );
    const conversations = await q.query<any>(
      `SELECT id, title, channel, last_message_at AS updated_at FROM conversations WHERE agent_id = $1 ORDER BY last_message_at DESC LIMIT 25`,
      [agentId],
    );
    const row = agent.rows[0]!;
    // Never return provider credentials, agent secrets or message content.
    delete row.voice_settings;
    return { agent: row, tools: tools.rows, executions: executions.rows, conversations: conversations.rows };
  });
}

/* ------------------------------ usage overview ---------------------------- */

export async function platformUsage() {
  return withPlatform(async (q) => {
    const totals = await q.query<any>(
      `SELECT
         (SELECT COALESCE(SUM(quantity),0)::bigint FROM usage_records WHERE kind = 'tokens_in' AND created_at >= date_trunc('month', now())) AS tokens_in,
         (SELECT COALESCE(SUM(quantity),0)::bigint FROM usage_records WHERE kind = 'tokens_out' AND created_at >= date_trunc('month', now())) AS tokens_out,
         (SELECT COALESCE(SUM(quantity),0)::bigint FROM usage_records WHERE kind = 'storage_bytes') AS storage_bytes,
         (SELECT COUNT(*)::int FROM tool_executions WHERE created_at >= date_trunc('month', now())) AS tool_executions,
         (SELECT COUNT(*)::int FROM tool_executions WHERE created_at >= date_trunc('month', now()) AND status = 'error') AS tool_errors,
         (SELECT COUNT(*)::int FROM jobs WHERE status = 'failed') AS failed_jobs,
         (SELECT COUNT(*)::int FROM jobs WHERE status = 'queued') AS queued_jobs,
         (SELECT COUNT(*)::int FROM api_keys WHERE last_used_at >= date_trunc('month', now())) AS active_api_keys`,
    );
    const daily = await q.query<any>(
      `SELECT d::date AS day,
              COALESCE((SELECT SUM(quantity) FROM usage_records r WHERE r.kind IN ('tokens_in','tokens_out') AND r.created_at::date = d::date), 0)::bigint AS tokens,
              (SELECT COUNT(*)::int FROM tool_executions t WHERE t.created_at::date = d::date) AS tool_executions
       FROM generate_series((now()::date - 13), now()::date, interval '1 day') AS d ORDER BY d`,
    );
    const byOrg = await q.query<any>(
      `SELECT o.id, o.name, o.status,
              COALESCE((SELECT SUM(quantity) FROM usage_records r WHERE r.org_id = o.id AND r.kind IN ('tokens_in','tokens_out') AND r.created_at >= date_trunc('month', now())), 0)::bigint AS tokens,
              (SELECT COUNT(*)::int FROM tool_executions t WHERE t.org_id = o.id AND t.created_at >= date_trunc('month', now())) AS tool_executions,
              (SELECT COUNT(*)::int FROM agents a WHERE a.org_id = o.id AND a.deleted_at IS NULL) AS agents
       FROM organizations o ORDER BY tokens DESC LIMIT 20`,
    );
    return { totals: totals.rows[0]!, daily: daily.rows, organizations: byOrg.rows };
  });
}

/* --------------------------- deletion lifecycle --------------------------- */

export async function requestOrganizationDeletion(
  orgId: string,
  actorUserId: string,
  options: { reason?: string; recoveryDays?: number },
) {
  const days = Math.min(90, Math.max(1, options.recoveryDays ?? 14));
  return withPlatform(async (q) => {
    const org = await q.query<{ name: string; deletion_status: string }>(
      'SELECT name, deletion_status FROM organizations WHERE id = $1',
      [orgId],
    );
    if (!org.rows.length) throw ApiError.notFound('Organization not found');
    if (org.rows[0]!.deletion_status === 'pending') throw ApiError.conflict('Deletion is already pending');
    const purgeAfter = new Date(Date.now() + days * 86_400_000).toISOString();
    await q.query(
      `UPDATE organizations SET deletion_status = 'pending', deletion_requested_at = now(),
         deletion_requested_by = $2, deletion_purge_after = $3, deletion_reason = $4,
         status = 'suspended', suspended_reason = 'Scheduled for deletion', updated_at = now()
       WHERE id = $1`,
      [orgId, actorUserId, purgeAfter, options.reason ?? null],
    );
    await q.query(
      `INSERT INTO organization_deletion_events (org_id, org_name, action, status, metadata, actor_user_id)
       VALUES ($1, $2, 'requested', 'pending', $3, $4)`,
      [orgId, org.rows[0]!.name, JSON.stringify({ purgeAfter, recoveryDays: days, reason: options.reason ?? null }), actorUserId],
    );
    await recordAudit(q, {
      orgId,
      actorUserId,
      action: 'platform.organization_deletion_requested',
      resourceType: 'organization',
      resourceId: orgId,
      metadata: { purgeAfter, recoveryDays: days },
    });
    return { purgeAfter, recoveryDays: days };
  });
}

export async function cancelOrganizationDeletion(orgId: string, actorUserId: string) {
  await withPlatform(async (q) => {
    const org = await q.query<{ name: string; deletion_status: string }>(
      'SELECT name, deletion_status FROM organizations WHERE id = $1',
      [orgId],
    );
    if (!org.rows.length) throw ApiError.notFound('Organization not found');
    if (org.rows[0]!.deletion_status !== 'pending') throw ApiError.badRequest('This organization has no pending deletion');
    await q.query(
      `UPDATE organizations SET deletion_status = 'none', deletion_requested_at = NULL, deletion_requested_by = NULL,
         deletion_purge_after = NULL, deletion_reason = NULL, status = 'active', suspended_reason = NULL,
         updated_at = now() WHERE id = $1`,
      [orgId],
    );
    await q.query(
      `INSERT INTO organization_deletion_events (org_id, org_name, action, status, actor_user_id)
       VALUES ($1, $2, 'cancelled', 'none', $3)`,
      [orgId, org.rows[0]!.name, actorUserId],
    );
    await recordAudit(q, {
      orgId,
      actorUserId,
      action: 'platform.organization_deletion_cancelled',
      resourceType: 'organization',
      resourceId: orgId,
    });
  });
}

/**
 * Permanent deletion. Removes organization-owned data through the schema's
 * ON DELETE CASCADE, then best-effort storage cleanup. User accounts are kept:
 * a person may belong to other workspaces.
 */
export async function purgeOrganization(orgId: string, actorUserId: string) {
  const org = await dbOne<{ id: string; name: string; deletion_status: string }>(
    'SELECT id, name, deletion_status FROM organizations WHERE id = $1',
    [orgId],
  );
  if (!org) throw ApiError.notFound('Organization not found');
  if (org.deletion_status !== 'pending') {
    throw ApiError.badRequest('Request deletion before purging an organization');
  }
  await dbQuery("UPDATE organizations SET deletion_status = 'purging', updated_at = now() WHERE id = $1", [orgId]);

  const counts: Record<string, number> = {};
  try {
    const storageKeys = await dbQuery<{ storage_key: string }>(
      'SELECT storage_key FROM documents WHERE org_id = $1 AND storage_key IS NOT NULL',
      [orgId],
    );
    const orgStorage = await storageFor(orgId).catch(() => storage());
    for (const row of storageKeys.rows) {
      await orgStorage.delete(row.storage_key).catch(() => {});
    }
    counts.storageObjects = storageKeys.rows.length;

    for (const [label, sql] of [
      ['agents', 'SELECT COUNT(*)::int AS count FROM agents WHERE org_id = $1'],
      ['conversations', 'SELECT COUNT(*)::int AS count FROM conversations WHERE org_id = $1'],
      ['messages', 'SELECT COUNT(*)::int AS count FROM messages WHERE org_id = $1'],
      ['documents', 'SELECT COUNT(*)::int AS count FROM documents WHERE org_id = $1'],
      ['toolExecutions', 'SELECT COUNT(*)::int AS count FROM tool_executions WHERE org_id = $1'],
      ['integrations', 'SELECT COUNT(*)::int AS count FROM integration_credentials WHERE org_id = $1'],
      ['jobs', 'SELECT COUNT(*)::int AS count FROM jobs WHERE org_id = $1'],
    ] as const) {
      const res = await dbOne<{ count: number }>(sql, [orgId]);
      counts[label] = res?.count ?? 0;
    }

    await withPlatform(async (q) => {
      // Record the deletion before the row (and its FK-linked audit entries) go away.
      await q.query(
        `INSERT INTO organization_deletion_events (org_id, org_name, action, status, metadata, actor_user_id)
         VALUES ($1, $2, 'purged', 'purged', $3, $4)`,
        [orgId, org.name, JSON.stringify(counts), actorUserId],
      );
      await q.query(
        `INSERT INTO audit_logs (org_id, actor_user_id, action, resource_type, resource_id, metadata)
         VALUES (NULL, $1, 'platform.organization_purged', 'organization', $2, $3)`,
        [actorUserId, orgId, JSON.stringify({ name: org.name, counts })],
      );
      await q.query('DELETE FROM organizations WHERE id = $1', [orgId]);
    });
    logger.warn('organization purged', { orgId, counts });
    return { purged: true, counts };
  } catch (error) {
    await dbQuery(
      "UPDATE organizations SET deletion_status = 'failed', updated_at = now() WHERE id = $1",
      [orgId],
    );
    await dbQuery(
      `INSERT INTO organization_deletion_events (org_id, org_name, action, status, metadata, actor_user_id)
       VALUES ($1, $2, 'failed', 'failed', $3, $4)`,
      [orgId, org.name, JSON.stringify({ error: (error as Error).message, counts }), actorUserId],
    ).catch(() => {});
    throw error;
  }
}

export async function listDeletionQueue() {
  return withPlatform(async (q) => {
    const pending = await q.query<any>(
      `SELECT o.id, o.name, o.slug, o.status, o.deletion_status, o.deletion_requested_at, o.deletion_purge_after,
              o.deletion_reason, u.email AS requested_by
       FROM organizations o LEFT JOIN users u ON u.id = o.deletion_requested_by
       WHERE o.deletion_status <> 'none' ORDER BY o.deletion_requested_at DESC`,
    );
    const events = await q.query<any>(
      `SELECT id, org_id, org_name, action, status, metadata, created_at FROM organization_deletion_events
       ORDER BY created_at DESC LIMIT 100`,
    );
    return { pending: pending.rows, events: events.rows };
  });
}
