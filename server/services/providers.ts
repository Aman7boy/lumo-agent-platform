import { dbOne, withTenant, withPlatform, type Q } from '../db/index.js';
import { encryptSecret, maskSecret } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';
import { assertSafeUrl } from '../lib/ssrf.js';
import { recordAudit } from '../lib/audit.js';
import { createAdapter, configFromRow, type ProviderRow } from './ai/index.js';

export interface ProviderInput {
  name: string;
  kind: 'openai' | 'openai_compatible' | 'anthropic' | 'gemini' | 'ollama';
  baseUrl?: string | null;
  apiKey?: string | null;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
  capabilities?: string[];
  models?: { modelId: string; displayName?: string; contextWindow?: number }[];
}

const KINDS = ['openai', 'openai_compatible', 'anthropic', 'gemini', 'ollama'] as const;

export async function listProviders(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT p.id, p.name, p.kind, p.base_url, p.api_key_hint, p.extra_headers, p.timeout_ms,
              p.capabilities, p.is_enabled, p.is_system, p.last_test_status, p.last_test_error, p.last_tested_at,
              p.created_at,
              (SELECT COUNT(*)::int FROM ai_models m WHERE m.provider_id = p.id) AS model_count,
              (SELECT COUNT(*)::int FROM agents a WHERE a.ai_provider_id = p.id AND a.deleted_at IS NULL) AS agent_count
       FROM ai_providers p
       WHERE (p.org_id = $1 OR p.org_id IS NULL)
       ORDER BY p.is_system DESC, p.created_at ASC`,
      [orgId],
    );
    return rows;
  });
}

export async function listProviderModels(orgId: string, providerId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT id, model_id, display_name, context_window, capabilities, source, is_default
       FROM ai_models WHERE provider_id = $1 ORDER BY display_name ASC`,
      [providerId],
    );
    return rows;
  });
}

async function upsertModels(q: Q, orgId: string | null, providerId: string, models: ProviderInput['models'], source: 'manual' | 'discovered') {
  if (!models?.length) return;
  for (const model of models) {
    if (!model.modelId?.trim()) continue;
    await q.query(
      `INSERT INTO ai_models (org_id, provider_id, model_id, display_name, context_window, source)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (provider_id, model_id) DO UPDATE
         SET display_name = EXCLUDED.display_name, context_window = COALESCE(EXCLUDED.context_window, ai_models.context_window),
             source = EXCLUDED.source`,
      [
        orgId,
        providerId,
        model.modelId.trim(),
        model.displayName?.trim() || model.modelId.trim(),
        model.contextWindow ?? null,
        source,
      ],
    );
  }
}

export async function createProvider(
  scope: { orgId: string | null; userId: string; isSystem?: boolean },
  input: ProviderInput,
) {
  if (!input.name?.trim()) throw ApiError.badRequest('Provider name is required');
  if (!KINDS.includes(input.kind)) throw ApiError.badRequest('Unsupported provider type');
  const baseUrl = input.baseUrl?.trim() || null;
  if (input.kind === 'openai_compatible' && !baseUrl) {
    throw ApiError.badRequest('A base URL is required for OpenAI-compatible providers');
  }
  if (baseUrl) {
    try {
      await assertSafeUrl(baseUrl);
    } catch (error) {
      throw ApiError.badRequest(`Base URL rejected: ${(error as Error).message}`);
    }
  }
  const run = async (q: Q) => {
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO ai_providers (org_id, name, kind, base_url, api_key_enc, api_key_hint, extra_headers,
                                 timeout_ms, capabilities, is_system, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [
        scope.isSystem ? null : scope.orgId,
        input.name.trim(),
        input.kind,
        baseUrl,
        input.apiKey ? encryptSecret(input.apiKey) : null,
        input.apiKey ? maskSecret(input.apiKey) : null,
        JSON.stringify(input.extraHeaders ?? {}),
        input.timeoutMs ?? 60000,
        input.capabilities ?? ['chat'],
        Boolean(scope.isSystem),
        scope.userId,
      ],
    );
    const providerId = rows[0]!.id;
    await upsertModels(q, scope.isSystem ? null : scope.orgId, providerId, input.models, 'manual');
    await recordAudit(q, {
      orgId: scope.orgId,
      actorUserId: scope.userId,
      action: 'ai_provider.created',
      resourceType: 'ai_provider',
      resourceId: providerId,
      metadata: { name: input.name, kind: input.kind },
    });
    return { id: providerId };
  };
  return scope.isSystem ? withPlatform(run) : withTenant({ orgId: scope.orgId!, userId: scope.userId }, run);
}

export async function updateProvider(
  scope: { orgId: string | null; userId: string; isSystem?: boolean },
  providerId: string,
  input: Partial<ProviderInput> & { isEnabled?: boolean },
) {
  const run = async (q: Q) => {
    const existing = await q.query<ProviderRow>(
      `SELECT id, org_id, name, kind, base_url, api_key_enc, extra_headers, timeout_ms, is_system, is_enabled, capabilities
       FROM ai_providers WHERE id = $1`,
      [providerId],
    );
    const provider = existing.rows[0];
    if (!provider) throw ApiError.notFound('Provider not found');
    if (!scope.isSystem && provider.is_system) throw ApiError.forbidden('Platform providers are read-only');

    let apiKeyEnc = provider.api_key_enc;
    let hint: string | null = null;
    if (input.apiKey === '') {
      apiKeyEnc = null;
    } else if (input.apiKey) {
      apiKeyEnc = encryptSecret(input.apiKey);
      hint = maskSecret(input.apiKey);
    }
    if (input.baseUrl !== undefined && input.baseUrl) {
      await assertSafeUrl(input.baseUrl);
    }

    await q.query(
      `UPDATE ai_providers SET
         name = COALESCE($2, name),
         base_url = COALESCE($3, base_url),
         api_key_enc = $4,
         api_key_hint = COALESCE($5, api_key_hint),
         extra_headers = COALESCE($6, extra_headers),
         timeout_ms = COALESCE($7, timeout_ms),
         capabilities = COALESCE($8, capabilities),
         is_enabled = COALESCE($9, is_enabled),
         updated_at = now()
       WHERE id = $1`,
      [
        providerId,
        input.name?.trim() || null,
        input.baseUrl?.trim() || null,
        apiKeyEnc,
        hint,
        input.extraHeaders ? JSON.stringify(input.extraHeaders) : null,
        input.timeoutMs ?? null,
        input.capabilities ?? null,
        input.isEnabled ?? null,
      ],
    );
    if (input.models) {
      await upsertModels(q, provider.org_id, providerId, input.models, 'manual');
    }
    await recordAudit(q, {
      orgId: scope.orgId,
      actorUserId: scope.userId,
      action: 'ai_provider.updated',
      resourceType: 'ai_provider',
      resourceId: providerId,
    });
    return { ok: true };
  };
  return scope.isSystem ? withPlatform(run) : withTenant({ orgId: scope.orgId!, userId: scope.userId }, run);
}

export async function deleteProvider(
  scope: { orgId: string | null; userId: string; isSystem?: boolean },
  providerId: string,
) {
  const run = async (q: Q) => {
    const inUse = await q.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM agents WHERE ai_provider_id = $1 AND deleted_at IS NULL',
      [providerId],
    );
    if ((inUse.rows[0]?.count ?? 0) > 0) {
      throw ApiError.conflict('This provider is used by one or more agents. Reassign them first.');
    }
    await q.query('DELETE FROM ai_providers WHERE id = $1', [providerId]);
    await recordAudit(q, {
      orgId: scope.orgId,
      actorUserId: scope.userId,
      action: 'ai_provider.deleted',
      resourceType: 'ai_provider',
      resourceId: providerId,
    });
  };
  return scope.isSystem ? withPlatform(run) : withTenant({ orgId: scope.orgId!, userId: scope.userId }, run);
}

async function loadProviderForTest(scope: { orgId: string | null; isSystem?: boolean }, providerId: string) {
  const row = scope.isSystem
    ? await withPlatform(async (q) => {
        const res = await q.query<ProviderRow>(
          `SELECT id, org_id, name, kind, base_url, api_key_enc, extra_headers, timeout_ms, is_system, is_enabled, capabilities
           FROM ai_providers WHERE id = $1`,
          [providerId],
        );
        return res.rows[0] ?? null;
      })
    : await withTenant({ orgId: scope.orgId! }, async (q) => {
        const res = await q.query<ProviderRow>(
          `SELECT id, org_id, name, kind, base_url, api_key_enc, extra_headers, timeout_ms, is_system, is_enabled, capabilities
           FROM ai_providers WHERE id = $1`,
          [providerId],
        );
        return res.rows[0] ?? null;
      });
  if (!row) throw ApiError.notFound('Provider not found');
  if (!scope.isSystem && row.is_system) {
    // Tenants may verify a shared provider with the platform key.
    return row;
  }
  return row;
}

export async function testProvider(scope: { orgId: string | null; userId: string; isSystem?: boolean }, providerId: string) {
  const row = await loadProviderForTest(scope, providerId);
  const update = async (status: 'ok' | 'error', message: string) => {
    const run = async (q: Q) => {
      await q.query('UPDATE ai_providers SET last_test_status = $2, last_test_error = $3, last_tested_at = now() WHERE id = $1', [
        providerId,
        status,
        status === 'error' ? message.slice(0, 500) : null,
      ]);
    };
    if (scope.isSystem) await withPlatform(run);
    else await withTenant({ orgId: scope.orgId! }, run);
  };
  try {
    const adapter = createAdapter(configFromRow(row));
    const message = await adapter.test();
    await update('ok', message);
    return { ok: true, message };
  } catch (error) {
    const message = (error as Error).message;
    await update('error', message);
    return { ok: false, message };
  }
}

export async function discoverModels(
  scope: { orgId: string | null; userId: string; isSystem?: boolean },
  providerId: string,
) {
  const row = await loadProviderForTest(scope, providerId);
  const adapter = createAdapter(configFromRow(row));
  const models = await adapter.listModels();
  if (!models.length) throw ApiError.upstream('The provider returned no models');
  const run = async (q: Q) => {
    await upsertModels(
      q,
      row.org_id,
      providerId,
      models.map((model) => ({ modelId: model.id, displayName: model.name, contextWindow: model.contextWindow })),
      'discovered',
    );
    await q.query('UPDATE ai_providers SET last_test_status = $2, last_tested_at = now(), last_test_error = NULL WHERE id = $1', [
      providerId,
      'ok',
    ]);
  };
  if (scope.isSystem) await withPlatform(run);
  else await withTenant({ orgId: scope.orgId! }, run);
  return { models };
}

export async function deleteModel(orgId: string, providerId: string, modelId: string) {
  return withTenant({ orgId }, async (q) => {
    await q.query('DELETE FROM ai_models WHERE id = $1 AND provider_id = $2', [modelId, providerId]);
  });
}

export async function addModel(
  orgId: string,
  providerId: string,
  input: { modelId: string; displayName?: string; contextWindow?: number; isEmbedding?: boolean },
) {
  return withTenant({ orgId }, async (q) => {
    await upsertModels(q, orgId, providerId, [input], 'manual');
    if (input.isEmbedding) {
      await q.query(
        `UPDATE ai_models SET capabilities = ARRAY['embeddings'] WHERE provider_id = $1 AND model_id = $2`,
        [providerId, input.modelId],
      );
    }
  });
}

/** Resolves the embedding configuration the org has chosen. */
export async function resolveEmbeddingModel(orgId: string): Promise<{ provider: ProviderRow; model: string } | null> {
  const org = await dbOne<{ settings: Record<string, any> }>('SELECT settings FROM organizations WHERE id = $1', [orgId]);
  const config = org?.settings?.embedding;
  if (!config?.providerId) return null;
  const row = await dbOne<ProviderRow>(
    `SELECT id, org_id, name, kind, base_url, api_key_enc, extra_headers, timeout_ms, is_system, is_enabled, capabilities
     FROM ai_providers WHERE id = $1`,
    [config.providerId],
  );
  if (!row) return null;
  return { provider: row, model: config.model ?? 'text-embedding-3-small' };
}
