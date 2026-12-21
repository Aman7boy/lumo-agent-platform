import { dbOne, withTenant, type Q } from '../db/index.js';
import { ApiError } from '../lib/errors.js';

export type UsageKind =
  | 'tokens_in'
  | 'tokens_out'
  | 'tool_execution'
  | 'voice_chars'
  | 'embedding_tokens'
  | 'storage_bytes'
  | 'channel_message';

export interface PlanLimits {
  id: string;
  name: string;
  priceCents: number;
  currency: string;
  agentLimit: number | null;
  memberLimit: number | null;
  monthlyTokenLimit: number | null;
  monthlyToolLimit: number | null;
  monthlyVoiceChars: number | null;
  storageMb: number | null;
  features: Record<string, any>;
}

export interface UsageSummary {
  tokensIn: number;
  tokensOut: number;
  tokensTotal: number;
  toolExecutions: number;
  voiceChars: number;
  embeddingTokens: number;
  storageBytes: number;
  periodStart: string;
  costUsd: number;
}

export async function getOrgPlan(orgId: string): Promise<PlanLimits> {
  const row = await dbOne<{
    id: string;
    name: string;
    price_cents: number;
    currency: string;
    agent_limit: number | null;
    member_limit: number | null;
    monthly_token_limit: number | null;
    monthly_tool_limit: number | null;
    monthly_voice_chars: number | null;
    storage_mb: number | null;
    features: Record<string, any>;
  }>(
    `SELECT p.* FROM organizations o JOIN plans p ON p.id = o.plan_id WHERE o.id = $1`,
    [orgId],
  );
  if (!row) throw ApiError.notFound('Workspace not found');
  return {
    id: row.id,
    name: row.name,
    priceCents: row.price_cents,
    currency: row.currency,
    agentLimit: row.agent_limit,
    memberLimit: row.member_limit,
    monthlyTokenLimit: row.monthly_token_limit,
    monthlyToolLimit: row.monthly_tool_limit,
    monthlyVoiceChars: row.monthly_voice_chars,
    storageMb: row.storage_mb,
    features: row.features ?? {},
  };
}

export async function getUsageSummary(orgId: string): Promise<UsageSummary> {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<{ kind: UsageKind; total: string; cost: string }>(
      `SELECT kind, COALESCE(SUM(quantity), 0) AS total, COALESCE(SUM(cost_usd), 0) AS cost
       FROM usage_records WHERE org_id = $1 AND created_at >= date_trunc('month', now())
       GROUP BY kind`,
      [orgId],
    );
    const totals = new Map(rows.map((row) => [row.kind, Number(row.total)]));
    const storage = await q.query<{ total: string }>(
      'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM knowledge_sources WHERE org_id = $1',
      [orgId],
    );
    const cost = rows.reduce((sum, row) => sum + Number(row.cost), 0);
    const tokensIn = totals.get('tokens_in') ?? 0;
    const tokensOut = totals.get('tokens_out') ?? 0;
    return {
      tokensIn,
      tokensOut,
      tokensTotal: tokensIn + tokensOut,
      toolExecutions: totals.get('tool_execution') ?? 0,
      voiceChars: totals.get('voice_chars') ?? 0,
      embeddingTokens: totals.get('embedding_tokens') ?? 0,
      storageBytes: Number(storage.rows[0]?.total ?? 0),
      periodStart: new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString(),
      costUsd: cost,
    };
  });
}

export async function recordUsage(
  q: Q,
  entry: { orgId: string; agentId?: string | null; kind: UsageKind; quantity: number; costUsd?: number; metadata?: Record<string, unknown> },
): Promise<void> {
  if (!entry.quantity) return;
  await q.query(
    `INSERT INTO usage_records (org_id, agent_id, kind, quantity, cost_usd, metadata)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [entry.orgId, entry.agentId ?? null, entry.kind, entry.quantity, entry.costUsd ?? 0, JSON.stringify(entry.metadata ?? {})],
  );
}

function limitError(plan: string, what: string) {
  return ApiError.forbidden(`The ${plan} plan limit for ${what} has been reached. Upgrade the workspace to continue.`, 'plan_limit');
}

export async function assertCanAddAgent(orgId: string): Promise<void> {
  const plan = await getOrgPlan(orgId);
  if (plan.agentLimit === null) return;
  const count = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM agents WHERE org_id = $1 AND deleted_at IS NULL',
      [orgId],
    );
    return rows[0]?.count ?? 0;
  });
  if (count >= plan.agentLimit) throw limitError(plan.name, `${plan.agentLimit} agents`);
}

export async function assertCanAddMember(orgId: string): Promise<void> {
  const plan = await getOrgPlan(orgId);
  if (plan.memberLimit === null) return;
  const count = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM organization_members WHERE org_id = $1 AND status = 'active'`,
      [orgId],
    );
    return rows[0]?.count ?? 0;
  });
  if (count >= plan.memberLimit) throw limitError(plan.name, `${plan.memberLimit} members`);
}

export async function assertTokenBudget(orgId: string): Promise<void> {
  const plan = await getOrgPlan(orgId);
  if (plan.monthlyTokenLimit === null) return;
  const usage = await getUsageSummary(orgId);
  if (usage.tokensTotal >= plan.monthlyTokenLimit) {
    throw ApiError.forbidden(
      `Monthly token limit reached (${usage.tokensTotal.toLocaleString()} of ${plan.monthlyTokenLimit.toLocaleString()}). Upgrade the plan to keep chatting.`,
      'plan_limit_tokens',
    );
  }
}

export async function assertToolBudget(orgId: string): Promise<void> {
  const plan = await getOrgPlan(orgId);
  if (plan.monthlyToolLimit === null) return;
  const usage = await getUsageSummary(orgId);
  if (usage.toolExecutions >= plan.monthlyToolLimit) {
    throw ApiError.forbidden(`Monthly tool execution limit reached (${plan.monthlyToolLimit}).`, 'plan_limit_tools');
  }
}
