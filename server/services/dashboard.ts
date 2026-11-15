import { withTenant } from '../db/index.js';
import { getOrgPlan, getUsageSummary } from './usage.js';

export async function getOverview(orgId: string) {
  const [plan, usage] = await Promise.all([getOrgPlan(orgId), getUsageSummary(orgId)]);

  const data = await withTenant({ orgId }, async (q) => {
    const totals = await q.query<any>(
      `SELECT
         (SELECT COUNT(*)::int FROM agents WHERE org_id = $1 AND deleted_at IS NULL) AS agents_total,
         (SELECT COUNT(*)::int FROM agents WHERE org_id = $1 AND status = 'active' AND deleted_at IS NULL) AS agents_active,
         (SELECT COUNT(*)::int FROM conversations WHERE org_id = $1) AS conversations_total,
         (SELECT COUNT(*)::int FROM conversations WHERE org_id = $1 AND created_at >= now() - interval '7 days') AS conversations_week,
         (SELECT COUNT(*)::int FROM messages WHERE org_id = $1) AS messages_total,
         (SELECT COUNT(*)::int FROM messages WHERE org_id = $1 AND role = 'user') AS user_messages,
         (SELECT COUNT(*)::int FROM tool_executions WHERE org_id = $1) AS tools_total,
         (SELECT COUNT(*)::int FROM tool_executions WHERE org_id = $1 AND status = 'success') AS tools_success,
         (SELECT COUNT(*)::int FROM tool_executions WHERE org_id = $1 AND status = 'pending_approval') AS pending_approvals,
         (SELECT COUNT(*)::int FROM knowledge_sources WHERE org_id = $1) AS knowledge_sources,
         (SELECT COUNT(*)::int FROM knowledge_sources WHERE org_id = $1 AND status = 'error') AS knowledge_errors,
         (SELECT COUNT(*)::int FROM integration_credentials WHERE org_id = $1 AND status = 'connected') AS integrations_connected,
         (SELECT COUNT(*)::int FROM integration_credentials WHERE org_id = $1 AND status = 'error') AS integrations_error,
         (SELECT COUNT(*)::int FROM ai_providers WHERE (org_id = $1 OR org_id IS NULL) AND is_enabled) AS providers_total,
         (SELECT COUNT(*)::int FROM ai_providers WHERE org_id = $1 AND last_test_status = 'error') AS providers_error,
         (SELECT COUNT(*)::int FROM workflows WHERE org_id = $1 AND is_enabled) AS workflows_active,
         (SELECT COUNT(*)::int FROM workflow_executions WHERE org_id = $1 AND status = 'failed') AS workflow_failures,
         (SELECT COUNT(*)::int FROM organization_members WHERE org_id = $1 AND status = 'active') AS members`,
      [orgId],
    );

    const series = await q.query<any>(
      `SELECT d::date AS day,
              (SELECT COALESCE(SUM(quantity), 0) FROM usage_records u
                WHERE u.org_id = $1 AND u.kind IN ('tokens_in','tokens_out') AND u.created_at::date = d::date) AS tokens,
              (SELECT COUNT(*)::int FROM conversations c WHERE c.org_id = $1 AND c.created_at::date = d::date) AS conversations,
              (SELECT COUNT(*)::int FROM tool_executions t WHERE t.org_id = $1 AND t.created_at::date = d::date) AS tool_executions
       FROM generate_series((now()::date - 13), now()::date, interval '1 day') AS d
       ORDER BY d`,
      [orgId],
    );

    const recentActivity = await q.query<any>(
      `SELECT a.id, a.action, a.resource_type, a.resource_id, a.metadata, a.created_at, u.name AS actor_name
       FROM audit_logs a LEFT JOIN user_directory u ON u.id = a.actor_user_id
       WHERE a.org_id = $1 ORDER BY a.created_at DESC LIMIT 12`,
      [orgId],
    );

    const agents = await q.query<any>(
      `SELECT a.id, a.name, a.status, a.avatar_color, a.category,
              (SELECT COUNT(*)::int FROM conversations c WHERE c.agent_id = a.id) AS conversations,
              (SELECT MAX(c.last_message_at) FROM conversations c WHERE c.agent_id = a.id) AS last_active
       FROM agents a WHERE a.org_id = $1 AND a.deleted_at IS NULL
       ORDER BY conversations DESC, a.created_at DESC LIMIT 5`,
      [orgId],
    );

    const channels = await q.query<any>(
      `SELECT channel, COUNT(*)::int AS count FROM conversations WHERE org_id = $1 GROUP BY channel ORDER BY count DESC`,
      [orgId],
    );

    return {
      totals: totals.rows[0]!,
      series: series.rows.map((row: any) => ({
        day: row.day,
        tokens: Number(row.tokens),
        conversations: row.conversations,
        toolExecutions: row.tool_executions,
      })),
      recentActivity: recentActivity.rows,
      topAgents: agents.rows,
      channels: channels.rows,
    };
  });

  return {
    plan,
    usage,
    ...data,
    limits: {
      agents: plan.agentLimit,
      members: plan.memberLimit,
      monthlyTokens: plan.monthlyTokenLimit,
      monthlyTools: plan.monthlyToolLimit,
      monthlyVoiceChars: plan.monthlyVoiceChars,
      storageMb: plan.storageMb,
    },
  };
}

export async function getUsageAnalytics(orgId: string, days = 30) {
  const [plan, usage] = await Promise.all([getOrgPlan(orgId), getUsageSummary(orgId)]);
  const data = await withTenant({ orgId }, async (q) => {
    const series = await q.query<any>(
      `SELECT d::date AS day,
              COALESCE(SUM(u.quantity) FILTER (WHERE u.kind = 'tokens_in'), 0) AS tokens_in,
              COALESCE(SUM(u.quantity) FILTER (WHERE u.kind = 'tokens_out'), 0) AS tokens_out,
              COALESCE(SUM(u.quantity) FILTER (WHERE u.kind = 'tool_execution'), 0) AS tool_executions,
              COALESCE(SUM(u.quantity) FILTER (WHERE u.kind = 'voice_chars'), 0) AS voice_chars
       FROM generate_series((now()::date - ($2::int - 1)), now()::date, interval '1 day') AS d
       LEFT JOIN usage_records u ON u.org_id = $1 AND u.created_at::date = d::date
       GROUP BY d ORDER BY d`,
      [orgId, Math.min(Math.max(days, 7), 90)],
    );
    const byAgent = await q.query<any>(
      `SELECT a.id, a.name, a.avatar_color,
              COALESCE(SUM(u.quantity) FILTER (WHERE u.kind IN ('tokens_in','tokens_out')), 0) AS tokens,
              COALESCE(SUM(u.quantity) FILTER (WHERE u.kind = 'tool_execution'), 0) AS tools,
              COALESCE(SUM(u.quantity) FILTER (WHERE u.kind = 'voice_chars'), 0) AS voice_chars
       FROM agents a LEFT JOIN usage_records u ON u.agent_id = a.id AND u.created_at >= date_trunc('month', now())
       WHERE a.org_id = $1 AND a.deleted_at IS NULL
       GROUP BY a.id ORDER BY tokens DESC LIMIT 10`,
      [orgId],
    );
    const byModel = await q.query<any>(
      `SELECT COALESCE(metadata->>'model', 'unknown') AS model, COALESCE(SUM(quantity), 0) AS tokens
       FROM usage_records WHERE org_id = $1 AND kind = 'tokens_out' AND created_at >= date_trunc('month', now())
       GROUP BY 1 ORDER BY tokens DESC LIMIT 8`,
      [orgId],
    );
    return { series: series.rows, byAgent: byAgent.rows, byModel: byModel.rows };
  });
  return { plan, usage, ...data };
}
