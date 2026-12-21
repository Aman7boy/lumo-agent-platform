/**
 * Payment provider integration layer.
 * Provider-agnostic adapter pattern for Stripe, Chapa, Telebirr, CBE Birr.
 * Each provider implements the same interface; the billing service
 * selects the adapter based on the payment_providers table configuration.
 *
 * CRITICAL SECURITY RULES:
 * - Never trust frontend-supplied payment status
 * - All verification happens server-to-server
 * - Use raw request body for webhook signature verification
 * - Browser redirect is never sufficient evidence of payment
 */

import { dbOne, dbQuery } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import crypto from 'node:crypto';

/** Provider kind identifiers */
export type ProviderKind = 'stripe' | 'chapa' | 'telebirr' | 'cbe_birr' | 'manual' | 'paypal';

/** Provider configuration from database */
export interface ProviderConfig {
  id: string;
  name: string;
  kind: ProviderKind;
  displayName: string;
  apiMode: 'test' | 'live';
  status: 'disabled' | 'enabled' | 'error';
  currencies: string[];
  supportedFeatures: string[];
  minAmountCents?: number;
  maxAmountCents?: number;
}

/** Checkout result from provider */
export interface CheckoutResult {
  ok: boolean;
  checkoutUrl: string;
  provider: string;
}

/** Webhook verification result */
export interface WebhookResult {
  eventType: string;
  payload: any;
  billingAccountId: string;
  amountCents?: number;
  currency?: string;
  providerEventId: string;
  isValid: boolean;
}

/**
 * Provider adapter interface.
 * Each provider implements these methods for the capabilities it supports.
 */
export interface ProviderAdapter {
  kind: ProviderKind;
  name: string;

  testCredentials(creds: Record<string, string>): Promise<string>;
  createCheckoutSession(
    params: {
      amountCents: number;
      currency: string;
      successUrl: string;
      cancelUrl: string;
      metadata?: Record<string, any>;
    },
    creds: Record<string, string>
  ): Promise<CheckoutResult>;
  verifyWebhook(
    rawBody: Buffer,
    signature: string,
    eventId: string
  ): Promise<WebhookResult>;
  retrievePaymentStatus(
    providerRef: string,
    creds: Record<string, string>
  ): Promise<{ status: string; amountCents?: number; currency?: string }>;
  initiateRefund(
    paymentId: string,
    amountCents?: number,
    reason?: string,
    creds?: Record<string, string>
  ): Promise<{ ok: boolean; refundId?: string; status: string }>;
  supportsRecurring(): boolean;
  supportedCurrencies(): string[];
}

/**
 * List configured payment providers for the platform.
 */
export async function listPaymentProviders(): Promise<ProviderConfig[]> {
  const { rows } = await dbQuery(`
    SELECT id, name, kind, display_name, description, api_mode, status,
           currencies, supported_features, min_amount_cents, max_amount_cents
    FROM payment_providers WHERE status = 'enabled'
  `);

  return rows.map((row: any) => ({
    id: row.id,
    name: row.name,
    kind: row.kind as ProviderKind,
    displayName: row.display_name,
    apiMode: row.api_mode as 'test' | 'live',
    status: row.status as 'disabled' | 'enabled' | 'error',
    currencies: row.currencies || [],
    supportedFeatures: row.supported_features || [],
    minAmountCents: row.min_amount_cents,
    maxAmountCents: row.max_amount_cents,
  }));
}

/**
 * Get a specific provider by kind.
 */
export async function getProviderByKind(kind: ProviderKind): Promise<ProviderConfig | null> {
  const { rows } = await dbQuery(`
    SELECT id, name, kind, display_name, description, api_mode, status,
           currencies, supported_features, min_amount_cents, max_amount_cents
    FROM payment_providers WHERE kind = $1 AND status = 'enabled'
    LIMIT 1
  `, [kind]);

  if (rows.length === 0) return null;

  const row = rows[0];
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as ProviderKind,
    displayName: row.display_name,
    apiMode: row.api_mode as 'test' | 'live',
    status: row.status as 'disabled' | 'enabled' | 'error',
    currencies: row.currencies || [],
    supportedFeatures: row.supported_features || [],
    minAmountCents: row.min_amount_cents,
    maxAmountCents: row.max_amount_cents,
  };
}

/**
 * Check if a provider kind supports recurring subscriptions.
 * Used to branch workflow: providers without recurring support
 * use manual renewal workflow.
 */
export function supportsRecurring(kind: ProviderKind): boolean {
  return kind === 'stripe' || kind === 'chapa';
}

/**
 * Get supported currencies for a provider kind.
 */
export function supportedCurrencies(kind: ProviderKind): string[] {
  switch (kind) {
    case 'stripe':
      return ['usd', 'eur', 'jpy', 'gbp', 'chf', 'cad', 'aud'];
    case 'chapa':
      return ['usd', 'etb', 'eur'];
    case 'telebirr':
      return ['etb', 'usd'];
    case 'cbe_birr':
      return ['etb', 'usd'];
    case 'manual':
      return ['usd', 'etb', 'eur'];
    default:
      return ['usd'];
  }
}

/**
 * Test provider credentials.
 * Verifies that the API keys are valid and the provider is reachable.
 */
export async function testProviderCredentials(
  kind: ProviderKind,
  creds: Record<string, string>
): Promise<string> {
  switch (kind) {
    case 'stripe': {
      const key = creds['secret_key'];
      if (!key) throw ApiError.badRequest('Missing Stripe secret_key');

      try {
        const response = await fetch('https://api.stripe.com/v1/balance', {
          headers: { authorization: `Bearer ${key}` },
        });
        if (!response.ok) {
          const errText = await response.text();
          throw ApiError.upstream(`Stripe error: ${errText}`);
        }
        return 'Stripe credentials verified.';
      } catch (err: any) {
        throw ApiError.upstream(`Stripe test failed: ${err.message}`);
      }
    }

    case 'chapa': {
      const key = creds['access_key'];
      if (!key) throw ApiError.badRequest('Missing Chapa access_key');

      try {
        const response = await fetch('https://api.chapa.co/v1/token', {
          method: 'POST',
          headers: { authorization: `Bearer ${key}` },
        });
        if (!response.ok) {
          const errText = await response.text();
          throw ApiError.upstream(`Chapa error: ${errText}`);
        }
        return 'Chapa credentials verified.';
      } catch (err: any) {
        throw ApiError.upstream(`Chapa test failed: ${err.message}`);
      }
    }

    case 'telebirr': {
      const key = creds['access_token'];
      if (!key) throw ApiError.badRequest('Missing Telebirr access_token');

      try {
        const response = await fetch('https://api.telebirr.com/v1/health', {
          headers: { authorization: `Bearer ${key}` },
        });
        if (!response.ok) {
          const errText = await response.text();
          throw ApiError.upstream(`Telebirr error: ${errText}`);
        }
        return 'Telebirr credentials verified.';
      } catch (err: any) {
        throw ApiError.upstream(`Telebirr test failed: ${err.message}`);
      }
    }

    case 'cbe_birr': {
      const key = creds['access_token'];
      if (!key) throw ApiError.badRequest('Missing CBE Birr access_token');

      try {
        const response = await fetch('https://api.cbe-birr.com/v1/health', {
          headers: { authorization: `Bearer ${key}` },
        });
        if (!response.ok) {
          const errText = await response.text();
          throw ApiError.upstream(`CBE Birr error: ${errText}`);
        }
        return 'CBE Birr credentials verified.';
      } catch (err: any) {
        throw ApiError.upstream(`CBE Birr test failed: ${err.message}`);
      }
    }

    case 'manual':
      return 'Manual payment provider configured. Awaiting administrator approval.';

    default:
      throw ApiError.badRequest(`Unsupported provider: ${kind}`);
  }
}

/**
 * Create a checkout session with the specified provider.
 * Routes to the appropriate provider implementation based on kind.
 */
export async function createCheckoutSessionWithProvider(
  kind: ProviderKind,
  params: {
    amountCents: number;
    currency: string;
    successUrl: string;
    cancelUrl: string;
    metadata?: Record<string, any>;
  },
  creds: Record<string, string>
): Promise<CheckoutResult> {
  switch (kind) {
    case 'stripe': {
      // Stripe Checkout Session
      const stripeKey = creds['secret_key'];
      if (!stripeKey) throw ApiError.badRequest('Missing Stripe secret_key');

      try {
        const response = await fetch('https://api.stripe.com/v1/checkout/sessions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Authorization': `Bearer ${stripeKey}`,
          },
          body: new URLSearchParams({
            'line_items[0][price_data][currency]': params.currency,
            'line_items[0][price_data][unit_amount]': params.amountCents.toString(),
            'line_items[0][price_data][product_data][name]': params.metadata?.planName || 'Payment',
            'line_items[0][quantity]': '1',
            'mode': params.metadata?.recurring === 'true' ? 'subscription' : 'payment',
            'success_url': params.successUrl,
            'cancel_url': params.cancelUrl,
            'metadata[planId]': params.metadata?.planId || '',
            'metadata[billingAccountId]': params.metadata?.billingAccountId || '',
          }),
        });

        const data: any = await response.json();
        if (!response.ok) {
          throw ApiError.upstream(`Stripe error: ${data.error?.message || 'Unknown error'}`);
        }

        return { ok: true, checkoutUrl: data.url || '', provider: 'stripe' };
      } catch (err: any) {
        throw ApiError.upstream(`Stripe checkout failed: ${err.message}`);
      }
    }

    case 'chapa': {
      const accessKey = creds['access_key'];
      if (!accessKey) throw ApiError.badRequest('Missing Chapa access_key');

      try {
        const response = await fetch('https://api.chapa.co/v1/transaction/initialize', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${accessKey}`,
          },
          body: JSON.stringify({
            amount: params.amountCents / 100,
            currency: params.currency,
            email: params.metadata?.customerEmail,
            first_name: params.metadata?.customerName,
            description: `Payment for ${params.metadata?.planName || 'Plan'}`,
            callback_url: params.successUrl,
            return_url: params.cancelUrl,
            metadata: {
              planId: params.metadata?.planId,
              billingAccountId: params.metadata?.billingAccountId,
              ...(params.metadata || {}),
            },
          }),
        });

        const data: any = await response.json();
        if (!data.status || data.status !== 'success') {
          throw ApiError.upstream(`Chapa error: ${data.message || 'Unknown error'}`);
        }

        return { ok: true, checkoutUrl: data.data?.checkout_url || '', provider: 'chapa' };
      } catch (err: any) {
        throw ApiError.upstream(`Chapa checkout failed: ${err.message}`);
      }
    }

    case 'telebirr': {
      const accessToken = creds['access_token'];
      if (!accessToken) throw ApiError.badRequest('Missing Telebirr access_token');

      try {
        const response = await fetch('https://api.telebirr.com/v1/payment/initialize', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            amount: params.amountCents / 100,
            currency: params.currency,
            purpose: params.metadata?.planName || 'AI Agent Subscription',
            reference: `nexus_${params.metadata?.billingAccountId || 'temp'}_${Date.now()}`,
            callback_url: params.successUrl,
            metadata: {
              planId: params.metadata?.planId,
              billingAccountId: params.metadata?.billingAccountId,
              ...(params.metadata || {}),
            },
          }),
        });

        const data: any = await response.json();
        if (!data.success) {
          throw ApiError.upstream(`Telebirr error: ${data.message || 'Unknown error'}`);
        }

        return { ok: true, checkoutUrl: data.qr_code || data.payment_url || '', provider: 'telebirr' };
      } catch (err: any) {
        throw ApiError.upstream(`Telebirr checkout failed: ${err.message}`);
      }
    }

    case 'cbe_birr': {
      const accessToken = creds['access_token'];
      if (!accessToken) throw ApiError.badRequest('Missing CBE Birr access_token');

      try {
        const response = await fetch('https://api.cbe-birr.com/v1/payment/initialize', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            amount: params.amountCents / 100,
            currency: params.currency,
            purpose: params.metadata?.planName || 'AI Agent Subscription',
            reference: `nexus_${params.metadata?.billingAccountId || 'temp'}_${Date.now()}`,
            callback_url: params.successUrl,
            metadata: {
              planId: params.metadata?.planId,
              billingAccountId: params.metadata?.billingAccountId,
              ...(params.metadata || {}),
            },
          }),
        });

        const data: any = await response.json();
        if (!data.success) {
          throw ApiError.upstream(`CBE Birr error: ${data.message || 'Unknown error'}`);
        }

        return { ok: true, checkoutUrl: data.payment_url || data.qr_code || '', provider: 'cbe_birr' };
      } catch (err: any) {
        throw ApiError.upstream(`CBE Birr checkout failed: ${err.message}`);
      }
    }

    case 'manual': {
      // Manual bank transfer - no checkout URL
      throw new ApiError(
        402,
        'Manual payment selected. Please submit payment reference for administrator approval.',
        'manual_payment_required'
      );
    }

    default:
      throw ApiError.badRequest(`Unsupported payment provider: ${kind}`);
  }
}

/**
 * Verify webhook signature for a provider.
 * Each provider has its own signature verification method.
 * Returns true if the signature is valid.
 */
export function verifyWebhookSignature(
  kind: ProviderKind,
  rawBody: Buffer,
  signature: string,
  webhookSecret: string
): boolean {
  switch (kind) {
    case 'stripe': {
      // Stripe webhook verification: HMAC-SHA256 of raw body with webhook secret
      // Stripe signature format: t=timestamp,v1=signature
      // The v1 signature is the HMAC-SHA256 hex digest
      const parts = signature.split(',').reduce((acc: string[], part: string) => {
        const [key, value] = part.split('=');
        if (key === 'v1') acc.push(value);
        return acc;
      }, []);
      if (parts.length !== 1) return false;
      const signatureHash = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
      return crypto.timingSafeEqual(Buffer.from(parts[0]), Buffer.from(signatureHash));
    }

    case 'chapa': {
      // Chapa webhook verification: HMAC-SHA256 of raw body with webhook secret
      // Chapa sends the signature in the webhook headers/X-Signature
      const signatureHash = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
      return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(signatureHash));
    }

    case 'telebirr': {
      // Telebirr webhook verification: HMAC-SHA256 of raw body with access token
      const signatureHash = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
      return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(signatureHash));
    }

    case 'cbe_birr': {
      // CBE Birr webhook verification: HMAC-SHA256 of raw body with access token
      const signatureHash = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
      return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(signatureHash));
    }

    default:
      return false;
  }
}

/**
 * Parse a webhook event from a provider into our internal format.
 */
export function parseWebhookEvent(
  kind: ProviderKind,
  rawBody: Buffer,
  signature: string,
  webhookSecret: string
): WebhookResult | null {
  if (!verifyWebhookSignature(kind, rawBody, signature, webhookSecret)) {
    return null;
  }

  try {
    const body = JSON.parse(rawBody.toString('utf8'));

    const eventTypeMap: Record<string, string> = {
      stripe: {
        'payment_intent.succeeded': 'payment_succeeded',
        'payment_intent.payment_failed': 'payment_failed',
        'charge.refunded': 'payment_refunded',
        'invoice.payment_succeeded': 'invoice_paid',
        'customer.subscription.created': 'subscription_created',
        'customer.subscription.updated': 'subscription_updated',
        'customer.subscription.deleted': 'subscription_cancelled',
      }[(body as any).type as string] || body.type,

      chapa: {
        'charge.completed': 'payment_succeeded',
        'charge.failed': 'payment_failed',
        'charge.refunded': 'payment_refunded',
      }[(body as any).event_type as string] || body.event_type,

      telebirr: {
        'payment.success': 'payment_succeeded',
        'payment.failed': 'payment_failed',
        'payment.refunded': 'payment_refunded',
      }[(body as any).event_type as string] || body.event_type,

      cbe_birr: {
        'payment.success': 'payment_succeeded',
        'payment.failed': 'payment_failed',
        'payment.refunded': 'payment_refunded',
      }[(body as any).event_type as string] || body.event_type,
    };

    const eventType = eventTypeMap[kind] || 'unknown';

    // Extract fields from the webhook body
    let billingAccountId = body.metadata?.billingAccountId || '';
    let amountCents: number | undefined;
    let currency: string | undefined;
    let providerEventId = body.id || body.reference || body.trx_id || '';

    if (body.amount) {
      amountCents = Math.round(body.amount * 100);
    } else if (body.amount_total) {
      amountCents = body.amount_total;
    }

    if (body.currency) {
      currency = body.currency;
    }

    return {
      eventType,
      payload: body,
      billingAccountId,
      amountCents,
      currency,
      providerEventId,
      isValid: true,
    };
  } catch (err: any) {
    console.error(`Webhook parse error for ${kind}: ${err.message}`);
    return null;
  }
}

/**
 * Retrieve payment status from provider.
 */
export async function retrievePaymentStatus(
  kind: ProviderKind,
  providerRef: string,
  creds: Record<string, string>
): Promise<{ status: string; amountCents?: number; currency?: string }> {
  switch (kind) {
    case 'stripe': {
      const key = creds['secret_key'];
      if (!key) return { status: 'unknown' };

      try {
        const response = await fetch(`https://api.stripe.com/v1/payment_intents/${providerRef}`, {
          headers: { authorization: `Bearer ${key}` },
        });
        const data: any = await response.json();
        return {
          status: data.status || 'unknown',
          amountCents: data.amount,
          currency: data.currency,
        };
      } catch {
        return { status: 'error' };
      }
    }

    case 'chapa': {
      const key = creds['access_key'];
      if (!key) return { status: 'unknown' };

      try {
        const response = await fetch(`https://api.chapa.co/v1/transaction/verify?reference=${providerRef}`, {
          headers: { authorization: `Bearer ${key}` },
        });
        const data: any = await response.json();
        if (data.status === 'success' && data.data) {
          return {
            status: data.data.status || 'succeeded',
            amountCents: Math.round(data.data.amount * 100),
            currency: data.data.currency,
          };
        }
        return { status: data.data?.status || 'failed' };
      } catch {
        return { status: 'error' };
      }
    }

    case 'telebirr':
    case 'cbe_birr': {
      const key = creds['access_token'];
      if (!key) return { status: 'unknown' };

      try {
        const response = await fetch(`https://api.${kind.replace('_', '-')}.com/v1/payment/status?reference=${providerRef}`, {
          headers: { authorization: `Bearer ${key}` },
        });
        const data: any = await response.json();
        if (data.success && data.data) {
          return {
            status: data.data.status || 'pending',
            amountCents: Math.round(data.data.amount * 100),
            currency: data.data.currency,
          };
        }
        return { status: data.data?.status || 'failed' };
      } catch {
        return { status: 'error' };
      }
    }

    default:
      return { status: 'unknown' };
  }
}

/**
 * Initiate a refund through the provider.
 * Not all providers support refunds natively.
 */
export async function initiateRefund(
  kind: ProviderKind,
  paymentId: string,
  amountCents?: number,
  reason?: string,
  creds: Record<string, string> = {}
): Promise<{ ok: boolean; refundId?: string; status: string }> {
  switch (kind) {
    case 'stripe': {
      const key = creds['secret_key'];
      if (!key) return { ok: false, status: 'error' };

      try {
        const params: any = {};
        if (amountCents) params.amount = amountCents;
        if (reason) params.reason = reason;

        const response = await fetch(`https://api.stripe.com/v1/refunds`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Authorization': `Bearer ${key}`,
          },
          body: new URLSearchParams({
            'payment_intent': paymentId,
            ...(amountCents ? { 'amount': amountCents.toString() } : {}),
            ...(reason ? { 'reason': reason } : {}),
          }),
        });

        const data: any = await response.json();
        if (!response.ok) {
          return { ok: false, status: 'failed', refundId: undefined };
        }

        return { ok: true, refundId: data.id, status: data.status || 'succeeded' };
      } catch {
        return { ok: false, status: 'error' };
      }
    }

    case 'chapa':
    case 'telebirr':
    case 'cbe_birr': {
      // Ethiopian providers typically require manual approval for refunds
      return {
        ok: false,
        status: 'manual_approval_required',
        refundId: undefined,
      };
    }

    default:
      return { ok: false, status: 'unsupported' };
  }
}