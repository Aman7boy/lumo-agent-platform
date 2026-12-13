import crypto from 'node:crypto';
import { requestJson } from '../../../lib/http.js';
import { OcrProviderError, type OcrFormat, type OcrLanguage, type OcrProvider, type OcrProviderCapabilities, type OcrRecognitionInput, type OcrRecognitionResult } from '../types.js';

function envLanguages(): OcrLanguage[] {
  const raw = (process.env.OCR_HTTP_LANGUAGES ?? 'eng').split(',').map((value) => value.trim()).filter(Boolean);
  return raw.filter((value): value is OcrLanguage => ['eng', 'amh', 'orm', 'tir'].includes(value));
}

function envFormats(): OcrFormat[] {
  const raw = (process.env.OCR_HTTP_FORMATS ?? 'image').split(',').map((value) => value.trim()).filter(Boolean);
  return raw.filter((value): value is OcrFormat => value === 'image' || value === 'pdf');
}

/**
 * Generic external OCR HTTP adapter. The organization explicitly opts in to
 * sending files to this endpoint; the adapter is inactive unless
 * OCR_HTTP_URL is configured by the operator. Language and format support are
 * declared by configuration, never assumed.
 */
export class HttpOcrProvider implements OcrProvider {
  readonly id = 'http';

  capabilities(): OcrProviderCapabilities {
    return {
      id: this.id,
      label: process.env.OCR_HTTP_LABEL ?? 'External OCR endpoint',
      external: true,
      languages: envLanguages(),
      formats: envFormats(),
      configHint: 'Configure OCR_HTTP_URL, OCR_HTTP_KEY, OCR_HTTP_LANGUAGES and OCR_HTTP_FORMATS.',
    };
  }

  isAvailable(): boolean {
    return Boolean(process.env.OCR_HTTP_URL);
  }

  async recognize(input: OcrRecognitionInput): Promise<OcrRecognitionResult> {
    const endpoint = process.env.OCR_HTTP_URL;
    if (!endpoint) throw new OcrProviderError('No external OCR endpoint is configured', 'OCR_PROVIDER_ERROR');
    const caps = this.capabilities();
    const unsupported = input.languages.filter((language) => !caps.languages.includes(language));
    if (unsupported.length) {
      throw new OcrProviderError(
        `The external OCR endpoint is not configured for: ${unsupported.join(', ')}`,
        'LANGUAGE_UNSUPPORTED',
      );
    }
    const started = Date.now();
    const response = await requestJson(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(process.env.OCR_HTTP_KEY ? { authorization: `Bearer ${process.env.OCR_HTTP_KEY}` } : {}),
        'x-request-id': crypto.randomUUID(),
      },
      body: {
        filename: input.filename,
        mimeType: input.mimeType,
        languages: input.languages,
        content: input.buffer.toString('base64'),
      },
      timeoutMs: Number(process.env.OCR_HTTP_TIMEOUT_MS ?? 60_000),
    });
    if (!response.ok) {
      throw new OcrProviderError(
        `External OCR endpoint returned HTTP ${response.status}: ${String(response.text ?? '').slice(0, 300)}`,
        'OCR_PROVIDER_ERROR',
      );
    }
    const data: any = response.data ?? {};
    const rawPages = Array.isArray(data.pages) ? data.pages : [];
    const pages = rawPages.length
      ? rawPages.map((page: any, index: number) => ({
          pageNumber: Number(page.pageNumber ?? index + 1),
          text: String(page.text ?? ''),
          confidence: typeof page.confidence === 'number' ? page.confidence : null,
          width: page.width ?? null,
          height: page.height ?? null,
          blocks: page.blocks ?? null,
          language: page.language ?? null,
        }))
      : [{ pageNumber: 1, text: String(data.text ?? ''), confidence: null }];
    const text = String(data.text ?? pages.map((page: any) => page.text).join('\n')).trim();
    return {
      text,
      pages,
      provider: this.id,
      durationMs: Date.now() - started,
      warnings: Array.isArray(data.warnings) ? data.warnings.map(String).slice(0, 10) : [],
    };
  }
}
