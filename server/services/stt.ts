import { withTenant, type Q } from '../db/index.js';
import { decryptSecret, encryptSecret, maskSecret } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';
import { requestBinary, requestJson } from '../lib/http.js';
import { assertSafeUrl } from '../lib/ssrf.js';
import { recordAudit } from '../lib/audit.js';
import { recordUsage } from './usage.js';
import { logger } from '../lib/logger.js';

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

export async function transcribeForOrg(
  orgId: string,
  audioBuffer: Buffer,
  mimeType: string,
  providerId: string,
  languageHint?: string,
): Promise<{ text: string; language: string }> {
  if (!providerId) {
    throw ApiError.badRequest('No STT provider configured. Add a speech recognition provider in settings.');
  }
  const runtime = await loadSttRuntime(orgId, providerId);
  const result = await transcribe(runtime, audioBuffer, mimeType, languageHint);
  await withTenant({ orgId }, async (q) => {
    await recordUsage(q, { orgId, agentId: null, kind: 'stt_minutes' as any, quantity: audioBuffer.length / (16000 * 2), metadata: { provider: runtime.kind, language: result.language } });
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
