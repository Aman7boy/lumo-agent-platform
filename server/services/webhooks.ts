import crypto from 'node:crypto';
import { dbOne, dbQuery, withTenant } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { decryptSecret, encryptSecret, randomToken } from '../lib/crypto.js';
import { assertSafeUrl, safeFetch } from '../lib/ssrf.js';
import { enqueue, registerHandler } from './jobs.js';
import { BRAND } from '../../shared/brand.js';

/**
 * Event catalogue. Every event is emitted by the platform itself after the
 * underlying operation actually happened — never optimistically.
 */
export const WEBHOOK_EVENTS = [
  'agent.execution.started',
  'agent.execution.completed',
  'agent.execution.failed',
  'conversation.created',
  'approval.requested',
  'approval.completed',
  'integration.disconnected',
] as const;

export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number];

const MAX_ATTEMPTS = 5;
const REQUEST_TIMEOUT_MS = 10_000;

export interface EndpointInput {
  name: string;
  url: string;
  description?: string | null;
  events?: string[];
  isEnabled?: boolean;
}

interface EndpointRow {
  id: string;
  org_id: string;
  name: string;
  url: string;
  description: string | null;
  secret_hint: string;
  secret_encrypted: string;
  events: string[];
  is_enabled: boolean;
  last_delivery_at: string | null;
  last_status: string | null;
  last_error: string | null;
  created_at: string;
}

function publicEndpoint(row: EndpointRow) {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    description: row.description,
    secretHint: row.secret_hint,
    events: row.events ?? [],
    isEnabled: row.is_enabled,
    lastDeliveryAt: row.last_delivery_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

function newSecret(): string {
  return `whsec_${randomToken(24).replace(/[-_]/g, '')}`;
}

export function signPayload(secret: string, timestamp: number, body: string): string {
  const digest = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${digest}`;
}

export async function listEndpoints(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<EndpointRow>(
      `SELECT * FROM webhook_endpoints WHERE org_id = $1 ORDER BY created_at DESC`,
      [orgId],
    );
    return rows.map(publicEndpoint);
  });
}

export async function createEndpoint(orgId: string, userId: string, input: EndpointInput) {
  const url = await assertSafeUrl(input.url);
  const events = (input.events ?? []).filter((event) => (WEBHOOK_EVENTS as readonly string[]).includes(event));
  const secret = newSecret();
  const row = await withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<EndpointRow>(
      `INSERT INTO webhook_endpoints (org_id, name, url, description, secret_encrypted, secret_hint, events, is_enabled, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [
        orgId,
        input.name.trim(),
        url.toString(),
        input.description?.trim() || null,
        encryptSecret(secret),
        `whsec_…${secret.slice(-4)}`,
        events,
        input.isEnabled ?? true,
        userId,
      ],
    );
    return rows[0]!;
  });
  return { endpoint: publicEndpoint(row), secret };
}

export async function updateEndpoint(orgId: string, endpointId: string, input: Partial<EndpointInput>) {
  const url = input.url ? (await assertSafeUrl(input.url)).toString() : undefined;
  const events = input.events
    ? input.events.filter((event) => (WEBHOOK_EVENTS as readonly string[]).includes(event))
    : undefined;
  await withTenant({ orgId }, async (q) => {
    const { rowCount } = await q.query(
      `UPDATE webhook_endpoints SET
         name = COALESCE($3, name),
         url = COALESCE($4, url),
         description = COALESCE($5, description),
         events = COALESCE($6, events),
         is_enabled = COALESCE($7, is_enabled),
         updated_at = now()
       WHERE id = $1 AND org_id = $2`,
      [
        endpointId,
        orgId,
        input.name?.trim() ?? null,
        url ?? null,
        input.description === undefined ? null : input.description,
        events ?? null,
        input.isEnabled ?? null,
      ],
    );
    if (!rowCount) throw ApiError.notFound('Webhook endpoint not found');
  });
}

export async function deleteEndpoint(orgId: string, endpointId: string) {
  await withTenant({ orgId }, async (q) => {
    const { rowCount } = await q.query('DELETE FROM webhook_endpoints WHERE id = $1 AND org_id = $2', [endpointId, orgId]);
    if (!rowCount) throw ApiError.notFound('Webhook endpoint not found');
  });
}

export async function rotateSecret(orgId: string, endpointId: string) {
  const secret = newSecret();
  await withTenant({ orgId }, async (q) => {
    const { rowCount } = await q.query(
      `UPDATE webhook_endpoints SET secret_encrypted = $3, secret_hint = $4, updated_at = now()
       WHERE id = $1 AND org_id = $2`,
      [endpointId, orgId, encryptSecret(secret), `whsec_…${secret.slice(-4)}`],
    );
    if (!rowCount) throw ApiError.notFound('Webhook endpoint not found');
  });
  return { secret };
}

/**
 * Emits an event to every enabled endpoint in the workspace subscribed to it
 * (an endpoint with no explicit subscriptions receives everything). Delivery is
 * queued so a slow or failing receiver can never block the request that
 * triggered the event.
 */
export async function emitEvent(
  orgId: string,
  type: WebhookEventType,
  data: Record<string, unknown>,
): Promise<void> {
  try {
    const targets = await withTenant({ orgId }, async (q) => {
      const { rows } = await q.query<{ id: string }>(
        `SELECT id FROM webhook_endpoints
         WHERE org_id = $1 AND is_enabled AND (cardinality(events) = 0 OR $2 = ANY(events))`,
        [orgId, type],
      );
      return rows;
    });
    if (!targets.length) return;

    const eventId = crypto.randomUUID();
    const envelope = {
      id: eventId,
      type,
      apiVersion: '2026-11-21',
      createdAt: new Date().toISOString(),
      data,
    };

    for (const endpoint of targets) {
      const delivery = await withTenant({ orgId }, async (q) => {
        const { rows } = await q.query<{ id: string }>(
          `INSERT INTO webhook_deliveries (org_id, endpoint_id, event_id, event_type, payload, max_attempts)
           VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [orgId, endpoint.id, eventId, type, JSON.stringify(envelope), MAX_ATTEMPTS],
        );
        return rows[0]!.id;
      });
      await enqueue('webhook.deliver', { deliveryId: delivery }, { orgId, maxAttempts: 1 });
    }
  } catch (error) {
    // A webhook failure must never break the user-facing operation.
    logger.warn('webhook emit failed', { orgId, type, error: (error as Error).message });
  }
}

export interface DeliveryOutcome {
  ok: boolean;
  status: number | null;
  attempts: number;
  error: string | null;
  responseBody: string | null;
  retrying: boolean;
}

/**
 * Performs one delivery attempt, records it, and schedules a retry with
 * exponential backoff while attempts remain.
 */
export async function deliverDelivery(deliveryId: string): Promise<DeliveryOutcome> {
  const delivery = await dbOne<any>(
    `SELECT d.*, e.url, e.secret_encrypted, e.is_enabled AS endpoint_enabled
     FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
     WHERE d.id = $1`,
    [deliveryId],
  );
  if (!delivery) {
    return { ok: false, status: null, attempts: 0, error: 'Delivery no longer exists', responseBody: null, retrying: false };
  }
  if (delivery.status === 'success') {
    return {
      ok: true,
      status: delivery.response_status,
      attempts: delivery.attempts,
      error: null,
      responseBody: null,
      retrying: false,
    };
  }

  const attempts = Number(delivery.attempts) + 1;
  if (!delivery.endpoint_enabled) {
    await dbQuery(
      `UPDATE webhook_deliveries SET status = 'failed', attempts = $2, error = 'Endpoint is disabled', next_attempt_at = NULL WHERE id = $1`,
      [deliveryId, attempts],
    );
    return { ok: false, status: null, attempts, error: 'Endpoint is disabled', responseBody: null, retrying: false };
  }

  const body = JSON.stringify(delivery.payload);
  const timestamp = Math.floor(Date.now() / 1000);
  let status: number | null = null;
  let responseBody: string | null = null;
  let error: string | null = null;
  const started = Date.now();

  try {
    const secret = decryptSecret(delivery.secret_encrypted);
    const response = await safeFetch(delivery.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': `${BRAND.name}-Webhooks/1.0`,
        'x-lumo-event': String(delivery.event_type),
        'x-lumo-delivery': String(delivery.id),
        'x-lumo-attempt': String(attempts),
        'x-lumo-signature': signPayload(secret, timestamp, body),
      },
      body,
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    status = response.status;
    responseBody = response.body.slice(0, 2000);
    if (!response.ok) error = `Endpoint returned HTTP ${response.status}`;
  } catch (thrown) {
    error = (thrown as Error).message;
  }

  const durationMs = Date.now() - started;
  const ok = !error && status !== null && status >= 200 && status < 300;
  const exhausted = !ok && attempts >= Number(delivery.max_attempts);
  const delaySeconds = Math.min(30 * 2 ** (attempts - 1), 3600);
  const retryAt = !ok && !exhausted ? new Date(Date.now() + delaySeconds * 1000) : null;

  await dbQuery(
    `UPDATE webhook_deliveries SET
       status = $2, attempts = $3, response_status = $4, response_body = $5, error = $6,
       duration_ms = $7, next_attempt_at = $8, delivered_at = $9
     WHERE id = $1`,
    [
      deliveryId,
      ok ? 'success' : exhausted ? 'failed' : 'retrying',
      attempts,
      status,
      responseBody,
      error ? error.slice(0, 1000) : null,
      durationMs,
      retryAt ? retryAt.toISOString() : null,
      ok ? new Date().toISOString() : null,
    ],
  );
  await dbQuery(
    `UPDATE webhook_endpoints SET last_delivery_at = now(), last_status = $2, last_error = $3, updated_at = now()
     WHERE id = $1`,
    [delivery.endpoint_id, ok ? 'success' : exhausted ? 'failed' : 'retrying', error?.slice(0, 500) ?? null],
  );

  if (retryAt) {
    await enqueue(
      'webhook.deliver',
      { deliveryId },
      { orgId: delivery.org_id, runAt: retryAt, maxAttempts: 1 },
    );
  }

  return { ok, status, attempts, error, responseBody, retrying: Boolean(retryAt) };
}

/** Sends a synthetic event immediately so the UI can prove a real connection. */
export async function testEndpoint(orgId: string, endpointId: string) {
  const endpoint = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<EndpointRow>('SELECT * FROM webhook_endpoints WHERE id = $1 AND org_id = $2', [
      endpointId,
      orgId,
    ]);
    return rows[0] ?? null;
  });
  if (!endpoint) throw ApiError.notFound('Webhook endpoint not found');
  if (!endpoint.is_enabled) throw ApiError.badRequest('Enable this endpoint before testing it');

  const delivery = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO webhook_deliveries (org_id, endpoint_id, event_id, event_type, payload, max_attempts)
       VALUES ($1,$2,$3,'webhook.test',$4,1) RETURNING id`,
      [
        orgId,
        endpointId,
        crypto.randomUUID(),
        JSON.stringify({
          id: crypto.randomUUID(),
          type: 'webhook.test',
          apiVersion: '2026-11-21',
          createdAt: new Date().toISOString(),
          data: { message: `This is a test delivery from ${BRAND.name}.`, endpoint: endpoint.name },
        }),
      ],
    );
    return rows[0]!.id;
  });

  return deliverDelivery(delivery);
}

export async function listDeliveries(
  orgId: string,
  options: { endpointId?: string | null; status?: string | null; limit?: number } = {},
) {
  return withTenant({ orgId }, async (q) => {
    const params: unknown[] = [orgId];
    let where = 'd.org_id = $1';
    if (options.endpointId) {
      params.push(options.endpointId);
      where += ` AND d.endpoint_id = $${params.length}`;
    }
    if (options.status && options.status !== 'all') {
      params.push(options.status);
      where += ` AND d.status = $${params.length}`;
    }
    params.push(Math.min(Math.max(options.limit ?? 100, 1), 200));
    const { rows } = await q.query(
      `SELECT d.id, d.endpoint_id, d.event_id, d.event_type, d.status, d.attempts, d.max_attempts,
              d.response_status, d.response_body, d.error, d.duration_ms, d.next_attempt_at, d.delivered_at,
              d.created_at, d.payload, e.name AS endpoint_name, e.url AS endpoint_url
       FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
       WHERE ${where}
       ORDER BY d.created_at DESC LIMIT $${params.length}`,
      params,
    );
    return rows.map((row: any) => ({
      id: row.id,
      endpointId: row.endpoint_id,
      endpointName: row.endpoint_name,
      endpointUrl: row.endpoint_url,
      eventId: row.event_id,
      eventType: row.event_type,
      status: row.status,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      responseStatus: row.response_status,
      responseBody: row.response_body,
      error: row.error,
      durationMs: row.duration_ms,
      nextAttemptAt: row.next_attempt_at,
      deliveredAt: row.delivered_at,
      createdAt: row.created_at,
      payload: row.payload,
    }));
  });
}

/** Re-queues a failed or exhausted delivery immediately. */
export async function retryDelivery(orgId: string, deliveryId: string) {
  const delivery = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<{ id: string; status: string; attempts: number; max_attempts: number }>(
      'SELECT id, status, attempts, max_attempts FROM webhook_deliveries WHERE id = $1 AND org_id = $2',
      [deliveryId, orgId],
    );
    return rows[0] ?? null;
  });
  if (!delivery) throw ApiError.notFound('Delivery not found');
  if (delivery.status === 'success') throw ApiError.conflict('This delivery already succeeded');

  await withTenant({ orgId }, async (q) => {
    await q.query(
      `UPDATE webhook_deliveries SET status = 'pending', max_attempts = GREATEST(max_attempts, attempts + 3),
         next_attempt_at = NULL, error = NULL WHERE id = $1 AND org_id = $2`,
      [deliveryId, orgId],
    );
  });
  await enqueue('webhook.deliver', { deliveryId }, { orgId, maxAttempts: 1 });
  return { ok: true, queued: true };
}

/** Delivery stats for the workspace UI. */
export async function deliveryStats(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT
         (SELECT COUNT(*)::int FROM webhook_deliveries WHERE org_id = $1) AS total,
         (SELECT COUNT(*)::int FROM webhook_deliveries WHERE org_id = $1 AND status = 'success') AS success,
         (SELECT COUNT(*)::int FROM webhook_deliveries WHERE org_id = $1 AND status IN ('failed','retrying')) AS failing,
         (SELECT COUNT(*)::int FROM webhook_endpoints WHERE org_id = $1 AND is_enabled) AS endpoints`,
      [orgId],
    );
    return rows[0]!;
  });
}

registerHandler('webhook.deliver', async (payload) => {
  const deliveryId = String(payload.deliveryId ?? '');
  if (!deliveryId) return;
  const outcome = await deliverDelivery(deliveryId);
  if (!outcome.ok && !outcome.retrying) {
    logger.warn('webhook delivery failed permanently', { deliveryId, status: outcome.status, error: outcome.error });
  }
});
