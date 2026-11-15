import { dbOne } from '../../db/index.js';
import { decryptSecret } from '../../lib/crypto.js';
import { ApiError } from '../../lib/errors.js';
import { AnthropicAdapter } from './anthropic.js';
import { GeminiAdapter } from './gemini.js';
import { OpenAiCompatibleAdapter } from './openai.js';
import { defaultBaseUrl, type AiAdapter, type ProviderConfig } from './types.js';

export * from './types.js';

export interface ProviderRow {
  id: string;
  org_id: string | null;
  name: string;
  kind: ProviderConfig['kind'];
  base_url: string | null;
  api_key_enc: string | null;
  extra_headers: Record<string, string> | null;
  timeout_ms: number;
  is_system: boolean;
  is_enabled: boolean;
  capabilities: string[];
}

export function configFromRow(row: ProviderRow): ProviderConfig {
  const baseUrl = (row.base_url ?? defaultBaseUrl(row.kind) ?? '').trim();
  if (!baseUrl) throw ApiError.badRequest(`Provider ${row.name} has no base URL configured`);
  let apiKey = '';
  if (row.api_key_enc) {
    try {
      apiKey = decryptSecret(row.api_key_enc);
    } catch {
      throw ApiError.badRequest(`Stored credentials for ${row.name} could not be decrypted`);
    }
  }
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    baseUrl,
    apiKey,
    extraHeaders: row.extra_headers ?? {},
    timeoutMs: row.timeout_ms ?? 60000,
    isSystem: row.is_system,
    orgId: row.org_id,
  };
}

export function createAdapter(config: ProviderConfig): AiAdapter {
  switch (config.kind) {
    case 'anthropic':
      return new AnthropicAdapter(config);
    case 'gemini':
      return new GeminiAdapter(config);
    case 'openai':
    case 'openai_compatible':
    case 'ollama':
      return new OpenAiCompatibleAdapter(config);
    default:
      throw ApiError.badRequest(`Unsupported provider type: ${config.kind}`);
  }
}

export async function loadProviderRow(providerId: string): Promise<ProviderRow> {
  const row = await dbOne<ProviderRow>(
    `SELECT id, org_id, name, kind, base_url, api_key_enc, extra_headers, timeout_ms, is_system, is_enabled, capabilities
     FROM ai_providers WHERE id = $1`,
    [providerId],
  );
  if (!row) throw ApiError.badRequest('AI provider not found');
  if (!row.is_enabled) throw ApiError.badRequest(`AI provider ${row.name} is disabled`);
  return row;
}
