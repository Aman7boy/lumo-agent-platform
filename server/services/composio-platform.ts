import { dbQuery, withTenant, withPlatform } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { maskSecret } from '../lib/crypto.js';
import { logger } from '../lib/logger.js';
import {
  getComposioSettings,
  recordComposioVerification,
  saveComposioSettings,
  verifyComposioWebhookSignature,
  invalidateComposioSettingsCache,
} from '../lib/composio-settings-store.js';
import {
  COMPOSIO_WEBHOOK_EVENTS,
  createWebhookSubscription,
  getWebhookSubscription,
  listWebhookSubscriptions,
  probeComposioAccess,
  updateWebhookSubscription,
} from '../lib/composio.js';

/**
 * Platform Owner → System Settings → Integrations → Composio.
 *
 * Holds only the platform project's own credentials. Status is honest:
 * "Connected" / "Operational" appear only after a real Composio API request
 * succeeds. The raw key and webhook secret are never returned; only masked
 * hints leave the server.
 */

export type ComposioPlatformStatus =
  | 'not_configured'
  | 'configuration_required'
  | 'connected'
  | 'authentication_failed'
  | 'service_unavailable'
  | 'operational';

function webhookPublicUrl(settings: { webhookPublicUrl: string | null; configuredWebhookUrl: string | null }): string | null {
  return settings.webhookPublicUrl ?? settings.configuredWebhookUrl;
}

export async function getComposioPlatformStatus() {
  const settings = await getComposioSettings();
  if (!settings.apiKey) {
    return {
      status: 'not_configured' as ComposioPlatformStatus,
      configured: false,
      source: settings.source,
      apiKeyHint: null,
      baseUrl: settings.baseUrl,
      webhook: { secretConfigured: Boolean(settings.webhookSecret), subscriptionId: settings.webhookSubscriptionId, url: webhookPublicUrl(settings) },
      lastVerifiedAt: settings.lastVerifiedAt,
      lastVerificationError: settings.lastVerificationError,
      lastVerificationStatus: settings.lastVerificationStatus,
      message: 'No Composio API key is set. Add one here, or set COMPOSIO_API_KEY on the server.',
    };
  }
  const probe = await probeComposioAccess();
  if (probe.ok) {
    await recordComposioVerification('operational', null);
    return {
      status: (settings.webhookSubscriptionId ? 'operational' : 'connected') as ComposioPlatformStatus,
      configured: true,
      source: settings.source,
      apiKeyHint: maskSecret(settings.apiKey),
      baseUrl: settings.baseUrl,
      webhook: { secretConfigured: Boolean(settings.webhookSecret), subscriptionId: settings.webhookSubscriptionId, url: webhookPublicUrl(settings) },
      lastVerifiedAt: new Date().toISOString(),
      lastVerificationError: null,
      lastVerificationStatus: 'operational',
      message: probe.message,
    };
  }
  const status: ComposioPlatformStatus =
    probe.status === 401 || probe.status === 403 ? 'authentication_failed' : probe.status === 0 ? 'not_configured' : 'service_unavailable';
  await recordComposioVerification(status, probe.message);
  return {
    status,
    configured: true,
    source: settings.source,
    apiKeyHint: maskSecret(settings.apiKey),
    baseUrl: settings.baseUrl,
    webhook: { secretConfigured: Boolean(settings.webhookSecret), subscriptionId: settings.webhookSubscriptionId, url: webhookPublicUrl(settings) },
    lastVerifiedAt: new Date().toISOString(),
    lastVerificationError: probe.message,
    lastVerificationStatus: status,
    message: probe.message,
  };
}

export interface SaveComposioPlatformInput {
  apiKey?: string | null;
  baseUrl?: string | null;
  clearApiKey?: boolean;
  webhookUrl?: string | null;
  webhookSecret?: string | null;
  clearWebhookSecret?: boolean;
  enableWebhooks?: boolean;
}

export async function saveComposioPlatformSettings(actorUserId: string, ip: string | null, input: SaveComposioPlatformInput) {
  const before = await getComposioSettings(true);
  if (input.clearApiKey) {
    await saveComposioSettings({ clearApiKey: true, webhookSubscriptionId: null, webhookPublicUrl: null, webhookUrl: null }, actorUserId);
  } else if (input.apiKey !== undefined && input.apiKey !== null && input.apiKey.trim()) {
    await saveComposioSettings({ apiKey: input.apiKey.trim(), baseUrl: input.baseUrl ?? undefined }, actorUserId);
  } else if (input.baseUrl && input.baseUrl.trim()) {
    await saveComposioSettings({ baseUrl: input.baseUrl.trim() }, actorUserId);
  }
  if (input.webhookSecret !== undefined && input.webhookSecret !== null && input.webhookSecret.trim()) {
    await saveComposioSettings({ webhookSecret: input.webhookSecret.trim() }, actorUserId);
  } else if (input.clearWebhookSecret) {
    await saveComposioSettings({ clearWebhookSecret: true }, actorUserId);
  }
  if (input.webhookUrl !== undefined && input.webhookUrl !== null) {
    await saveComposioSettings({ webhookUrl: input.webhookUrl.trim() || null }, actorUserId);
  }

  const after = await getComposioSettings(true);
  let probe = { ok: false, message: 'No Composio API key is configured.', status: 0 };
  if (after.apiKey) {
    probe = await probeComposioAccess();
    await recordComposioVerification(
      probe.ok ? 'operational' : probe.status === 401 || probe.status === 403 ? 'authentication_failed' : 'service_unavailable',
      probe.ok ? null : probe.message,
    );
  }

  let webhookError: string | null = null;
  if (input.enableWebhooks && after.apiKey) {
    try {
      const desiredUrl = (input.webhookUrl ?? '').trim() || after.configuredWebhookUrl || null;
      if (!desiredUrl) {
        webhookError = 'Enter the public webhook URL before enabling webhooks.';
      } else {
        const subscription = await syncWebhookSubscription(desiredUrl, actorUserId, ip);
        webhookError = subscription ? null : 'Composio did not return a webhook subscription.';
      }
    } catch (error) {
      webhookError = (error as Error).message;
      logger.warn('composio webhook subscription sync failed', { error: webhookError });
    }
  }

  await withPlatform(async (q) => {
    await recordAudit(q, {
      orgId: null,
      actorUserId,
      action: input.clearApiKey ? 'platform.composio_credentials_cleared' : 'platform.composio_settings_saved',
      resourceType: 'platform_composio_settings',
      resourceId: 'platform',
      metadata: {
        baseUrl: after.baseUrl,
        hasApiKey: Boolean(after.apiKey),
        hasWebhookSecret: Boolean(after.webhookSecret),
        webhookEnabled: Boolean(input.enableWebhooks),
        verification: probe.ok ? 'ok' : probe.message,
      },
      ip,
    });
  });

  const fresh = await getComposioSettings(true);
  const status: ComposioPlatformStatus = !fresh.apiKey
    ? 'not_configured'
    : probe.ok
      ? fresh.webhookSubscriptionId
        ? 'operational'
        : 'connected'
      : probe.status === 401 || probe.status === 403
        ? 'authentication_failed'
        : 'service_unavailable';
  return {
    status,
    configured: Boolean(fresh.apiKey),
    source: fresh.source,
    apiKeyHint: fresh.apiKey ? maskSecret(fresh.apiKey) : null,
    baseUrl: fresh.baseUrl,
    webhook: {
      secretConfigured: Boolean(fresh.webhookSecret),
      subscriptionId: fresh.webhookSubscriptionId,
      url: webhookPublicUrl(fresh),
    },
    webhookError,
    verified: probe.ok,
    message: probe.ok ? probe.message : probe.message,
    lastVerifiedAt: fresh.lastVerifiedAt,
    lastVerificationError: fresh.lastVerificationError,
  };
}

/**
 * Creates or updates the single Composio webhook subscription for this
 * project and stores its signing secret encrypted. Returns the stored
 * subscription id, or null when Composio did not confirm one.
 */
export async function syncWebhookSubscription(desiredUrl: string, actorUserId: string | null, ip: string | null) {
  invalidateComposioSettingsCache();
  const existingList = await listWebhookSubscriptions().catch(() => []);
  const existing = existingList[0] ?? null;
  let subscription;
  if (existing) {
    subscription = await updateWebhookSubscription(existing.id, {
      webhookUrl: desiredUrl,
      enabledEvents: [...COMPOSIO_WEBHOOK_EVENTS],
      version: 'V3',
    }).catch(async () => getWebhookSubscription(existing.id));
  } else {
    subscription = await createWebhookSubscription({ webhookUrl: desiredUrl, enabledEvents: [...COMPOSIO_WEBHOOK_EVENTS], version: 'V3' });
  }
  await saveComposioSettings(
    {
      webhookSubscriptionId: subscription.id,
      webhookUrl: desiredUrl,
      webhookPublicUrl: subscription.webhookUrl || desiredUrl,
      webhookSecret: subscription.secret ?? undefined,
    },
    actorUserId,
  );
  await withPlatform(async (q) => {
    await recordAudit(q, {
      orgId: null,
      actorUserId,
      action: 'platform.composio_webhook_subscription_synced',
      resourceType: 'platform_composio_settings',
      resourceId: 'platform',
      metadata: { subscriptionId: subscription.id, events: [...COMPOSIO_WEBHOOK_EVENTS] },
      ip,
    });
  });
  return subscription.id;
}

/* ------------------------------- webhook receiver ------------------------------- */

export interface ComposioWebhookResult {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Handles a verified Composio webhook delivery. Only lifecycle events are
 * acted on: expiry marks the customer connection so agents stop using it,
 * activation re-verifies it. Trigger events are acknowledged and logged;
 * agent triggers are not part of this delivery (no fake handling).
 */
export async function handleComposioWebhook(input: {
  webhookId: string | undefined;
  webhookTimestamp: string | undefined;
  webhookSignature: string | undefined;
  rawBody: Buffer | undefined;
}): Promise<ComposioWebhookResult> {
  const settings = await getComposioSettings(true);
  const verified = verifyComposioWebhookSignature({
    secret: settings.webhookSecret,
    webhookId: input.webhookId,
    webhookTimestamp: input.webhookTimestamp,
    webhookSignature: input.webhookSignature,
    rawBody: input.rawBody,
  });
  if (!verified.ok) {
    logger.warn('composio webhook signature rejected', { reason: verified.reason });
    return { status: 401, body: { error: 'Invalid webhook signature' } };
  }
  let payload: any = {};
  try {
    payload = JSON.parse(input.rawBody!.toString('utf8'));
  } catch {
    return { status: 400, body: { error: 'Invalid JSON body' } };
  }
  const type = String(payload?.type ?? '');
  const data = payload?.data ?? {};
  const connectedAccountId = String(data?.id ?? '');
  logger.info('composio webhook received', { type, connectedAccountId: connectedAccountId || null });

  if (type === 'composio.connected_account.expired' && connectedAccountId) {
    const row = (
      await dbQuery<any>(
        'SELECT id, org_id, status FROM integration_credentials WHERE external_account_id = $1 AND revoked_at IS NULL LIMIT 1',
        [connectedAccountId],
      )
    ).rows[0];
    if (row) {
      await withTenant({ orgId: row.org_id }, async (q) => {
        const reason = typeof data?.status_reason === 'string' && data.status_reason ? data.status_reason : 'Composio reports this connection expired. Reconnect it in the Integration Center.';
        await q.query(
          `UPDATE integration_credentials
           SET status = 'expired', status_reason = $2, last_error = $2, updated_at = now()
           WHERE id = $1 AND org_id = $3`,
          [row.id, reason.slice(0, 500), row.org_id],
        );
        await recordAudit(q, {
          orgId: row.org_id,
          actorUserId: null,
          action: 'integration.composio_expired',
          resourceType: 'integration_credential',
          resourceId: row.id,
          metadata: { connectedAccountId, toolkit: data?.toolkit?.slug ?? null, reason: data?.status_reason ?? null },
        });
      });
    }
    return { status: 200, body: { ok: true, handled: 'expired', matched: Boolean(row) } };
  }

  if (type === 'composio.connected_account.activated' && connectedAccountId) {
    const row = (
      await dbQuery<any>(
        'SELECT id, org_id, status FROM integration_credentials WHERE external_account_id = $1 AND revoked_at IS NULL LIMIT 1',
        [connectedAccountId],
      )
    ).rows[0];
    if (row && row.status !== 'connected') {
      await withTenant({ orgId: row.org_id }, async (q) => {
        await q.query(
          `UPDATE integration_credentials SET status = 'connected', status_reason = NULL, last_verified_at = now(), last_error = NULL, updated_at = now()
           WHERE id = $1 AND org_id = $2`,
          [row.id, row.org_id],
        );
        await recordAudit(q, {
          orgId: row.org_id,
          actorUserId: null,
          action: 'integration.composio_activated',
          resourceType: 'integration_credential',
          resourceId: row.id,
          metadata: { connectedAccountId, toolkit: data?.toolkit?.slug ?? null },
        });
      });
    }
    return { status: 200, body: { ok: true, handled: 'activated', matched: Boolean(row) } };
  }

  // Trigger messages and anything else: acknowledge so Composio does not
  // retry forever, but do not invent agent behaviour that does not exist.
  return { status: 200, body: { ok: true, handled: 'acknowledged', type } };
}
