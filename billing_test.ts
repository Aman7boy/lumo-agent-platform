import { dbOne, dbQuery, withTenant, withTransaction } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { getPlatformSettings } from './auth.js';
import { getOrgPlan, getUsageSummary, recordUsage, assertCanAddAgent, assertCanAddMember, assertTokenBudget, assertToolBudget } from './usage.js';
import { randomUUID } from 'node:crypto';
const uuidv4 = () => randomUUID();

/**
 * Billing Account Types
 * - personal: user-specific billing, independent of organization
 * - organization: organization-wide billing, owned by the org
 */

/**
 * List all public plans available for signup
 */
export async function listPublicPlans() {
  const { rows } = await dbQuery(`
    SELECT p.*,
           (SELECT COUNT(*)::int FROM billing_accounts ba WHERE ba.org_id = o.id AND ba.type = 'organization') AS org_subscription_count
    FROM plans p
    JOIN organizations o ON o.plan_id = p.id
    WHERE p.is_public = true
    ORDER BY p.sort_order, p.name
  `);
  return rows.map((row: any) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    price_cents: row.price_cents,
    currency: row.currency,
    interval: row.interval,
    agent_limit: row.agent_limit,
    member_limit: row.member_limit,
    monthly_token_limit: row.monthly_token_limit,
    monthly_tool_limit: row.monthly_tool_limit,
    monthly_voice_chars: row.monthly_voice_chars,
    storage_mb: row.storage_mb,
    features: row.features ?? {},
    is_trial: row.is_trial ?? false,
    trial_duration_days: row.trial_duration_days ?? 0,
  }));
}

/**
 * Get billing overview for an organization
 */
export async function getBillingOverview(orgId: string) {
  const [plan, usage, settings, billingAccount, subscription, invoices] = await Promise.all([
    getOrgPlan(orgId),
    getUsageSummary(orgId),
    getPlatformSettings(),
    dbOne(`
      SELECT ba.*, o.name AS org_name, o.slug AS org_slug
      FROM billing_accounts ba
      JOIN organizations o ON ba.org_id = o.id
      WHERE ba.org_id = $1 AND ba.type = 'organization'
    `, [orgId]),
    dbOne(`
      SELECT * FROM subscriptions WHERE org_id = $1
    `, [orgId]),
    withTenant({ orgId }, async (q) => {
      const { rows } = await q.query(`
        SELECT id, action, metadata, created_at FROM audit_logs
        WHERE org_id = $1 AND action LIKE 'billing.%'
        ORDER BY created_at DESC LIMIT 30
      `, [orgId]);
      return rows;
    }),
    withTenant({ orgId }, async (q) => {
      const { rows } = await q.query(`
        SELECT i.*, ba.name AS billing_name, ba.currency AS billing_currency
        FROM invoices i
        JOIN billing_accounts ba ON ba.id = i.billing_account_id
        WHERE ba.org_id = $1 AND ba.type = 'organization'
        ORDER BY i.created_at DESC LIMIT 20
      `, [orgId]);
      return rows;
    }),
  ]);

  return {
    plan,
    usage,
    billingAccount: billingAccount ?? null,
    subscription: subscription ?? null,
    recentInvoices: invoices ?? [],
    payment: {
      provider: settings.billing?.paymentProvider ?? 'none',
      configured: Boolean(settings.billing?.configured),
    },
  };
}

/**
 * Personal billing overview (user-specific)
 */
export async function getPersonalBillingOverview(userId: string) {
  const billingAccount = await dbOne(`
    SELECT ba.*, u.name AS user_name, u.email AS user_email
    FROM billing_accounts ba
    JOIN users u ON ba.user_id = u.id
    WHERE ba.user_id = $1 AND ba.type = 'personal'
  `, [userId]);

  // Handle case where personal billing account doesn't exist
  if (!billingAccount) {
    return {
      billingAccount: null,
      subscription: null,
      recentInvoices: [],
      payment: { provider: 'none', configured: false },
    };
  }

  const [subscription, invoices] = await Promise.all([
    dbOne(`
      SELECT s.* FROM subscriptions s
      JOIN billing_accounts ba ON ba.org_id = s.org_id
      WHERE ba.user_id = $1 AND ba.type = 'personal'
    `, [userId]),
    withTenant({ orgId: billingAccount.org_id }, async (q) => {
      const { rows } = await q.query(`
        SELECT i.*, ba.name AS billing_name, ba.currency AS billing_currency
        FROM invoices i
        JOIN billing_accounts ba ON ba.id = i.billing_account_id
        WHERE ba.user_id = $1 AND ba.type = 'personal'
        ORDER BY i.created_at DESC LIMIT 20
      `, [userId]);
      return rows;
    }),
  ]);

  return {
    billingAccount: billingAccount.rows[0] ?? null,
    subscription: subscription ?? null,
    recentInvoices: invoices ?? [],
    payment: {
      provider: 'none',
      configured: false,
    },
  };
}

/**
 * Change organization plan (with payment handling)
 */
export async function changePlan(orgId: string, userId: string, planId: string) {
  const target = await dbOne('SELECT * FROM plans WHERE id = $1', [planId]);
  if (!target) throw ApiError.notFound('Plan not found');

  const current = await getOrgPlan(orgId);
  const settings = await getPlatformSettings();
  const paymentConfigured = Boolean(settings.billing?.configured);

  // Check if plan is available (not archived, etc.)
  if (!target.is_public && target.interval === 'month') {
    // Only platform owner can change to non-public plans
    // This is handled by admin route permission checks
  }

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
    await q.query(`
      INSERT INTO subscriptions (org_id, plan_id, status, provider)
      VALUES ($1,$2,'active',COALESCE($3,'none'))
      ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = 'active', updated_at = now()
    `, [orgId, planId, settings.billing?.paymentProvider ?? 'none']);

    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'billing.plan_changed',
      resourceType: 'plan',
      resourceId: planId,
      metadata: { from: current.id, to: planId, priceCents: target.price_cents },
    });
  });

  return { planId, requiresPayment: false, priceCents: target.price_cents, currency: target.currency };
}

/**
 * Cancel organization subscription
 */
export async function cancelSubscription(orgId: string, userId: string) {
  await withTransaction(async (q) => {
    await q.query(`
      UPDATE subscriptions SET cancel_at_period_end = true, updated_at = now() WHERE org_id = $1
    `, [orgId]);

    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'billing.cancellation_requested',
    });
  });

  return { ok: true };
}

/**
 * Set plan by platform administrator
 */
export async function setPlanByAdmin(orgId: string, planId: string, adminUserId: string, note: string) {
  const target = await dbOne('SELECT * FROM plans WHERE id = $1', [planId]);
  if (!target) throw ApiError.notFound('Plan not found');

  await withTransaction(async (q) => {
    await q.query('UPDATE organizations SET plan_id = $2, updated_at = now() WHERE id = $1', [orgId, planId]);
    await q.query(`
      INSERT INTO subscriptions (org_id, plan_id, status, provider)
      VALUES ($1,$2,'active','manual')
      ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, provider = 'manual', status = 'active', updated_at = now()
    `, [orgId, planId]);

    await recordAudit(q, {
      orgId,
      actorUserId: adminUserId,
      action: 'billing.plan_assigned',
      resourceType: 'plan',
      resourceId: planId,
      metadata: { note },
    });
  });

  return { planId };
}

/**
 * Create a personal billing account
 */
export async function createPersonalBillingAccount(userId: string, input: { name: string; currency?: string }) {
  const { name, currency = 'usd' } = input;

  await withTransaction(async (q) => {
    // Check if personal billing already exists
    const existing = await q.query(`
      SELECT id FROM billing_accounts WHERE user_id = $1 AND type = 'personal'
    `, [userId]);

    if (existing.rows.length > 0) {
      throw new ApiError(409, 'Personal billing account already exists for this user');
    }

    const billingId = uuidv4();
    await q.query(`
      INSERT INTO billing_accounts (id, user_id, type, name, currency, status, payment_provider)
      VALUES ($1,$2,'personal',$3,$4,'active','none')
    `, [billingId, userId, name, currency]);

    // Create initial subscription on free plan
    const { rows } = await q.query(`
      SELECT id FROM plans WHERE id = 'free'
    `);
    const planId = rows[0]?.id;
    if (planId) {
      await q.query(`
        INSERT INTO subscriptions (org_id, plan_id, status, provider)
        VALUES ($1,$2,'active','none')
        ON CONFLICT (org_id) DO NOTHING
      `, [billingId, planId]);
    }

    await recordAudit(q, {
      orgId: billingId,
      actorUserId: userId,
      action: 'billing.personal_account_created',
      resourceType: 'billing_account',
      resourceId: billingId,
      metadata: { name, currency },
    });
  });

  return { ok: true };
}

/**
 * Create organization billing account
 */
export async function createOrganizationBillingAccount(orgId: string, input: { name: string; currency?: string; paymentProvider?: string }) {
  const { name, currency = 'usd', paymentProvider = 'none' } = input;

  await withTransaction(async (q) => {
    // Check if organization billing already exists
    const existing = await q.query(`
      SELECT id FROM billing_accounts WHERE org_id = $1 AND type = 'organization'
    `, [orgId]);

    if (existing.rows.length > 0) {
      throw new ApiError(409, 'Organization billing account already exists');
    }

    const billingId = uuidv4();
    await q.query(`
      INSERT INTO billing_accounts (id, org_id, type, name, currency, status, payment_provider)
      VALUES ($1,$2,'organization',$3,$4,'active',$5)
    `, [billingId, orgId, name, currency, paymentProvider]);

    await recordAudit(q, {
      orgId,
      actorUserId: null,
      action: 'billing.org_account_created',
      resourceType: 'billing_account',
      resourceId: billingId,
      metadata: { name, currency, paymentProvider },
    });
  });

  return { ok: true };
}

/**
 * Get available payment providers
 */
export async function listPaymentProviders(organizationId?: string) {
  const q = organizationId
    ? withTenant({ orgId: organizationId }, async (q) => await q.query('SELECT * FROM payment_providers WHERE is_enabled = true'))
    : await dbQuery('SELECT id, name, kind, display_name, status, min_amount_cents, max_amount_cents, currencies FROM payment_providers WHERE is_enabled = true');

  const result = await (organizationId ? q : q);
  return result.rows.map((row: any) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    displayName: row.display_name,
    status: row.status,
    currencies: row.currencies,
    supportedFeatures: row.supported_features,
    minAmountCents: row.min_amount_cents,
    maxAmountCents: row.max_amount_cents,
  }));
}

/**
 * Create checkout session for a plan
 */
export async function createCheckoutSession(orgId: string, planId: string, billingAccountId: string, userId?: string, returnUrl?: string) {
  const plan = await dbOne('SELECT * FROM plans WHERE id = $1', [planId]);
  if (!plan) throw ApiError.notFound('Plan not found');

  const settings = await getPlatformSettings();
  const providerName = settings.billing?.paymentProvider ?? 'none';

  if (providerName === 'none') {
    throw new ApiError(
      402,
      'No payment provider is configured. Contact support or configure a payment provider in platform settings.',
      'no_provider_configured',
    );
  }

  const provider = await dbOne('SELECT * FROM payment_providers WHERE name = $1', [providerName]);
  if (!provider || !provider.is_enabled) {
    throw new ApiError(
      402,
      `Payment provider ${providerName} is not enabled. Contact support.`,
      'provider_not_enabled',
    );
  }

  // Create a pending subscription record
  await withTransaction(async (q) => {
    await q.query(`
      INSERT INTO subscriptions (org_id, plan_id, status, provider)
      VALUES ($1,$2,'pending',$3)
      ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = 'pending', updated_at = now()
    `, [orgId, planId, providerName]);

    // Record the checkout attempt as a payment
    const amountCents = plan.price_cents;
    const currency = plan.currency;

    await q.query(`
      INSERT INTO payments (billing_account_id, provider_id, provider_ref, type, status, amount_cents, currency, description, metadata)
      VALUES ($1,$2,$3,'recurring','pending',$4,$5,$6,$7)
    `, [billingAccountId, provider.id, uuidv4(), amountCents, currency, `Checkout for ${plan.name} plan`, JSON.stringify({ planId, orgId })]);
  });

  // Return provider-specific checkout URL
  if (providerName === 'stripe') {
    return createStripeCheckoutSession(orgId, plan, billingAccountId, userId, returnUrl);
  } else if (providerName === 'manual') {
    return createManualCheckoutSession(orgId, plan, billingAccountId);
  } else if (providerName === 'chapa') {
    return createChapaCheckoutSession(orgId, plan, billingAccountId);
  } else if (providerName === 'telebirr') {
    return createTelebirrCheckoutSession(orgId, plan, billingAccountId);
  } else if (providerName === 'cbe_birr') {
    return createCbeBirrCheckoutSession(orgId, plan, billingAccountId);
  }

  throw new ApiError(400, `Unsupported payment provider: ${providerName}`);
}

/**
 * Stripe checkout session creation (mock - integrate with actual Stripe SDK)
 */
async function createStripeCheckoutSession(orgId: string, plan: any, billingAccountId: string, userId?: string, returnUrl?: string) {
  // In production, integrate with Stripe SDK
  // For now, return a mock session
  const sessionId = uuidv4();
  const checkoutUrl = `/api/billing/stripe/webhook?session_id=${sessionId}&org_id=${orgId}&return_url=${encodeURIComponent(returnUrl || '')}`;

  return {
    id: sessionId,
    url: checkoutUrl,
    status: 'pending',
    expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  };
}

/**
 * Manual payment checkout session
 */
async function createManualCheckoutSession(orgId: string, plan: any, billingAccountId: string) {
  const submissionId = uuidv4();

  return {
    id: submissionId,
    type: 'manual',
    status: 'pending',
    instructions: `To complete payment for the ${plan.name} plan, please:
1. Transfer $${(plan.price_cents / 100).toFixed(2)} ${plan.currency} to the platform's bank account
2. Submit the payment reference below
3. An administrator will verify the payment and activate your subscription`,
    submissionId,
    paymentReference: `REF-${uuidv4().slice(0, 8).toUpperCase()}`,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
  };
}

/**
 * Chapa checkout session (Ethiopian payment provider)
 */
async function createChapaCheckoutSession(orgId: string, plan: any, billingAccountId: string) {
  return {
    provider: 'chapa',
    sessionId: uuidv4(),
    status: 'pending',
    checkoutUrl: `https://api.chapa.co/v1/transaction/initialize?amount=${plan.price_cents / 100}&currency=${plan.currency}&email=&phone=&reference=${uuidv4().slice(0, 12)}`,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  };
}

/**
 * Telebirr checkout session
 */
async function createTelebirrCheckoutSession(orgId: string, plan: any, billingAccountId: string) {
  return {
    provider: 'telebirr',
    sessionId: uuidv4(),
    status: 'pending',
    checkoutUrl: `https://api.telebirr.com/pay?amount=${plan.price_cents / 100}&currency=${plan.currency}&reference=${uuidv4().slice(0, 12)}`,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  };
}

/**
 * CBE Birr checkout session
 */
async function createCbeBirrCheckoutSession(orgId: string, plan: any, billingAccountId: string) {
  return {
    provider: 'cbe_birr',
    sessionId: uuidv4(),
    status: 'pending',
    checkoutUrl: `https://api.cbe-birr.com/pay?amount=${plan.price_cents / 100}&currency=${plan.currency}&reference=${uuidv4().slice(0, 12)}`,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  };
}

/**
 * Handle payment webhook from provider
 */
export async function handlePaymentWebhook(provider: string, event: any, signature?: string) {
  let providerRow: any;

  if (provider === 'stripe') {
    providerRow = await dbOne('SELECT * FROM payment_providers WHERE name = $1', ['stripe']);
  } else if (provider === 'chapa') {
    providerRow = await dbOne('SELECT * FROM payment_providers WHERE name = $1', ['chapa']);
  } else if (provider === 'telebirr') {
    providerRow = await dbOne('SELECT * FROM payment_providers WHERE name = $1', ['telebirr']);
  } else if (provider === 'cbe_birr') {
    providerRow = await dbOne('SELECT * FROM payment_providers WHERE name = $1', ['cbe_birr']);
  } else if (provider === 'manual') {
    providerRow = await dbOne('SELECT * FROM payment_providers WHERE name = $1', ['manual']);
  } else if (provider === 'paypal') {
    providerRow = await dbOne('SELECT * FROM payment_providers WHERE name = $1', ['paypal']);
  } else {
    throw new ApiError(400, `Unknown provider: ${provider}`);
  }

  if (!providerRow) throw new ApiError(404, `Provider ${provider} not configured`);

  // Verify webhook signature (provider-specific)
  const isValid = await verifyWebhookSignature(provider, event, signature);
  if (!isValid) {
    await dbQuery(`
      INSERT INTO billing_webhook_events (provider_id, provider_event_id, event_type, billing_account_id, status, signature, received_at)
      VALUES ($1,$2,$3,$4,'failed',$5,now())
    `, [providerRow.id, event.id ?? uuidv4(), event.type ?? 'unknown', event.billing_account_id ?? null, signature]);

    return { ok: false, error: 'Invalid webhook signature' };
  }

  // Check for duplicate events
  const existing = await dbOne(`
    SELECT id FROM billing_webhook_events
    WHERE provider_id = $1 AND provider_event_id = $2
  `, [providerRow.id, event.id]);

  if (existing) {
    // Already processed, still acknowledge
    return { ok: true, alreadyProcessed: true };
  }

  const eventType = event.type ?? 'unknown';
  const billingAccountId = event.billing_account_id;

  // Process based on event type
  switch (eventType) {
    case 'payment_succeeded':
    case 'charge_succeeded':
      await handlePaymentSucceeded(providerRow, event);
      break;
    case 'payment_failed':
    case 'charge_failed':
      await handlePaymentFailed(providerRow, event);
      break;
    case 'payment_refunded':
    case 'charge_refunded':
      await handlePaymentRefunded(providerRow, event);
      break;
    case 'subscription_created':
      await handleSubscriptionCreated(providerRow, event);
      break;
    case 'subscription_updated':
      await handleSubscriptionUpdated(providerRow, event);
      break;
    case 'subscription_cancelled':
      await handleSubscriptionCancelled(providerRow, event);
      break;
    case 'invoice_created':
      await handleInvoiceCreated(providerRow, event);
      break;
    case 'invoice_paid':
      await handleInvoicePaid(providerRow, event);
      break;
    case 'invoice_void':
      await handleInvoiceVoid(providerRow, event);
      break;
    default:
      // Unknown event, still record it
      await dbQuery(`
        INSERT INTO billing_webhook_events (provider_id, provider_event_id, event_type, billing_account_id, status, signature, received_at)
        VALUES ($1,$2,$3,$4,$5,now())
      `, [providerRow.id, event.id ?? uuidv4(), eventType, billingAccountId ?? null, 'processed']);
  }

  return { ok: true };
}

/**
 * Verify webhook signature for a provider
 */
async function verifyWebhookSignature(provider: string, event: any, signature?: string): Promise<boolean> {
  // Implement provider-specific signature verification
  // Stripe: verify using the endpoint's signing secret
  // Chapa: verify using the webhook secret
  // Manual: always valid (no crypto involved)
  // Paypal: verify using Paypal's webhook signature verification

  if (provider === 'manual') {
    return true; // No signature needed for manual payments
  }

  // For other providers, implement signature verification
  // This is a placeholder - in production, use the provider's SDK
  if (signature) {
    // Basic check - in production, use provider-specific HMAC verification
    return signature.length > 0;
  }

  return false;
}

/**
 * Handle payment succeeded webhook event
 */
async function handlePaymentSucceeded(providerRow: any, event: any) {
  const billingAccountId = event.billing_account_id;

  // Update payment record to succeeded
  await dbQuery(`
    UPDATE payments SET status = 'succeeded', captured_at = now(), updated_at = now()
    WHERE billing_account_id = $1 AND provider_id = $2 AND status = 'pending'
  `, [billingAccountId, providerRow.id]);

  // Update or create subscription as active
  await dbQuery(`
    UPDATE subscriptions SET status = 'active', current_period_start = now(), current_period_end = now() + interval '1 month', cancel_at_period_end = false, updated_at = now()
    WHERE org_id = (SELECT org_id FROM billing_accounts WHERE id = $1)
  `, [billingAccountId]);

  // Generate invoice
  await generateInvoice(billingAccountId, 'issued');

  // Record audit via dbQuery (webhook handler, no transaction)
  await dbQuery(`INSERT INTO audit_logs (org_id, actor_user_id, action, resource_type, resource_id, metadata, ip)
    VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [billingAccountId, null, 'billing.payment_succeeded', 'payment', uuidv4(), JSON.stringify({ provider: providerRow.name, eventId: event.id }), null]);

  // Process billing cycle
  await processBillingCycle(billingAccountId);
}

/**
 * Handle payment failed webhook event
 */
async function handlePaymentFailed(providerRow: any, event: any) {
  const billingAccountId = event.billing_account_id;

  // Update payment record to failed
  await dbQuery(`
    UPDATE payments SET status = 'failed', error_message = $1, updated_at = now()
    WHERE billing_account_id = $2 AND provider_id = $3 AND status = 'pending'
  `, [event.error?.message ?? 'Payment failed', billingAccountId, providerRow.id]);

  // Update subscription to past_due
  await dbQuery(`
    UPDATE subscriptions SET status = 'past_due', updated_at = now()
    WHERE org_id = (SELECT org_id FROM billing_accounts WHERE id = $1)
  `, [billingAccountId]);

  // Record audit via dbQuery (webhook handler, no transaction)
  await dbQuery(`INSERT INTO audit_logs (org_id, actor_user_id, action, resource_type, resource_id, metadata, ip)
    VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [billingAccountId, null, 'billing.payment_failed', 'payment', uuidv4(), JSON.stringify({ provider: providerRow.name, eventId: event.id }), null]);
}

/**
 * Handle payment refunded webhook event
 */
async function handlePaymentRefunded(providerRow: any, event: any) {
  const billingAccountId = event.billing_account_id;
  const paymentId = event.payment_id;

  // Update payment record
  await dbQuery(`
    UPDATE payments SET status = 'refunded', updated_at = now()
    WHERE billing_account_id = $1 AND provider_id = $2 AND status = 'succeeded'
  `, [billingAccountId, providerRow.id]);

  // Create refund record
  await dbQuery(`
    INSERT INTO refunds (payment_id, amount_cents, currency, reason, status, provider_ref)
    VALUES ($1,$2,$3,'${event.reason ?? 'refund'}','processing',$4)
  `, [paymentId, event.amount_cents ?? 0, event.currency ?? 'usd', event.transaction_id ?? uuidv4()]);

  // Update subscription if needed
  await dbQuery(`
    UPDATE subscriptions SET status = 'active' WHERE org_id = $1
  `, [billingAccountId]);

  // Record audit via dbQuery (webhook handler, no transaction)
  await dbQuery(`INSERT INTO audit_logs (org_id, actor_user_id, action, resource_type, resource_id, metadata, ip)
    VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [billingAccountId, null, 'billing.payment_refunded', 'payment', uuidv4(), JSON.stringify({ provider: providerRow.name, eventId: event.id, paymentId }), null]);
}

/**
 * Handle subscription created webhook event
 */
async function handleSubscriptionCreated(providerRow: any, event: any) {
  const billingAccountId = event.billing_account_id;

  await dbQuery(`
    UPDATE subscriptions SET status = 'active', provider = $1, updated_at = now()
    WHERE org_id = (SELECT org_id FROM billing_accounts WHERE id = $2)
  `, [providerRow.name, billingAccountId]);

  await generateInvoice(billingAccountId, 'issued');
}

/**
 * Handle subscription updated webhook event
 */
async function handleSubscriptionUpdated(providerRow: any, event: any) {
  // Handle plan changes, renewal, etc.
  const billingAccountId = event.billing_account_id;

  await dbQuery(`
    UPDATE subscriptions SET updated_at = now()
    WHERE org_id = (SELECT org_id FROM billing_accounts WHERE id = $1)
  `, [billingAccountId]);
}

/**
 * Handle subscription cancelled webhook event
 */
async function handleSubscriptionCancelled(providerRow: any, event: any) {
  const billingAccountId = event.billing_account_id;

  await dbQuery(`
    UPDATE subscriptions SET status = 'canceled', cancel_at_period_end = true, updated_at = now()
    WHERE org_id = (SELECT org_id FROM billing_accounts WHERE id = $1)
  `, [billingAccountId]);

  // Generate final invoice
  await generateInvoice(billingAccountId, 'void');
}

/**
 * Handle invoice created webhook event
 */
async function handleInvoiceCreated(providerRow: any, event: any) {
  // Invoice was created, may need to send to customer
}

/**
 * Handle invoice paid webhook event
 */
async function handleInvoicePaid(providerRow: any, event: any) {
  const billingAccountId = event.billing_account_id;

  await dbQuery(`
    UPDATE invoices SET status = 'paid', paid_at = now(), updated_at = now()
    WHERE billing_account_id = $1
  `, [billingAccountId]);
}

/**
 * Handle invoice voided webhook event
 */
async function handleInvoiceVoid(providerRow: any, event: any) {
  const billingAccountId = event.billing_account_id;

  await dbQuery(`
    UPDATE invoices SET status = 'void', void_reason = $1, updated_at = now()
    WHERE billing_account_id = $2
  `, [event.reason ?? 'Admin voided', billingAccountId]);
}

/**
 * Generate invoice for a billing account
 */
async function generateInvoice(billingAccountId: string, status: 'draft' | 'issued' | 'paid' | 'void' = 'issued') {
  const billingAccount = await dbOne(`
    SELECT ba.*, o.name AS org_name, u.name AS owner_name, u.email AS owner_email
    FROM billing_accounts ba
    JOIN organizations o ON ba.org_id = o.id
    JOIN users u ON o.owner_user_id = u.id
    WHERE ba.id = $1
  `, [billingAccountId]);

  const orgId = billingAccount!.org_id;

  // Get current subscription
  const subscription = await dbOne(`
    SELECT s.*, p.price_cents, p.currency, p.interval, p.name AS plan_name, p.features
    FROM subscriptions s
    JOIN plans p ON p.id = s.plan_id
    WHERE s.org_id = $1
  `, [orgId]);

  // Get usage summary for the current period
  const usage = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(`
      SELECT kind, COALESCE(SUM(quantity), 0) AS total, COALESCE(SUM(cost_usd), 0) AS cost
      FROM usage_records
      WHERE org_id = $1 AND created_at >= date_trunc('month', now())
      GROUP BY kind
    `, [orgId]);
    return rows.reduce((acc: any, row: any) => {
      acc[row.kind] = Number(row.total);
      return acc;
    }, {});
  });

  // Calculate totals
  const priceCents = subscription?.price_cents ?? 0;
  const currency = subscription?.currency ?? 'usd';
  const subTotalCents = priceCents; // Base subscription fee
  const taxCents = Math.round(subTotalCents * 0.15); // 15% tax (configurable)
  const totalCents = subTotalCents + taxCents;

  // Create or update invoice
  const invoiceNumber = `INV-${uuidv4().slice(0, 8).toUpperCase()}`;

  await dbQuery(`
    INSERT INTO invoices (billing_account_id, subscription_id, number, status, period_start, period_end, sub_total_cents, tax_cents, total_cents, currency, description)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
    ON CONFLICT (billing_account_id) DO UPDATE SET
      status = EXCLUDED.status,
      number = EXCLUDED.number,
      period_start = EXCLUDED.period_start,
      period_end = EXCLUDED.period_end,
      sub_total_cents = EXCLUDED.sub_total_cents,
      tax_cents = EXCLUDED.tax_cents,
      total_cents = EXCLUDED.total_cents,
      updated_at = now()
  `, [
    billingAccountId,
    subscription?.id,
    invoiceNumber,
    status,
    new Date().toISOString().slice(0, 10),
    new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
    subTotalCents,
    taxCents,
    totalCents,
    currency,
    `${subscription?.plan_name} plan - ${subscription?.interval} subscription`,
  ]);

  // Add invoice items
  await dbQuery(`
    INSERT INTO invoice_items (invoice_id, type, description, amount_cents, currency, quantity)
    VALUES ($1,'subscription', $2, $3, $4, 1),
           ($1,'usage', $5, $6, 1)
  `, [
    billingAccountId,
    subscription?.plan_name ?? 'Plan',
    subTotalCents,
    currency,
    JSON.stringify(usage),
  ]);

  return {
    id: billingAccountId,
    number: invoiceNumber,
    status,
    subTotalCents,
    taxCents,
    totalCents,
    currency,
    periodStart: new Date().toISOString().slice(0, 10),
    periodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
    description: `${subscription?.plan_name} plan - ${subscription?.interval} subscription`,
  };
}

/**
 * Process billing cycle: calculate usage overages, create monthly snapshot
 */
async function processBillingCycle(billingAccountId: string) {
  const billingAccountResult = await dbOne(`SELECT org_id FROM billing_accounts WHERE id = $1`, [billingAccountId]);
  const orgId = billingAccountResult?.org_id;

  if (!orgId) throw ApiError.notFound('Billing account not found');

  // Get plan limits
  const plan = await dbOne(`SELECT * FROM plans WHERE id = (SELECT plan_id FROM organizations WHERE id = $1)`, [orgId]);

  // Get usage for the month
  const usage = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(`
      SELECT kind, COALESCE(SUM(quantity), 0) AS total, COALESCE(SUM(cost_usd), 0) AS cost
      FROM usage_records
      WHERE org_id = $1 AND created_at >= date_trunc('month', now())
      GROUP BY kind
    `, [orgId]);
    return rows.reduce((acc: any, row: any) => {
      acc[row.kind] = { total: Number(row.total), cost: Number(row.cost) };
      return acc;
    }, {});
  });

  // Calculate overages based on plan
  let overageCents = 0;
  let includedCents = 0;

  if (plan) {
    if (plan.monthly_token_limit && usage.tokens_in) {
      const included = Math.min(usage.tokens_in, plan.monthly_token_limit);
      const overage = Math.max(0, usage.tokens_in - plan.monthly_token_limit);
      // Calculate overage cost (configurable rate)
      const overageRateCents = 1; // 1 cent per token overage (configurable)
      overageCents += Math.round(overage * overageRateCents);
      includedCents += included * overageRateCents; // Simplified
    }

    if (plan.monthly_tool_limit && usage.tool_executions) {
      const overage = Math.max(0, usage.tool_executions - plan.monthly_tool_limit);
      overageCents += Math.round(overage * 5); // 5 cents per tool execution overage
    }
  }

  // Create or update billing cycle snapshot
  const month = new Date().toISOString().slice(0, 7).split('-').join('-'); // YYYY-MM

  await dbQuery(`
    INSERT INTO billing_cycles_snapshot (billing_account_id, organization_id, month, tokens_in, tokens_out, tool_executions, voice_chars, embedding_tokens, storage_bytes, total_cents, included_cents, overage_cents, status)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'closed')
    ON CONFLICT (billing_account_id, month) DO UPDATE SET
      tokens_in = EXCLUDED.tokens_in,
      tokens_out = EXCLUDED.tokens_out,
      tool_executions = EXCLUDED.tool_executions,
      voice_chars = EXCLUDED.voice_chars,
      embedding_tokens = EXCLUDED.embedding_tokens,
      storage_bytes = EXCLUDED.storage_bytes,
      total_cents = EXCLUDED.total_cents,
      included_cents = EXCLUDED.included_cents,
      overage_cents = EXCLUDED.overage_cents,
      closed_at = now(),
      status = 'closed'
  `, [
    billingAccountId,
    orgId,
    month,
    usage.tokens_in ?? 0,
    usage.tokens_out ?? 0,
    usage.tool_executions ?? 0,
    usage.voice_chars ?? 0,
    usage.embedding_tokens ?? 0,
    usage.storage_bytes ?? 0,
    plan?.price_cents ?? 0 + overageCents,
    includedCents,
    overageCents,
  ]);

  // Record billing adjustment for overages
  if (overageCents > 0) {
    await dbQuery(`
      INSERT INTO billing_adjustments (billing_account_id, type, amount_cents, currency, reason, metadata)
      VALUES ($1,'debit',$2,$3,'usage overage', $4)
    `, [billingAccountId, overageCents, 'usd', JSON.stringify({ overageCents })]);
  }
}

/**
 * Record usage with billing awareness
 */
export async function recordBillingUsage(entry: { orgId: string; agentId?: string | null; kind: string; quantity: number; pricingTier?: string }) {
  // Record in usage_records
  await recordUsage(
    null as any, // q will be provided by caller
    {
      orgId: entry.orgId,
      agentId: entry.agentId,
      kind: entry.kind as any,
      quantity: entry.quantity,
      costUsd: entry.quantity * 0.01, // Simplified cost calculation
      metadata: { pricingTier: entry.pricingTier },
    }
  );

  // Also record in billing usage ledger
  const billingAccount = await dbOne(`
    SELECT ba.id, ba.type, o.id AS org_id
    FROM billing_accounts ba
    JOIN organizations o ON ba.org_id = o.id
    WHERE ba.org_id = $1 AND ba.type = 'organization'
  `, [entry.orgId]);

  if (billingAccount) {
    await dbQuery(`
      INSERT INTO billing_usage_ledger (billing_account_id, organization_id, kind, quantity, cost_cents, pricing_tier)
      VALUES ($1,$2,$3,$4,$5,$6)
    `, [billingAccount.id, billingAccount.org_id, entry.kind, entry.quantity, Math.round(entry.quantity * 0.01), entry.pricingTier]);
  }
}

/**
 * Get billing account by ID
 */
export async function getBillingAccount(billingAccountId: string, userId: string) {
  const account = await dbOne(`
    SELECT ba.*, o.name AS org_name, o.slug AS org_slug, u.name AS owner_name, u.email AS owner_email,
           s.status AS subscription_status, s.plan_id, s.provider,
           s.current_period_start, s.current_period_end,
           p.name AS plan_name, p.price_cents, p.currency, p.interval,
           p.agent_limit, p.member_limit, p.monthly_token_limit, p.monthly_tool_limit
    FROM billing_accounts ba
    JOIN organizations o ON ba.org_id = o.id
    JOIN users u ON o.owner_user_id = u.id
    LEFT JOIN subscriptions s ON s.org_id = ba.org_id
    LEFT JOIN plans p ON p.id = s.plan_id
    WHERE ba.id = $1
  `, [billingAccountId]);

  if (!account) throw ApiError.notFound('Billing account not found');

  // Check authorization: user must be org owner or admin
  if (account.type === 'organization' && account.owner_user_id !== userId) {
    const isAdmin = await dbOne(`
      SELECT 1 FROM organization_members
      WHERE org_id = $1 AND user_id = $2 AND role IN ('owner', 'admin') AND status = 'active'
    `, [account.org_id, userId]);

    if (!isAdmin) throw ApiError.forbidden('Not authorized to view this billing account');
  }

  return account;
}

/**
 * Update billing account settings
 */
export async function updateBillingAccount(billingAccountId: string, userId: string, input: { name?: string; currency?: string; timezone?: string }) {
  const account = await dbOne(`SELECT * FROM billing_accounts WHERE id = $1`, [billingAccountId]);

  if (!account) throw ApiError.notFound('Billing account not found');

  // Authorization check
  if (account && account.type === 'organization' && account.owner_user_id !== userId) {
    const isAdmin = await dbOne(`
      SELECT 1 FROM organization_members
      WHERE org_id = $1 AND user_id = $2 AND role IN ('owner', 'admin') AND status = 'active'
    `, [account.org_id, userId]);

    if (!isAdmin) throw ApiError.forbidden('Not authorized to update this billing account');
  }

  await withTransaction(async (q) => {
    const updates: string[] = [];
    const values: any[] = [];
    let paramCount = 1;

    if (input.name !== undefined) {
      updates.push(`name = $${++paramCount}`);
      values.push(input.name);
    }
    if (input.currency !== undefined) {
      updates.push(`currency = $${++paramCount}`);
      values.push(input.currency);
    }
    if (input.timezone !== undefined) {
      updates.push(`timezone = $${++paramCount}`);
      values.push(input.timezone);
    }

    if (updates.length === 0) {
      await q.query(`SELECT 1`);
      return { ok: true };
    }

    values.push(billingAccountId);

    await q.query(`
      UPDATE billing_accounts SET ${updates.join(', ')}, updated_at = now()
      WHERE id = $${paramCount}
    `, values);

    await recordAudit(q, {
      orgId: account.org_id,
      actorUserId: userId,
      action: 'billing.billing_account_updated',
      metadata: { updates: Object.keys(input) },
    });
  });

  return { ok: true };
}

/**
 * Create manual payment submission
 */
export async function createManualPaymentSubmission(billingAccountId: string, userId: string, input: { amountCents: number; currency: string; bankName: string; reference: string; evidenceUrl?: string }) {
  const account = await dbOne(`SELECT * FROM billing_accounts WHERE id = $1`, [billingAccountId]);

  if (!account) throw ApiError.notFound('Billing account not found');

  // Authorization check
  if (account.type === 'organization' && account.owner_user_id !== userId) {
    const isAdmin = await dbOne(`
      SELECT 1 FROM organization_members
      WHERE org_id = $1 AND user_id = $2 AND role IN ('owner', 'admin') AND status = 'active'
    `, [account.org_id, userId]);

    if (!isAdmin) throw ApiError.forbidden('Not authorized to submit manual payments');
  }

  const submissionId = uuidv4();

  await dbQuery(`
    INSERT INTO manual_payment_submissions (billing_account_id, amount_cents, currency, bank_name, reference, evidence_url, status, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,'pending',$7)
  `, [billingAccountId, input.amountCents, input.currency, input.bankName, input.reference, input.evidenceUrl, userId]);

  return { ok: true, submissionId };
}

/**
 * Verify manual payment (admin action)
 */
export async function verifyManualPayment(submissionId: string, adminUserId: string, approved: boolean, reason?: string) {
  await withTransaction(async (q) => {
    await q.query(`
      UPDATE manual_payment_submissions
      SET status = $1, admin_user_id = $2, verified_at = now(), rejection_reason = $3
      WHERE id = $4
    `, [approved ? 'verified' : 'rejected', adminUserId, reason, submissionId]);

    const submissionResult = await q.query(`
      SELECT * FROM manual_payment_submissions WHERE id = $1
    `, [submissionId]);
    const submission = submissionResult.rows[0];

    if (submission?.status === 'verified') {
      // Activate subscription
      const orgIdResult = await q.query(`SELECT org_id FROM billing_accounts WHERE id = $1`, [submission.billing_account_id]);
      const orgId = orgIdResult.rows[0].org_id;

      await q.query(`
        UPDATE subscriptions SET status = 'active', current_period_start = now(), current_period_end = now() + interval '1 month', cancel_at_period_end = false, updated_at = now()
        WHERE org_id = $1
      `, [orgId]);

      // Generate invoice
      await generateInvoice(submission.billing_account_id, 'issued');

      // Record audit
      await recordAudit(q, {
        orgId,
        actorUserId: adminUserId,
        action: 'billing.manual_payment_verified',
        metadata: { submissionId, amountCents: submission.amount_cents },
      });
    } else if (submission?.status === 'rejected') {
      // Record rejection audit
      await recordAudit(q, {
        orgId: submission.billing_account_id,
        actorUserId: adminUserId,
        action: 'billing.manual_payment_rejected',
        metadata: { submissionId, reason },
      });
    }
  });

  return { ok: true };
}

/**
 * Get payment history for a billing account
 */
export async function getPaymentHistory(billingAccountId: string, userId: string) {
  const account = await getBillingAccount(billingAccountId, userId);

  const payments = await dbQuery(`
    SELECT p.*, pr.name AS provider_name
    FROM payments p
    LEFT JOIN payment_providers pr ON p.provider_id = pr.id
    WHERE p.billing_account_id = $1
    ORDER BY p.created_at DESC
  `, [billingAccountId]);

  const invoices = await dbQuery(`
    SELECT i.*, s.status AS subscription_status
    FROM invoices i
    LEFT JOIN subscriptions s ON s.org_id = (SELECT org_id FROM billing_accounts WHERE id = $1)
    WHERE i.billing_account_id = $1
    ORDER BY i.created_at DESC
  `, [billingAccountId]);

  const refunds = await dbQuery(`
    SELECT r.*, p.provider_ref AS payment_provider_ref
    FROM refunds r
    LEFT JOIN payments p ON r.payment_id = p.id
    WHERE r.metadata->>'billing_account_id' = $1 OR r.id IN (
      SELECT metadata->>'refund_payment_id' FROM invoices WHERE billing_account_id = $1
    )
    ORDER BY r.created_at DESC LIMIT 20
  `, [billingAccountId]);

  return { payments: payments.rows, invoices: invoices.rows, refunds: refunds.rows };
}

/**
 * Get invoices for a billing account
 */
export async function getInvoices(billingAccountId: string, userId: string) {
  await getBillingAccount(billingAccountId, userId); // Check authorization

  const invoices = await dbQuery(`
    SELECT i.*, s.status AS subscription_status, p.name AS plan_name
    FROM invoices i
    LEFT JOIN subscriptions s ON s.org_id = (SELECT org_id FROM billing_accounts WHERE id = $1)
    LEFT JOIN plans p ON p.id = s.plan_id
    WHERE i.billing_account_id = $1
    ORDER BY i.created_at DESC
  `, [billingAccountId]);

  return invoices.rows;
}

/**
 * Get subscription status
 */
export async function getSubscriptionStatus(orgId: string) {
  const subscription = await dbOne(`
    SELECT s.*, p.name AS plan_name, p.price_cents, p.currency, p.interval,
           ba.name AS billing_name, ba.currency AS billing_currency,
           ba.payment_provider
    FROM subscriptions s
    JOIN organizations o ON s.org_id = o.id
    JOIN billing_accounts ba ON ba.org_id = o.id AND ba.type = 'organization'
    LEFT JOIN plans p ON p.id = s.plan_id
    WHERE s.org_id = $1
  `, [orgId]);

  const billingAccountResult = await dbOne(`
    SELECT * FROM billing_accounts WHERE org_id = $1 AND type = 'organization'
  `, [orgId]);
  return {
    subscription: subscription ?? null,
    billingAccount: billingAccountResult?.id ?? null,
  };


/**
 * List all plans (admin)
 */
export async function listAllPlansAdmin() {
  const { rows } = await dbQuery(`
    SELECT p.*, COUNT(DISTINCT s.org_id) AS subscriber_count
    FROM plans p
    LEFT JOIN subscriptions s ON s.plan_id = p.id
    GROUP BY p.id
    ORDER BY p.sort_order, p.name
  `);

  return rows.map((row: any) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    price_cents: row.price_cents,
    currency: row.currency,
    interval: row.interval,
    is_public: row.is_public,
    sort_order: row.sort_order,
    subscriber_count: row.subscriber_count,
    features: row.features ?? {},
    agent_limit: row.agent_limit,
    member_limit: row.member_limit,
    monthly_token_limit: row.monthly_token_limit,
    monthly_tool_limit: row.monthly_tool_limit,
    monthly_voice_chars: row.monthly_voice_chars,
    storage_mb: row.storage_mb,
  }));
}

/**
 * Upsert plan (admin)
 */
export async function upsertPlanAdmin(input: {
  planId?: string;
  name: string;
  description?: string;
  priceCents: number;
  currency?: string;
  interval?: string;
  agentLimit?: number;
  memberLimit?: number;
  monthlyTokenLimit?: number;
  monthlyToolLimit?: number;
  monthlyVoiceChars?: number;
  storageMb?: number;
  features?: Record<string, any>;
  isPublic?: boolean;
  sortOrder?: number;
}) {
  const { planId, name, description, priceCents, currency = 'usd', interval = 'month',
    agentLimit, memberLimit, monthlyTokenLimit, monthlyToolLimit, monthlyVoiceChars,
    storageMb, isPublic = true, sortOrder = 0, features } = input;

  if (priceCents < 0) throw new ApiError(400, 'Price must be non-negative', 'invalid_price');

  if (planId) {
    // Update existing plan
    await withTransaction(async (q) => {
      await q.query(`
        UPDATE plans SET
          name = $2, description = $3, price_cents = $4, currency = $5,
          interval = $6, agent_limit = $7, member_limit = $8,
          monthly_token_limit = $9, monthly_tool_limit = $10,
          monthly_voice_chars = $11, storage_mb = $12, features = $13,
          is_public = $14, sort_order = $15, updated_at = now()
        WHERE id = $1
      `, [planId, name, description, priceCents, currency, interval, agentLimit, memberLimit,
        monthlyTokenLimit, monthlyToolLimit, monthlyVoiceChars, storageMb, features, isPublic, sortOrder]);

      await recordAudit(q, {
        orgId: null,
        actorUserId: null,
        action: 'billing.plan_updated',
        metadata: { planId, name, priceCents },
      });
    });
  } else {
    // Create new plan
    const newPlanId = `plan_${uuidv4().slice(0, 8).toUpperCase()}`;

    await dbQuery(`
      INSERT INTO plans (id, name, description, price_cents, currency, interval,
        agent_limit, member_limit, monthly_token_limit, monthly_tool_limit,
        monthly_voice_chars, storage_mb, features, is_public, sort_order, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, now())
    `, [newPlanId, name, description, priceCents, currency, interval, agentLimit, memberLimit,
      monthlyTokenLimit, monthlyToolLimit, monthlyVoiceChars, storageMb, features, isPublic, sortOrder]);

    await recordAudit(
      { orgId: null, actorUserId: null, action: 'billing.plan_created' },
      { metadata: { planId: newPlanId, name, priceCents } }
    );
  }

  return { ok: true };
}

/**
 * Delete plan (admin)
 */
export async function deletePlanAdmin(planId: string, adminUserId: string) {
  // Check if any subscriptions use this plan
  const subscribers = await dbOne(`
    SELECT COUNT(*)::int AS count FROM subscriptions WHERE plan_id = $1
  `, [planId]);

  if (subscribers.count > 0) {
    throw new ApiError(409, `Cannot delete plan ${planId} - it has ${subscribers.count} active subscriptions. Archive the plan instead.`);
  }

  await dbQuery(`DELETE FROM plans WHERE id = $1`, [planId]);

  await recordAudit(
    { orgId: null, actorUserId: adminUserId, action: 'billing.plan_deleted' },
    { metadata: { planId } }
  );

  return { ok: true };
}

/**
 * Create plan feature
 */
export async function createPlanFeature(input: { planId: string; featureKey: string; featureValue?: string; featureGroup?: string }) {
  const { planId, featureKey, featureValue = 'true', featureGroup = 'general' } = input;

  if (!featureKey) throw new ApiValidationError('Feature key is required');

  await dbQuery(`
    INSERT INTO plan_features (plan_id, feature_key, feature_value, feature_group)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (plan_id, feature_key) DO UPDATE SET
      feature_value = EXCLUDED.feature_value,
      feature_group = EXCLUDED.feature_group,
      created_at = now()
  `, [planId, featureKey, featureValue, featureGroup]);

  return { ok: true };
}

/**
 * Get plan features
 */
export async function getPlanFeatures(planId: string) {
  const { rows } = await dbQuery(`
    SELECT feature_key, feature_value, feature_group FROM plan_features WHERE plan_id = $1
  `, [planId]);

  return rows.reduce((acc: any, row: any) => {
    acc[row.feature_key] = { value: row.feature_value, group: row.feature_group };
    return acc;
  }, {});
}

/**
 * Check if user/organization has permission for a feature
 */
export async function checkFeaturePermission(orgId: string, featureKey: string): Promise<boolean> {
  const plan = await getOrgPlan(orgId);
  const features = plan.features;

  if (!features) return false;

  // Check explicit feature permission
  if (features[featureKey] !== undefined) return features[featureKey];

  // Default: allowed unless explicitly denied
  return true;
}

/**
 * Get currency support info
 */
export async function getCurrencySupport() {
  const settings = await getPlatformSettings();
  return {
    defaultCurrency: settings.billing?.currency ?? 'usd',
    supportedCurrencies: ['usd', 'etb'], // Configurable
    etbSupported: settings.billing?.supportsEtb ?? false,
  };
}

/**
 * Get usage analytics for billing
 */
export async function getUsageAnalytics(orgId: string, days: number = 30) {
  const usage = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(`
      SELECT kind, COALESCE(SUM(quantity), 0) AS total, COALESCE(SUM(cost_usd), 0) AS cost,
             DATE(created_at) as day
      FROM usage_records
      WHERE org_id = $1 AND created_at >= now() - interval '$2 days'
      GROUP BY kind, DATE(created_at)
      ORDER BY day DESC, kind
    `, [orgId, days]);

    return rows.reduce((acc: any, row: any) => {
      if (!acc[row.day]) acc[row.day] = {};
      acc[row.day][row.kind] = { total: Number(row.total), cost: Number(row.cost) };
      return acc;
    }, {});
  });

  const summary = await getUsageSummary(orgId);

  return { usage, summary };
}

/**
 * Export functions for route handlers
 */
export type { PlanLimits, UsageSummary } from './usage.js';

/**
 * Payment provider info for frontend
 */
export interface PaymentProviderInfo {
  id: string;
  name: string;
  kind: string;
  displayName: string;
  status: string;
  currencies: string[];
  supportedFeatures: string[];
  minAmountCents?: number;
  maxAmountCents?: number;
}

/**
 * Checkout request
 */
export interface CheckoutRequest {
  orgId: string;
  planId: string;
  billingAccountId: string;
  userId?: string;
  returnUrl?: string;
}

/**
 * Payment webhook event
 */
export interface PaymentWebhookEvent {
  id: string;
  type: string;
  data: any;
  occurring_at?: string;
  object?: string;
