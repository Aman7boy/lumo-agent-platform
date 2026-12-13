import { dbOne, withTenant } from '../../../db/index.js';
import { decryptSecret } from '../../../lib/crypto.js';
import { requestJson } from '../../../lib/http.js';
import { OcrProviderError, type OcrLanguage, type OcrProvider, type OcrProviderCapabilities, type OcrRecognitionInput, type OcrRecognitionResult } from '../types.js';
import { getOcrSettings } from '../settings.js';

interface VisionConfig {
  providerId: string;
  model: string;
  kind: string;
  baseUrl: string;
  apiKey: string;
  extraHeaders: Record<string, string>;
  timeoutMs: number;
  languages: OcrLanguage[];
}

async function loadVisionConfig(orgId?: string): Promise<VisionConfig | null> {
  if (!orgId) return null;
  const settings = await getOcrSettings(orgId);
  if (!settings.visionProviderId || !settings.visionModel) return null;
  const row = await withTenant({ orgId }, async (q) =>
    (await q.query<any>(
      'SELECT id, kind, base_url, api_key_enc, extra_headers, timeout_ms, is_enabled FROM ai_providers WHERE id = $1 AND (org_id = $2 OR org_id IS NULL)',
      [settings.visionProviderId, orgId],
    )).rows[0] ?? null,
  );
  if (!row || !row.is_enabled) return null;
  const baseUrl = String(row.base_url ?? '').replace(/\/+$/, '');
  if (!baseUrl) return null;
  let apiKey = '';
  if (row.api_key_enc) {
    try {
      apiKey = decryptSecret(row.api_key_enc);
    } catch {
      return null;
    }
  }
  return {
    providerId: row.id,
    model: settings.visionModel,
    kind: String(row.kind),
    baseUrl,
    apiKey,
    extraHeaders: (row.extra_headers ?? {}) as Record<string, string>,
    timeoutMs: Number(row.timeout_ms ?? 60_000),
    languages: settings.visionLanguages.filter((language): language is OcrLanguage =>
      ['eng', 'amh', 'orm', 'tir'].includes(language),
    ),
  };
}

const TRANSCRIBE_PROMPT =
  'Transcribe every character exactly as it appears in the image. Preserve the original language and script; do not translate or transliterate. Return only the transcribed text, preserving line breaks. If there is no text, return an empty string.';

/**
 * Uses an organization's configured multimodal AI provider as an OCR backend.
 * The organization must explicitly choose the provider and model, and declare
 * which languages it is trusted to transcribe; the adapter never advertises
 * language support on its own.
 */
export class AiVisionProvider implements OcrProvider {
  readonly id = 'ai_vision';

  async capabilities(orgId?: string): Promise<OcrProviderCapabilities> {
    const config = await loadVisionConfig(orgId);
    return {
      id: this.id,
      label: config ? `AI vision (${config.model})` : 'AI vision (not configured)',
      external: true,
      languages: config?.languages ?? [],
      formats: ['image'],
      configHint: 'Choose a vision-capable AI provider and model in document settings, and declare supported languages.',
    };
  }

  async isAvailable(orgId?: string): Promise<boolean> {
    return (await loadVisionConfig(orgId)) !== null;
  }

  async recognize(input: OcrRecognitionInput): Promise<OcrRecognitionResult> {
    const config = await loadVisionConfig(input.orgId);
    if (!config) throw new OcrProviderError('No vision provider is configured for this workspace', 'OCR_PROVIDER_ERROR');
    const unsupported = input.languages.filter((language) => !config.languages.includes(language));
    if (unsupported.length) {
      throw new OcrProviderError(
        `The configured vision model is not declared for: ${unsupported.join(', ')}`,
        'LANGUAGE_UNSUPPORTED',
      );
    }
    if (!input.mimeType.startsWith('image/')) {
      throw new OcrProviderError('The vision OCR adapter can only process images', 'UNSUPPORTED_FORMAT');
    }

    const started = Date.now();
    const base64 = input.buffer.toString('base64');
    const dataUrl = `data:${input.mimeType};base64,${base64}`;
    let text = '';

    if (config.kind === 'gemini') {
      const response = await requestJson(
        `${config.baseUrl}/models/${encodeURIComponent(config.model)}:generateContent`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': config.apiKey, ...config.extraHeaders },
          body: {
            contents: [
              {
                role: 'user',
                parts: [{ text: TRANSCRIBE_PROMPT }, { inlineData: { mimeType: input.mimeType, data: base64 } }],
              },
            ],
            generationConfig: { temperature: 0 },
          },
          timeoutMs: config.timeoutMs,
        },
      );
      if (!response.ok) throw new OcrProviderError(`Vision provider returned HTTP ${response.status}`, 'OCR_PROVIDER_ERROR');
      text = String(response.data?.candidates?.[0]?.content?.parts?.map((part: any) => part.text ?? '').join('') ?? '');
    } else if (config.kind === 'anthropic') {
      const response = await requestJson(`${config.baseUrl}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': config.apiKey,
          'anthropic-version': '2023-06-01',
          ...config.extraHeaders,
        },
        body: {
          model: config.model,
          max_tokens: 4096,
          temperature: 0,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'image', source: { type: 'base64', media_type: input.mimeType, data: base64 } },
                { type: 'text', text: TRANSCRIBE_PROMPT },
              ],
            },
          ],
        },
        timeoutMs: config.timeoutMs,
      });
      if (!response.ok) throw new OcrProviderError(`Vision provider returned HTTP ${response.status}`, 'OCR_PROVIDER_ERROR');
      text = String(response.data?.content?.map((part: any) => part.text ?? '').join('') ?? '');
    } else {
      const response = await requestJson(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
          ...config.extraHeaders,
        },
        body: {
          model: config.model,
          temperature: 0,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: TRANSCRIBE_PROMPT },
                { type: 'image_url', image_url: { url: dataUrl } },
              ],
            },
          ],
        },
        timeoutMs: config.timeoutMs,
      });
      if (!response.ok) throw new OcrProviderError(`Vision provider returned HTTP ${response.status}`, 'OCR_PROVIDER_ERROR');
      text = String(response.data?.choices?.[0]?.message?.content ?? '');
    }

    const cleaned = text.trim();
    return {
      text: cleaned,
      pages: [
        {
          pageNumber: 1,
          text: cleaned,
          confidence: null,
          language: input.languages[0] ?? null,
        },
      ],
      provider: this.id,
      durationMs: Date.now() - started,
      warnings: cleaned ? ['AI transcription does not provide a numeric OCR confidence'] : ['The vision model returned no text'],
    };
  }
}
