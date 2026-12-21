import { createHmac, timingSafeEqual } from 'node:crypto';
import { dbQuery } from '../db/index.js';
import { decryptSecret, encryptSecret } from './crypto.js';
import { logger } from './logger.js';

/**
 * Platform-level Composio configuration, stored encrypted in Postgres so the
 * Platform Owner can manage it from System Settings → Integrations →
 * Composio. A server environment variable (COMPOSIO_API_KEY /
 * COMPOSIO_BASE_URL / COMPOSIO_WEBHOOK_SECRET) still works as a fallback for
 * deployments that prefer env-only configuration; the database value wins
 * when set. Customer connected-account references stay in
 * integration_credentials; this row only ever holds the platform project's
 * own credentials.
 */

export interface ComposioPlatformSettings {
  apiKey: string | null;
  baseUrl: string;
  webhookSecret: string | null;
  webhookSubscriptionId: string | null;
  /** Public URL Composio delivers webhooks to, once a subscription exists. */
  webhookPublicUrl: string | null;
  /** Where webhooks were last pointed (last configured URL). */
  configuredWebhookUrl: string | null;
  lastVerifiedAt: string | null;
  lastVerificationError: string | null;
  lastVerificationStatus: string | null;
  source: 'database' | 'environment' | 'none';
  updatedAt: string | null;
}

const DEFAULT_BASE_URL = 'https://backend.composio.dev/api/v3.1';

let cached: { at: number; settings: ComposioPlatformSettings } | null = null;
const CACHE_TTL_MS = 15_000;

let cacheStale = true;

function envSettings(): ComposioPlatformSettings {
  const apiKey = (process.env.COMPOSIO_API_KEY ?? '').trim() || null;
  return {
    apiKey,
    baseUrl: (process.env.COMPOSIO_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, ''),
    webhookSecret: (process.env.COMPOSIO_WEBHOOK_SECRET ?? '').trim() || null,
    webhookSubscriptionId: null,
    webhookPublicUrl: null,
    configuredWebhookUrl: null,
    lastVerifiedAt: null,
    lastVerificationError: null,
    lastVerificationStatus: null,
    source: apiKey ? 'environment' : 'none',
    updatedAt: null,
  };
}

/** Synchronous access for request handlers that cannot await a DB read.
 *  Returns the last DB-backed snapshot when one exists (even past TTL), so
 *  a key saved from the owner console keeps working; falls back to the
 *  environment only when no DB settings have been loaded yet. */
export function currentComposioSettings(): ComposioPlatformSettings {
  if (cached) return cached.settings;
  return envSettings();
}

export async function getComposioSettings(force = false): Promise<ComposioPlatformSettings> {
  if (!force && cached && !cacheStale && Date.now() - cached.at < CACHE_TTL_MS) return cached.settings;
  let settings = envSettings();
  try {
    const { rows } = await dbQuery<any>('SELECT * FROM platform_composio_settings WHERE id = true');
    const row = rows[0];
    if (row) {
      const dbApiKey = row.api_key_enc ? safeDecrypt(row.api_key_enc) : null;
      const dbSecret = row.webhook_secret_enc ? safeDecrypt(row.webhook_secret_enc) : null;
      settings = {
        apiKey: dbApiKey ?? settings.apiKey,
        baseUrl: row.base_url ? String(row.base_url).replace(/\/+$/, '') : settings.baseUrl,
        webhookSecret: dbSecret ?? settings.webhookSecret,
        webhookSubscriptionId: row.webhook_subscription_id ?? null,
        webhookPublicUrl: row.webhook_public_url ?? null,
        configuredWebhookUrl: row.webhook_url ?? null,
        lastVerifiedAt: row.last_verified_at ? new Date(row.last_verified_at).toISOString() : null,
        lastVerificationError: row.last_verification_error ?? null,
        lastVerificationStatus: row.last_verification_status ?? null,
        source: dbApiKey ? 'database' : settings.apiKey ? 'environment' : 'none',
        updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      };
    }
  } catch (error) {
    logger.warn('composio settings read fell back to environment', { error: (error as Error).message });
  }
  cached = { at: Date.now(), settings };
  cacheStale = false;
  return settings;
}

function safeDecrypt(payload: string): string | null {
  try {
    const value = decryptSecret(payload);
    return value && value.trim() ? value : null;
  } catch {
    return null;
  }
}

export function invalidateComposioSettingsCache(): void {
  cacheStale = true;
}

export interface SaveComposioSettingsInput {
  apiKey?: string | null;
  baseUrl?: string | null;
  webhookSecret?: string | null;
  webhookSubscriptionId?: string | null;
  webhookUrl?: string | null;
  webhookPublicUrl?: string | null;
  clearApiKey?: boolean;
  clearWebhookSecret?: boolean;
}

export async function saveComposioSettings(input: SaveComposioSettingsInput, updatedBy: string | null): Promise<ComposioPlatformSettings> {
  const current = await getComposioSettings(true);
  const apiKeyEnc = input.clearApiKey
    ? null
    : input.apiKey !== undefined
      ? input.apiKey && input.apiKey.trim()
        ? encryptSecret(input.apiKey.trim())
        : current.apiKey && current.source === 'database'
          ? encryptSecret(current.apiKey)
          : null
      : current.apiKey && current.source === 'database'
        ? encryptSecret(current.apiKey)
        : null;
  const webhookSecretEnc = input.clearWebhookSecret
    ? null
    : input.webhookSecret !== undefined
      ? input.webhookSecret && input.webhookSecret.trim()
        ? encryptSecret(input.webhookSecret.trim())
        : current.webhookSecret && current.source === 'database'
          ? encryptSecret(current.webhookSecret)
          : null
      : current.webhookSecret && current.source === 'database'
        ? encryptSecret(current.webhookSecret)
        : null;
  await dbQuery(
    `INSERT INTO platform_composio_settings
       (id, api_key_enc, base_url, webhook_subscription_id, webhook_url, webhook_public_url,
        webhook_secret_enc, updated_by, updated_at)
     VALUES (true, $1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (id) DO UPDATE SET
       api_key_enc = EXCLUDED.api_key_enc,
       base_url = EXCLUDED.base_url,
       webhook_subscription_id = EXCLUDED.webhook_subscription_id,
       webhook_url = EXCLUDED.webhook_url,
       webhook_public_url = EXCLUDED.webhook_public_url,
       webhook_secret_enc = EXCLUDED.webhook_secret_enc,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()`,
    [
      apiKeyEnc,
      (input.baseUrl ?? current.baseUrl).replace(/\/+$/, ''),
      input.webhookSubscriptionId ?? current.webhookSubscriptionId,
      input.webhookUrl ?? current.configuredWebhookUrl,
      input.webhookPublicUrl ?? current.webhookPublicUrl,
      webhookSecretEnc,
      updatedBy,
    ],
  );
  invalidateComposioSettingsCache();
  return getComposioSettings(true);
}

export async function recordComposioVerification(status: string, error: string | null): Promise<void> {
  try {
    await dbQuery(
      `UPDATE platform_composio_settings
       SET last_verified_at = now(), last_verification_status = $2, last_verification_error = $3
       WHERE id = true`,
      [status, error ? error.slice(0, 500) : null],
    );
    invalidateComposioSettingsCache();
  } catch (error) {
    logger.warn('failed to record composio verification', { error: (error as Error).message });
  }
}

/**
 * Verifies a Composio webhook delivery. Composio signs every request with
 * HMAC-SHA256 over `{webhook-id}.{webhook-timestamp}.{rawBody}`, sent in the
 * `webhook-signature` header as `v1,<base64>`. Also enforces a 10-minute
 * replay window on the timestamp.
 */
export function verifyComposioWebhookSignature(input: {
  secret: string | null;
  webhookId: string | undefined;
  webhookTimestamp: string | undefined;
  webhookSignature: string | undefined;
  rawBody: Buffer | undefined;
}): { ok: boolean; reason: string } {
  if (!input.secret) return { ok: false, reason: 'no webhook secret is configured' };
  if (!input.webhookId || !input.webhookTimestamp || !input.webhookSignature) {
    return { ok: false, reason: 'missing webhook headers' };
  }
  if (!input.rawBody) return { ok: false, reason: 'missing raw body' };
  const ts = Number(input.webhookTimestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 600) {
    return { ok: false, reason: 'webhook timestamp outside the allowed window' };
  }
  const signed = Buffer.concat([
    Buffer.from(`${input.webhookId}.${input.webhookTimestamp}.`),
    input.rawBody,
  ]);
  const expected = createHmac('sha256', input.secret).update(signed).digest('base64');
  const provided = input.webhookSignature.startsWith('v1,') ? input.webhookSignature.slice(3) : input.webhookSignature;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'signature mismatch' };
  return { ok: true, reason: '' };
}
