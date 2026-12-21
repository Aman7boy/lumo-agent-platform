import { withTenant, type Q } from '../db/index.js';
import { decryptSecret, encryptSecret, maskSecret } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';
import { requestBinary, requestJson } from '../lib/http.js';
import { assertSafeUrl } from '../lib/ssrf.js';
import { recordAudit } from '../lib/audit.js';
import { recordUsage } from './usage.js';
import { logger } from '../lib/logger.js';
import { tryResolveRuntimeProvider } from './configuration.js';
import { processAudioWithProvider, transcribeWithProvider } from './configuration-adapters.js';

export type SttKind = 'openai' | 'deepgram' | 'google' | 'assemblyai' | 'custom';

const DEFAULT_BASE: Record<SttKind, string> = {
  openai: 'https://api.openai.com/v1',
  deepgram: 'https://api.deepgram.com/v1',
  google: 'https://speech.googleapis.com/v1',
  assemblyai: 'https://api.assemblyai.com/v2',
  custom: '',
};

export interface SttProviderInput {
  name: string;
  kind: SttKind;
  baseUrl?: string | null;
  apiKey?: string | null;
  extraHeaders?: Record<string, string>;
  supportedLanguages?: string[];
  isEnabled?: boolean;
}

/** Supported languages with their ISO codes. */
export const SUPPORTED_LANGUAGES = {
  en: 'English',
  am: 'Amharic',
  om: 'Afaan Oromoo',
  ti: 'Tigrinya',
} as const;

export type LanguageCode = keyof typeof SUPPORTED_LANGUAGES;

/** Language support matrix per provider. */
export const LANGUAGE_SUPPORT: Record<SttKind, LanguageCode[]> = {
  openai: ['en'], // Whisper supports many but we verify per org
  deepgram: ['en'],
  google: ['en'],
  assemblyai: ['en'],
  custom: [],
};

export async function listSttProviders(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT sp.id, sp.name, sp.kind, sp.base_url, sp.api_key_hint, sp.supported_languages, sp.is_enabled,
              sp.last_test_status, sp.last_test_error, sp.last_tested_at, sp.created_at
       FROM stt_providers sp WHERE (sp.org_id = $1 OR sp.org_id IS NULL)
       ORDER BY sp.created_at`,
      [orgId],
    );
    return rows;
  });
}

export async function createSttProvider(orgId: string, userId: string, input: SttProviderInput) {
  if (!input.name?.trim()) throw ApiError.badRequest('Provider name is required');
  const baseUrl = input.baseUrl?.trim() || DEFAULT_BASE[input.kind] || null;
  if (input.kind === 'custom' && !baseUrl) throw ApiError.badRequest('A base URL is required for custom STT providers');
  if (baseUrl) await assertSafeUrl(baseUrl);
  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO stt_providers (org_id, name, kind, base_url, api_key_enc, api_key_hint, extra_headers, supported_languages, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [
        orgId,
        input.name.trim(),
        input.kind,
        baseUrl,
        input.apiKey ? encryptSecret(input.apiKey) : null,
        input.apiKey ? maskSecret(input.apiKey) : null,
        JSON.stringify(input.extraHeaders ?? {}),
        input.supportedLanguages ?? ['en'],
        userId,
      ],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'stt_provider.created',
      resourceType: 'stt_provider',
      resourceId: rows[0]!.id,
    });
    return { id: rows[0]!.id };
  });
}

export async function updateSttProvider(orgId: string, userId: string, providerId: string, input: Partial<SttProviderInput>) {
  return withTenant({ orgId, userId }, async (q) => {
    const existing = await q.query<any>('SELECT * FROM stt_providers WHERE id = $1 AND org_id = $2', [providerId, orgId]);
    if (!existing.rows.length) throw ApiError.notFound('STT provider not found');
    if (input.baseUrl) await assertSafeUrl(input.baseUrl);
    const apiKeyEnc = input.apiKey === '' ? null : input.apiKey ? encryptSecret(input.apiKey) : existing.rows[0].api_key_enc;
    await q.query(
      `UPDATE stt_providers SET name = COALESCE($2, name), base_url = COALESCE($3, base_url), api_key_enc = $4,
              api_key_hint = COALESCE($5, api_key_hint), extra_headers = COALESCE($6, extra_headers),
              supported_languages = COALESCE($7, supported_languages), is_enabled = COALESCE($8, is_enabled), updated_at = now()
       WHERE id = $1`,
      [
        providerId,
        input.name?.trim() || null,
        input.baseUrl?.trim() || null,
        apiKeyEnc,
        input.apiKey ? maskSecret(input.apiKey) : null,
        input.extraHeaders ? JSON.stringify(input.extraHeaders) : null,
        input.supportedLanguages ?? null,
        input.isEnabled ?? null,
      ],
    );
    await recordAudit(q, { orgId, actorUserId: userId, action: 'stt_provider.updated', resourceType: 'stt_provider', resourceId: providerId });
  });
}

export async function deleteSttProvider(orgId: string, userId: string, providerId: string) {
  return withTenant({ orgId, userId }, async (q) => {
    await q.query('DELETE FROM stt_providers WHERE id = $1 AND org_id = $2', [providerId, orgId]);
    await recordAudit(q, { orgId, actorUserId: userId, action: 'stt_provider.deleted', resourceType: 'stt_provider', resourceId: providerId });
  });
}

interface SttRuntime {
  kind: SttKind;
  baseUrl: string;
  apiKey: string;
  extraHeaders: Record<string, string>;
  supportedLanguages: string[];
}

async function loadSttRuntime(orgId: string, providerId: string): Promise<SttRuntime> {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM stt_providers WHERE id = $1 AND (org_id = $2 OR org_id IS NULL)', [
      providerId,
      orgId,
    ]);
    const provider = rows[0];
    if (!provider) throw ApiError.notFound('STT provider not found');
    if (!provider.is_enabled) throw ApiError.badRequest('STT provider is disabled');
    return {
      kind: provider.kind,
      baseUrl: provider.base_url || DEFAULT_BASE[provider.kind as SttKind],
      apiKey: provider.api_key_enc ? decryptSecret(provider.api_key_enc) : '',
      extraHeaders: provider.extra_headers ?? {},
      supportedLanguages: provider.supported_languages ?? ['en'],
    };
  });
}

/** Transcribe an audio buffer using the configured STT provider. */
export async function transcribe(
  runtime: SttRuntime,
  audioBuffer: Buffer,
  mimeType: string,
  languageHint?: string,
): Promise<{ text: string; language: string; confidence?: number }> {
  const base = runtime.baseUrl.replace(/\/+$/, '');

  switch (runtime.kind) {
    case 'openai': {
      // OpenAI Whisper API
      const formData = new FormData();
      const blob = new Blob([new Uint8Array(audioBuffer)], { type: mimeType });
      formData.append('file', blob, 'audio.ogg');
      formData.append('model', 'whisper-1');
      if (languageHint && languageHint !== 'auto') {
        formData.append('language', languageHint);
      }
      formData.append('response_format', 'json');

      const response = await fetch(`${base}/audio/transcriptions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${runtime.apiKey}`,
          ...runtime.extraHeaders,
        },
        body: formData,
      });
      if (!response.ok) {
        const err = await response.text();
        throw ApiError.upstream(`OpenAI Whisper returned ${response.status}: ${err.slice(0, 200)}`);
      }
      const data = (await response.json()) as any;
      return { text: data.text ?? '', language: languageHint ?? 'en' };
    }
    case 'deepgram': {
      // Deepgram STT API
      const dgResponse = await fetch(`${base}/listen?model=nova-2&smart_format=true&language=${languageHint ?? 'en'}`, {
        method: 'POST',
        headers: {
          authorization: `Token ${runtime.apiKey}`,
          'content-type': mimeType,
          ...runtime.extraHeaders,
        },
        body: new Blob([new Uint8Array(audioBuffer)]),
      });
      if (!dgResponse.ok) {
        const err = await dgResponse.text();
        throw ApiError.upstream(`Deepgram STT returned ${dgResponse.status}: ${err.slice(0, 200)}`);
      }
      const data = (await dgResponse.json()) as any;
      const transcript = data.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? '';
      const detectedLang = data.results?.channels?.[0]?.detected_language ?? languageHint ?? 'en';
      return { text: transcript, language: detectedLang };
    }
    case 'google': {
      // Google Cloud Speech-to-Text
      const response = await requestJson(`${base}/speech:recognize?key=${encodeURIComponent(runtime.apiKey)}`, {
        method: 'POST',
        headers: runtime.extraHeaders,
        body: {
          config: {
            encoding: 'OGG_OPUS',
            sampleRateHertz: 16000,
            languageCode: languageHint ?? 'en-US',
            alternativeLanguageCodes: ['am-ET', 'om-ET', 'ti-ET'],
            enableAutomaticPunctuation: true,
          },
          audio: { content: audioBuffer.toString('base64') },
        },
      });
      if (!response.ok) {
        throw ApiError.upstream(`Google STT returned ${response.status}: ${response.text.slice(0, 200)}`);
      }
      const transcript = (response.data as any)?.results?.[0]?.alternatives?.[0]?.transcript ?? '';
      const detectedLang = (response.data as any)?.results?.[0]?.languageCode ?? languageHint ?? 'en';
      return { text: transcript, language: detectedLang };
    }
    case 'assemblyai': {
      // AssemblyAI STT
      const uploadResponse = await fetch('https://api.assemblyai.com/v2/upload', {
        method: 'POST',
        headers: { authorization: runtime.apiKey, ...runtime.extraHeaders },
        body: new Blob([new Uint8Array(audioBuffer)]),
      });
      if (!uploadResponse.ok) throw ApiError.upstream('AssemblyAI upload failed');
      const { upload_url } = (await uploadResponse.json()) as any;

      const transcriptResponse = await fetch('https://api.assemblyai.com/v2/transcript', {
        method: 'POST',
        headers: { authorization: runtime.apiKey, 'content-type': 'application/json', ...runtime.extraHeaders },
        body: JSON.stringify({ audio_url: upload_url, language_code: languageHint ?? 'en' }),
      });
      if (!transcriptResponse.ok) throw ApiError.upstream('AssemblyAI transcription request failed');
      const { id } = (await transcriptResponse.json()) as any;

      // Poll for completion
      let attempts = 0;
      while (attempts < 30) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const pollResponse = await fetch(`https://api.assemblyai.com/v2/transcript/${id}`, {
          headers: { authorization: runtime.apiKey },
        });
        const result = (await pollResponse.json()) as any;
        if (result.status === 'completed') {
          return { text: result.text ?? '', language: result.language_code ?? languageHint ?? 'en' };
        }
        if (result.status === 'error') {
          throw ApiError.upstream(`AssemblyAI error: ${result.error}`);
        }
        attempts++;
      }
      throw ApiError.upstream('AssemblyAI transcription timed out');
    }
    case 'custom': {
      // Custom STT endpoint
      const response = await fetch(base, {
        method: 'POST',
        headers: {
          ...(runtime.apiKey ? { authorization: `Bearer ${runtime.apiKey}` } : {}),
          'content-type': mimeType,
          ...runtime.extraHeaders,
        },
        body: new Blob([new Uint8Array(audioBuffer)]),
      });
      if (!response.ok) {
        const err = await response.text();
        throw ApiError.upstream(`Custom STT returned ${response.status}: ${err.slice(0, 200)}`);
      }
      const data = (await response.json()) as any;
      return { text: data.text ?? data.transcript ?? '', language: data.language ?? languageHint ?? 'en' };
    }
    default:
      throw ApiError.badRequest('Unsupported STT provider');
  }
}

export async function testSttProvider(orgId: string, userId: string, providerId: string) {
  const provider = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM stt_providers WHERE id = $1 AND (org_id = $2 OR org_id IS NULL)', [
      providerId,
      orgId,
    ]);
    return rows[0] ?? null;
  });
  if (!provider) throw ApiError.notFound('STT provider not found');
  try {
    const runtime = await loadSttRuntime(orgId, providerId);
    await withTenant({ orgId, userId }, async (q) => {
      await q.query(`UPDATE stt_providers SET last_test_status = 'ok', last_test_error = NULL, last_tested_at = now() WHERE id = $1`, [
        providerId,
      ]);
    });
    return { ok: true, message: `STT provider ${provider.kind} configured. Language support: ${(runtime.supportedLanguages ?? []).join(', ')}` };
  } catch (error) {
    const message = (error as Error).message;
    await withTenant({ orgId, userId }, async (q) => {
      await q.query(`UPDATE stt_providers SET last_test_status = 'error', last_test_error = $2, last_tested_at = now() WHERE id = $1`, [
        providerId,
        message.slice(0, 500),
      ]);
    });
    return { ok: false, message };
  }
}

export const CONFIGURED_STT_PROVIDER = '__configured__';

/**
 * Resolves the STT provider for a workspace: default active, tested universal
 * provider first, then the legacy stt_providers table.
 */
export async function resolveSttProvider(orgId: string): Promise<{ id: string; name: string; kind: string } | null> {
  const universal = await tryResolveRuntimeProvider(orgId, 'stt');
  if (universal) return { id: CONFIGURED_STT_PROVIDER, name: universal.name, kind: `configured:${universal.adapter}` };
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<{ id: string; name: string; kind: string }>(
      'SELECT id, name, kind FROM stt_providers WHERE org_id = $1 AND is_enabled = true ORDER BY created_at LIMIT 1',
      [orgId],
    );
    return rows[0] ?? null;
  });
}

/* --------------------------- Voice processing limits ------------------------ */

export interface VoiceProcessingLimits {
  configured: boolean;
  providerId: string | null;
  providerName: string | null;
  maxAudioMb: number;
  maxAudioBytes: number;
  maxDurationSeconds: number;
  retries: number;
  inputFormat: string;
  transcriptionLanguage: string | null;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(num, min), max);
}

/**
 * Effective voice limits for an organization. The configured, tested and active
 * voice_processing provider sets the limits; the safe hard ceiling (25 MB, 300 s)
 * can never be exceeded.
 */
export async function resolveVoiceProcessingLimits(orgId: string): Promise<VoiceProcessingLimits> {
  const runtime = await tryResolveRuntimeProvider(orgId, 'voice_processing');
  const maxAudioMb = clampNumber(runtime?.config.maxAudioMb, 1, 25, 25);
  const maxDurationSeconds = clampNumber(runtime?.config.maxDurationSeconds, 5, 300, 300);
  const retries = Math.round(clampNumber(runtime?.config.retries, 0, 5, 0));
  const inputFormat = String(runtime?.config.inputFormat || 'auto').toLowerCase();
  const transcriptionLanguage = runtime?.config.transcriptionLanguage ? String(runtime.config.transcriptionLanguage).trim() : null;
  return {
    configured: Boolean(runtime),
    providerId: runtime?.id ?? null,
    providerName: runtime?.name ?? null,
    maxAudioMb,
    maxAudioBytes: Math.round(maxAudioMb * 1024 * 1024),
    maxDurationSeconds,
    retries: runtime ? retries : 0,
    inputFormat: runtime ? inputFormat : 'auto',
    transcriptionLanguage,
  };
}

function audioFormatAccepted(mimeType: string, inputFormat: string): boolean {
  if (!inputFormat || inputFormat === 'auto') return true;
  const mime = mimeType.toLowerCase();
  const format = inputFormat.toLowerCase();
  if (format === 'ogg' || format === 'opus') return mime.includes('ogg') || mime.includes('opus');
  return mime.includes(format);
}

function detectWavDurationSeconds(buffer: Buffer): number | null {
  if (buffer.length < 44) return null;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return null;
  let offset = 12;
  let byteRate = 0;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === 'fmt ' && offset + 8 + 16 <= buffer.length) {
      byteRate = buffer.readUInt32LE(offset + 16);
    } else if (id === 'data') {
      if (byteRate > 0) return Math.min(size, buffer.length - (offset + 8)) / byteRate;
      return null;
    }
    const step = 8 + size + (size % 2);
    if (step <= 8) return null;
    offset += step;
  }
  return null;
}

/**
 * Detect an audio duration from the file itself when possible. Explicit
 * durationSeconds wins; WAV headers provide duration for other uploads.
 */
export function detectAudioDurationSeconds(buffer: Buffer, mimeType: string, durationSeconds?: number): number | null {
  if (durationSeconds !== undefined && Number.isFinite(durationSeconds) && durationSeconds >= 0) return durationSeconds;
  if (mimeType.toLowerCase().includes('wav')) return detectWavDurationSeconds(buffer);
  return null;
}

export async function transcribeForOrg(
  orgId: string,
  audioBuffer: Buffer,
  mimeType: string,
  providerId: string,
  languageHint?: string,
  durationSeconds?: number,
): Promise<{ text: string; language: string }> {
  const limits = await resolveVoiceProcessingLimits(orgId);
  if (audioBuffer.length > limits.maxAudioBytes) {
    throw ApiError.badRequest(`Audio is ${(audioBuffer.length / (1024 * 1024)).toFixed(2)} MB and exceeds the configured limit of ${limits.maxAudioMb} MB.`);
  }
  if (!audioFormatAccepted(mimeType, limits.inputFormat)) {
    throw ApiError.badRequest(`Audio format ${mimeType} is not accepted by the configured voice processing input format (${limits.inputFormat.toUpperCase()}).`);
  }
  const duration = detectAudioDurationSeconds(audioBuffer, mimeType, durationSeconds);
  if (duration !== null && duration > limits.maxDurationSeconds) {
    throw ApiError.badRequest(`Audio duration of ${duration.toFixed(1)} seconds exceeds the configured limit of ${limits.maxDurationSeconds} seconds.`);
  }
  const effectiveLanguage =
    languageHint && languageHint !== 'auto'
      ? languageHint
      : limits.transcriptionLanguage && limits.transcriptionLanguage !== 'auto'
        ? limits.transcriptionLanguage
        : languageHint;

  let audio = audioBuffer;
  let mime = mimeType;
  let audioProcessor: string | null = null;
  const processor = await tryResolveRuntimeProvider(orgId, 'audio_processing');
  if (processor && processor.adapter === 'custom_rest') {
    const processed = await processAudioWithProvider(processor, { buffer: audio, mimeType: mime });
    audio = processed.buffer;
    mime = processed.mimeType;
    audioProcessor = processed.provider;
  }

  let providerName = 'legacy';
  let result: { text: string; language: string };
  if (providerId === CONFIGURED_STT_PROVIDER || !providerId) {
    const runtime = await tryResolveRuntimeProvider(orgId, 'stt');
    if (runtime) {
      let lastError: unknown = null;
      let translated: { text: string; language: string } | null = null;
      for (let attempt = 0; attempt <= limits.retries; attempt += 1) {
        try {
          translated = await transcribeWithProvider(runtime, audio, mime, effectiveLanguage);
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (!translated) throw lastError ?? new Error('STT transcription failed');
      result = { text: translated.text, language: translated.language };
      providerName = `configured:${runtime.adapter}`;
    } else if (!providerId) {
      throw ApiError.badRequest('No STT provider configured. Add a speech recognition provider in Service configuration.');
    } else {
      throw ApiError.badRequest('The configured STT provider is not operational. Run its connection test and activate it.');
    }
  } else {
    const runtime = await loadSttRuntime(orgId, providerId);
    let lastError: unknown = null;
    let legacyResult: { text: string; language: string } | null = null;
    for (let attempt = 0; attempt <= limits.retries; attempt += 1) {
      try {
        legacyResult = await transcribe(runtime, audio, mime, effectiveLanguage);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!legacyResult) throw lastError ?? new Error('STT transcription failed');
    result = legacyResult;
    providerName = runtime.kind;
  }
  await withTenant({ orgId }, async (q) => {
    await recordUsage(q, {
      orgId,
      agentId: null,
      kind: 'stt_minutes' as any,
      quantity: audioBuffer.length / (16000 * 2),
      metadata: { provider: providerName, language: result.language, audioProcessor, voiceProcessing: limits.providerId },
    });
  });
  return result;
}

/** Check which languages a provider supports. */
export function getProviderLanguageSupport(kind: SttKind): LanguageCode[] {
  return LANGUAGE_SUPPORT[kind] ?? [];
}

/** Validate audio format. */
export function validateAudioFormat(mimeType: string): boolean {
  const supported = [
    'audio/ogg', 'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/webm',
    'audio/opus', 'audio/flac', 'audio/x-wav', 'audio/mp4', 'video/mp4',
  ];
  return supported.some((t) => mimeType.toLowerCase().includes(t.split('/')[1]));
}

/** Max audio file size in bytes (25MB). */
export const MAX_AUDIO_SIZE = 25 * 1024 * 1024;

/** Max audio duration in seconds (5 minutes). */
export const MAX_AUDIO_DURATION = 300;
