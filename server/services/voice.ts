import { withTenant, type Q } from '../db/index.js';
import { decryptSecret, encryptSecret, maskSecret } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';
import { requestBinary, requestJson } from '../lib/http.js';
import { assertSafeUrl } from '../lib/ssrf.js';
import { recordAudit } from '../lib/audit.js';
import { recordUsage } from './usage.js';
import { tryResolveRuntimeProvider } from './configuration.js';
import { synthesizeWithProvider } from './configuration-adapters.js';
import { resolveVoiceProcessingLimits } from './stt.js';

export type VoiceKind = 'elevenlabs' | 'openai' | 'google' | 'deepgram' | 'cartesia' | 'custom';

const DEFAULT_BASE: Record<VoiceKind, string> = {
  elevenlabs: 'https://api.elevenlabs.io/v1',
  openai: 'https://api.openai.com/v1',
  google: 'https://texttospeech.googleapis.com/v1',
  deepgram: 'https://api.deepgram.com/v1',
  cartesia: 'https://api.cartesia.ai',
  custom: '',
};

export interface VoiceProviderInput {
  name: string;
  kind: VoiceKind;
  baseUrl?: string | null;
  apiKey?: string | null;
  extraHeaders?: Record<string, string>;
  capabilities?: string[];
  isEnabled?: boolean;
}

export async function listVoiceProviders(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT vp.id, vp.name, vp.kind, vp.base_url, vp.api_key_hint, vp.capabilities, vp.is_enabled, vp.is_system,
              vp.last_test_status, vp.last_test_error, vp.last_tested_at, vp.created_at,
              (SELECT COUNT(*)::int FROM voice_models vm WHERE vm.provider_id = vp.id) AS voice_count,
              (SELECT COUNT(*)::int FROM agents a WHERE a.voice_provider_id = vp.id AND a.deleted_at IS NULL) AS agent_count
       FROM voice_providers vp WHERE (vp.org_id = $1 OR vp.org_id IS NULL)
       ORDER BY vp.is_system DESC, vp.created_at`,
      [orgId],
    );
    return rows;
  });
}

export async function createVoiceProvider(orgId: string, userId: string, input: VoiceProviderInput) {
  if (!input.name?.trim()) throw ApiError.badRequest('Provider name is required');
  const baseUrl = input.baseUrl?.trim() || DEFAULT_BASE[input.kind] || null;
  if (input.kind === 'custom' && !baseUrl) throw ApiError.badRequest('A base URL is required for custom voice providers');
  if (baseUrl) await assertSafeUrl(baseUrl);
  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO voice_providers (org_id, name, kind, base_url, api_key_enc, api_key_hint, extra_headers, capabilities, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [
        orgId,
        input.name.trim(),
        input.kind,
        baseUrl,
        input.apiKey ? encryptSecret(input.apiKey) : null,
        input.apiKey ? maskSecret(input.apiKey) : null,
        JSON.stringify(input.extraHeaders ?? {}),
        input.capabilities ?? ['tts'],
        userId,
      ],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'voice_provider.created',
      resourceType: 'voice_provider',
      resourceId: rows[0]!.id,
    });
    return { id: rows[0]!.id };
  });
}

export async function updateVoiceProvider(orgId: string, userId: string, providerId: string, input: Partial<VoiceProviderInput>) {
  return withTenant({ orgId, userId }, async (q) => {
    const existing = await q.query<any>('SELECT * FROM voice_providers WHERE id = $1 AND org_id = $2', [providerId, orgId]);
    if (!existing.rows.length) throw ApiError.notFound('Voice provider not found');
    if (input.kind !== undefined && !(input.kind in DEFAULT_BASE)) throw ApiError.badRequest('Unsupported voice provider type');
    const current = existing.rows[0];
    let nextBaseUrl: string | null = input.baseUrl?.trim() || current.base_url || null;
    if (input.kind && input.kind !== current.kind && !input.baseUrl?.trim()) {
      nextBaseUrl = DEFAULT_BASE[input.kind as VoiceKind] || current.base_url || null;
    }
    if ((input.kind ?? current.kind) === 'custom' && !nextBaseUrl) {
      throw ApiError.badRequest('A base URL is required for custom voice providers');
    }
    if (nextBaseUrl) await assertSafeUrl(nextBaseUrl);
    const apiKeyEnc = input.apiKey === '' ? null : input.apiKey ? encryptSecret(input.apiKey) : current.api_key_enc;
    await q.query(
      `UPDATE voice_providers SET name = COALESCE($2, name), kind = COALESCE($9, kind), base_url = COALESCE($3, base_url), api_key_enc = $4,
              api_key_hint = COALESCE($5, api_key_hint), extra_headers = COALESCE($6, extra_headers),
              capabilities = COALESCE($7, capabilities), is_enabled = COALESCE($8, is_enabled), updated_at = now()
       WHERE id = $1`,
      [
        providerId,
        input.name?.trim() || null,
        nextBaseUrl,
        apiKeyEnc,
        input.apiKey ? maskSecret(input.apiKey) : null,
        input.extraHeaders ? JSON.stringify(input.extraHeaders) : null,
        input.capabilities ?? null,
        input.isEnabled ?? null,
        input.kind ?? null,
      ],
    );
    await recordAudit(q, { orgId, actorUserId: userId, action: 'voice_provider.updated', resourceType: 'voice_provider', resourceId: providerId });
  });
}

export async function deleteVoiceProvider(orgId: string, userId: string, providerId: string) {
  return withTenant({ orgId, userId }, async (q) => {
    const inUse = await q.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM agents WHERE voice_provider_id = $1 AND deleted_at IS NULL',
      [providerId],
    );
    if ((inUse.rows[0]?.count ?? 0) > 0) throw ApiError.conflict('This voice provider is used by an agent');
    await q.query('DELETE FROM voice_providers WHERE id = $1 AND org_id = $2', [providerId, orgId]);
    await recordAudit(q, { orgId, actorUserId: userId, action: 'voice_provider.deleted', resourceType: 'voice_provider', resourceId: providerId });
  });
}

export async function listVoiceModels(orgId: string, providerId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT id, voice_id, display_name, language, gender, settings, is_default FROM voice_models
       WHERE provider_id = $1 ORDER BY display_name`,
      [providerId],
    );
    return rows;
  });
}

export async function addVoiceModel(
  orgId: string,
  providerId: string,
  input: { voiceId: string; displayName?: string; language?: string; gender?: string },
) {
  if (!input.voiceId?.trim()) throw ApiError.badRequest('Voice ID is required');
  return withTenant({ orgId }, async (q) => {
    const provider = await q.query('SELECT 1 FROM voice_providers WHERE id = $1 AND (org_id = $2 OR org_id IS NULL)', [
      providerId,
      orgId,
    ]);
    if (!provider.rows.length) throw ApiError.notFound('Voice provider not found');
    await q.query(
      `INSERT INTO voice_models (org_id, provider_id, voice_id, display_name, language, gender)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (provider_id, voice_id) DO UPDATE SET display_name = EXCLUDED.display_name`,
      [orgId, providerId, input.voiceId.trim(), input.displayName?.trim() || input.voiceId.trim(), input.language ?? 'en', input.gender ?? null],
    );
  });
}

export async function deleteVoiceModel(orgId: string, providerId: string, modelId: string) {
  return withTenant({ orgId }, async (q) => {
    await q.query('DELETE FROM voice_models WHERE id = $1 AND provider_id = $2', [modelId, providerId]);
  });
}

interface VoiceRuntime {
  kind: VoiceKind;
  baseUrl: string;
  apiKey: string;
  extraHeaders: Record<string, string>;
  voiceId: string;
  language: string;
  speed: number;
  model?: string;
}

async function loadVoiceRuntime(orgId: string, providerId: string, voiceId: string, settings: Record<string, any>): Promise<VoiceRuntime> {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM voice_providers WHERE id = $1 AND (org_id = $2 OR org_id IS NULL)', [
      providerId,
      orgId,
    ]);
    const provider = rows[0];
    if (!provider) throw ApiError.notFound('Voice provider not found');
    if (!provider.is_enabled) throw ApiError.badRequest('Voice provider is disabled');
    return {
      kind: provider.kind,
      baseUrl: provider.base_url || DEFAULT_BASE[provider.kind as VoiceKind],
      apiKey: provider.api_key_enc ? decryptSecret(provider.api_key_enc) : '',
      extraHeaders: provider.extra_headers ?? {},
      voiceId,
      language: String(settings.language ?? 'en'),
      speed: Number(settings.speed ?? 1),
      model: settings.model,
    };
  });
}

async function synthesise(runtime: VoiceRuntime, text: string): Promise<{ buffer: Buffer; contentType: string }> {
  const base = runtime.baseUrl.replace(/\/+$/, '');
  switch (runtime.kind) {
    case 'elevenlabs': {
      const response = await requestBinary(`${base}/text-to-speech/${encodeURIComponent(runtime.voiceId)}`, {
        method: 'POST',
        headers: { 'xi-api-key': runtime.apiKey, accept: 'audio/mpeg', ...runtime.extraHeaders },
        body: { text, model_id: runtime.model ?? 'eleven_multilingual_v2', voice_settings: { stability: 0.5, similarity_boost: 0.75 } },
      });
      if (!response.ok) throw ApiError.upstream(`ElevenLabs returned ${response.status}: ${response.buffer.toString('utf8').slice(0, 200)}`);
      return { buffer: response.buffer, contentType: response.contentType };
    }
    case 'openai': {
      const response = await requestBinary(`${base}/audio/speech`, {
        method: 'POST',
        headers: { authorization: `Bearer ${runtime.apiKey}`, ...runtime.extraHeaders },
        body: { model: runtime.model ?? 'gpt-4o-mini-tts', voice: runtime.voiceId, input: text, response_format: 'mp3', speed: runtime.speed },
      });
      if (!response.ok) throw ApiError.upstream(`OpenAI audio returned ${response.status}: ${response.buffer.toString('utf8').slice(0, 200)}`);
      return { buffer: response.buffer, contentType: response.contentType };
    }
    case 'deepgram': {
      const response = await requestBinary(`${base}/speak?model=${encodeURIComponent(runtime.voiceId)}`, {
        method: 'POST',
        headers: { authorization: `Token ${runtime.apiKey}`, 'content-type': 'application/json', ...runtime.extraHeaders },
        body: { text },
      });
      if (!response.ok) throw ApiError.upstream(`Deepgram returned ${response.status}`);
      return { buffer: response.buffer, contentType: response.contentType };
    }
    case 'cartesia': {
      const response = await requestBinary(`${base}/tts/bytes`, {
        method: 'POST',
        headers: {
          'x-api-key': runtime.apiKey,
          'cartesia-version': '2024-06-10',
          ...runtime.extraHeaders,
        },
        body: {
          model_id: runtime.model ?? 'sonic-2',
          transcript: text,
          voice: { mode: 'id', id: runtime.voiceId },
          language: runtime.language,
          output_format: { container: 'mp3', bit_rate: 128000, sample_rate: 44100 },
        },
      });
      if (!response.ok) throw ApiError.upstream(`Cartesia returned ${response.status}`);
      return { buffer: response.buffer, contentType: response.contentType };
    }
    case 'google': {
      const response = await requestJson(`${base}/text:synthesize?key=${encodeURIComponent(runtime.apiKey)}`, {
        method: 'POST',
        headers: runtime.extraHeaders,
        body: {
          input: { text },
          voice: { languageCode: runtime.language, name: runtime.voiceId },
          audioConfig: { audioEncoding: 'MP3', speakingRate: runtime.speed },
        },
      });
      if (!response.ok) throw ApiError.upstream(`Google TTS returned ${response.status}: ${response.text.slice(0, 200)}`);
      const audio = response.data?.audioContent;
      if (!audio) throw ApiError.upstream('Google TTS returned no audio');
      return { buffer: Buffer.from(audio, 'base64'), contentType: 'audio/mpeg' };
    }
    case 'custom': {
      const response = await requestBinary(base, {
        method: 'POST',
        headers: { ...(runtime.apiKey ? { authorization: `Bearer ${runtime.apiKey}` } : {}), ...runtime.extraHeaders },
        body: { text, voice_id: runtime.voiceId, language: runtime.language, speed: runtime.speed },
      });
      if (!response.ok) throw ApiError.upstream(`Custom voice provider returned ${response.status}`);
      return { buffer: response.buffer, contentType: response.contentType };
    }
    default:
      throw ApiError.badRequest('Unsupported voice provider');
  }
}

export async function testVoiceProvider(orgId: string, userId: string, providerId: string) {
  const provider = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM voice_providers WHERE id = $1 AND (org_id = $2 OR org_id IS NULL)', [
      providerId,
      orgId,
    ]);
    return rows[0] ?? null;
  });
  if (!provider) throw ApiError.notFound('Voice provider not found');
  const model = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT voice_id FROM voice_models WHERE provider_id = $1 ORDER BY is_default DESC LIMIT 1', [
      providerId,
    ]);
    return rows[0]?.voice_id ?? null;
  });
  if (!model) {
    return { ok: false, message: 'Add at least one voice to this provider before testing.' };
  }
  try {
    const runtime = await loadVoiceRuntime(orgId, providerId, model, {});
    const audio = await synthesise(runtime, 'Connection test.');
    if (!audio.buffer.length) throw new Error('Provider returned empty audio');
    await withTenant({ orgId, userId }, async (q) => {
      await q.query(`UPDATE voice_providers SET last_test_status = 'ok', last_test_error = NULL, last_tested_at = now() WHERE id = $1`, [
        providerId,
      ]);
    });
    return { ok: true, message: `Synthesised ${audio.buffer.length} bytes of audio successfully.` };
  } catch (error) {
    const message = (error as Error).message;
    await withTenant({ orgId, userId }, async (q) => {
      await q.query(`UPDATE voice_providers SET last_test_status = 'error', last_test_error = $2, last_tested_at = now() WHERE id = $1`, [
        providerId,
        message.slice(0, 500),
      ]);
    });
    return { ok: false, message };
  }
}

export async function synthesiseForAgent(orgId: string, agentId: string, text: string) {
  const agent = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT a.voice_provider_id, a.voice_model_id, a.voice_settings, vm.voice_id
       FROM agents a LEFT JOIN voice_models vm ON vm.id = a.voice_model_id
       WHERE a.id = $1 AND a.org_id = $2 AND a.deleted_at IS NULL`,
      [agentId, orgId],
    );
    return rows[0] ?? null;
  });
  if (!agent) throw ApiError.notFound('Agent not found');
  let audio: { buffer: Buffer; contentType: string };
  let providerLabel: string;
  if (!agent.voice_provider_id || !agent.voice_id) {
    // Universal configuration fallback: default active, tested TTS provider.
    const configured = await tryResolveRuntimeProvider(orgId, 'tts');
    if (!configured) {
      throw ApiError.badRequest('This agent has no voice configured. Add a voice in the agent builder or configure a TTS provider in Service configuration.');
    }
    audio = await synthesizeWithProvider(configured, text.slice(0, 4000), agent.voice_settings ?? {});
    providerLabel = `configured:${configured.adapter}`;
  } else {
    const runtime = await loadVoiceRuntime(orgId, agent.voice_provider_id, agent.voice_id, agent.voice_settings ?? {});
    audio = await synthesise(runtime, text.slice(0, 4000));
    providerLabel = runtime.kind;
  }
  await withTenant({ orgId }, async (q) => {
    await recordUsage(q, { orgId, agentId, kind: 'voice_chars', quantity: text.length, metadata: { provider: providerLabel } });
  });
  return audio;
}

export async function voiceUsage(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<{ total: string }>(
      `SELECT COALESCE(SUM(quantity), 0) AS total FROM usage_records
       WHERE org_id = $1 AND kind = 'voice_chars' AND created_at >= date_trunc('month', now())`,
      [orgId],
    );
    return Number(rows[0]?.total ?? 0);
  });
}

/** Public voice status. No secret values are returned. */
export async function voiceStatus(orgId: string) {
  const [legacy, stt, tts, processing] = await Promise.all([
    withTenant({ orgId }, async (q) =>
      (await q.query<{ id: string; name: string; kind: string }>(
        `SELECT id, name, kind FROM voice_providers WHERE (org_id = $1 OR org_id IS NULL) AND is_enabled = true ORDER BY is_system DESC, created_at`,
        [orgId],
      )).rows,
    ),
    tryResolveRuntimeProvider(orgId, 'stt'),
    tryResolveRuntimeProvider(orgId, 'tts'),
    tryResolveRuntimeProvider(orgId, 'voice_processing'),
  ]);
  const effectiveLimits = await resolveVoiceProcessingLimits(orgId);
  return {
    legacyVoiceProviders: legacy,
    stt: stt ? { id: stt.id, name: stt.name, adapter: stt.adapter, operational: true } : null,
    tts: tts ? { id: tts.id, name: tts.name, adapter: tts.adapter, operational: true } : null,
    voiceProcessing: processing ? { id: processing.id, name: processing.name, config: processing.config, operational: true } : null,
    effectiveLimits: {
      configured: effectiveLimits.configured,
      providerId: effectiveLimits.providerId,
      providerName: effectiveLimits.providerName,
      maxAudioMb: effectiveLimits.maxAudioMb,
      maxAudioBytes: effectiveLimits.maxAudioBytes,
      maxDurationSeconds: effectiveLimits.maxDurationSeconds,
      retries: effectiveLimits.retries,
      inputFormat: effectiveLimits.inputFormat,
      transcriptionLanguage: effectiveLimits.transcriptionLanguage,
    },
    hardLimits: { maxAudioBytes: 25 * 1024 * 1024, maxDurationSeconds: 300 },
  };
}

export async function voiceProviderOptions(orgId: string) {
  return withTenant({ orgId }, async (q: Q) => {
    const { rows } = await q.query(
      `SELECT vp.id, vp.name, vp.kind,
              COALESCE(json_agg(json_build_object('id', vm.id, 'voiceId', vm.voice_id, 'displayName', vm.display_name, 'language', vm.language))
                       FILTER (WHERE vm.id IS NOT NULL), '[]') AS voices
       FROM voice_providers vp LEFT JOIN voice_models vm ON vm.provider_id = vp.id
       WHERE (vp.org_id = $1 OR vp.org_id IS NULL) AND vp.is_enabled
       GROUP BY vp.id ORDER BY vp.name`,
      [orgId],
    );
    return rows;
  });
}
