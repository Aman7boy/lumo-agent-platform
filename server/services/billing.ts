import { dbOne, dbQuery, withTenant } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { getPlatformSettings } from './auth.js';
import { getOrgPlan, getUsageSummary } from './usage.js';

export async function listPublicPlans() {
  const { rows } = await dbQuery<any>('SELECT * FROM plans WHERE is_public ORDER BY sort_order');
  return rows.map((row: any) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    priceCents: row.price_cents,
    currency: row.currency,
    interval: row.interval,
    agentLimit: row.agent_limit,
    memberLimit: row.member_limit,
    monthlyTokenLimit: row.monthly_token_limit,
    monthlyToolLimit: row.monthly_tool_limit,
    monthlyVoiceChars: row.monthly_voice_chars,
    storageMb: row.storage_mb,
    features: row.features,
  }));
}

export async function getBillingOverview(orgId: string) {
  const [plan, usage, settings, subscription] = await Promise.all([
    getOrgPlan(orgId),
    getUsageSummary(orgId),
    getPlatformSettings(),
    dbOne<any>('SELECT * FROM subscriptions WHERE org_id = $1', [orgId]),
  ]);
  const plans = await listPublicPlans();
  const invoices = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT id, action, metadata, created_at FROM audit_logs
       WHERE org_id = $1 AND action LIKE 'billing.%' ORDER BY created_at DESC LIMIT 20`,
      [orgId],
    );
    return rows;
  });
  return {
    plan,
    usage,
    plans,
    subscription: subscription
      ? {
          status: subscription.status,
          provider: subscription.provider,
          currentPeriodStart: subscription.current_period_start,
          currentPeriodEnd: subscription.current_period_end,
          cancelAtPeriodEnd: subscription.cancel_at_period_end,
        }
      : null,
    payment: {
      provider: settings.billing?.paymentProvider ?? 'none',
      configured: Boolean(settings.billing?.configured),
    },
    history: invoices,
  };
}

/**
 * Plan changes are only applied immediately when they do not require payment
 * (free plan, downgrade) or when a payment provider is configured. This never
 * pretends a charge succeeded.
 */
export async function changePlan(orgId: string, userId: string, planId: string) {
  const target = await dbOne<any>('SELECT * FROM plans WHERE id = $1', [planId]);
  if (!target) throw ApiError.notFound('Plan not found');
  const current = await getOrgPlan(orgId);
  const settings = await getPlatformSettings();
  const paymentConfigured = Boolean(settings.billing?.configured);
  const needsPayment = target.price_cents > 0 && !paymentConfigured;

  if (needsPayment) {
    throw new ApiError(
      402,
      `Payments are not configured on this platform yet, so the ${target.name} plan cannot be purchased. Configure a payment provider in platform settings or contact support.`,
      'payment_not_configured',
    );
  }
  if (target.price_cents > 0 && settings.billing?.paymentProvider !== 'manual') {
    throw new ApiError(
      402,
      `The ${target.name} plan requires a checkout session from ${settings.billing?.paymentProvider}. Complete the purchase flow to switch plans.`,
      'checkout_required',
    );
  }

  await withTenant({ orgId, userId }, async (q) => {
    await q.query('UPDATE organizations SET plan_id = $2, updated_at = now() WHERE id = $1', [orgId, planId]);
    await q.query(
      `INSERT INTO subscriptions (org_id, plan_id, status, provider)
       VALUES ($1,$2,'active',COALESCE($3,'none'))
       ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = 'active', updated_at = now()`,
      [orgId, planId, settings.billing?.paymentProvider ?? 'none'],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'billing.plan_changed',
      resourceType: 'plan',
      resourceId: planId,
      metadata: { from: current.id, to: planId, priceCents: target.price_cents },
    });
  });
  return { planId, requiresPayment: false };
}

export async function cancelSubscription(orgId: string, userId: string) {
  await withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `UPDATE subscriptions SET cancel_at_period_end = true, updated_at = now() WHERE org_id = $1`,
      [orgId],
    );
    await recordAudit(q, { orgId, actorUserId: userId, action: 'billing.cancellation_requested' });
  });
  return { ok: true };
}

export async function setPlanByAdmin(orgId: string, planId: string, adminUserId: string, note: string) {
  const target = await dbOne<any>('SELECT * FROM plans WHERE id = $1', [planId]);
  if (!target) throw ApiError.notFound('Plan not found');
  await withTenant({ orgId, userId: adminUserId }, async (q) => {
    await q.query('UPDATE organizations SET plan_id = $2, updated_at = now() WHERE id = $1', [orgId, planId]);
    await q.query(
      `INSERT INTO subscriptions (org_id, plan_id, status, provider)
       VALUES ($1,$2,'active','manual')
       ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, provider = 'manual', status = 'active', updated_at = now()`,
      [orgId, planId],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: adminUserId,
      action: 'billing.plan_assigned',
      resourceType: 'plan',
      resourceId: planId,
      metadata: { note },
    });
  });
}
