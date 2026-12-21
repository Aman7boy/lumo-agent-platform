import crypto from 'node:crypto';
import { requestJson } from '../../../lib/http.js';
import { OcrProviderError, type OcrFormat, type OcrLanguage, type OcrProvider, type OcrProviderCapabilities, type OcrRecognitionInput, type OcrRecognitionResult } from '../types.js';
import { tryResolveRuntimeProvider } from '../../configuration.js';
import { recognizeWithProvider } from '../../configuration-adapters.js';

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
async function configuredOcr(orgId?: string) {
  if (!orgId) return null;
  const runtime = await tryResolveRuntimeProvider(orgId, 'ocr');
  if (!runtime) return null;
  if (runtime.adapter !== 'http' && runtime.adapter !== 'custom_rest') return null;
  return runtime;
}

export class HttpOcrProvider implements OcrProvider {
  readonly id = 'http';

  async capabilities(orgId?: string): Promise<OcrProviderCapabilities> {
    const runtime = await configuredOcr(orgId);
    if (runtime) {
      const languages = (Array.isArray(runtime.config.languages) ? runtime.config.languages : []).filter((value: unknown): value is OcrLanguage => ['eng', 'amh', 'orm', 'tir'].includes(String(value)));
      const formats = (Array.isArray(runtime.config.formats) ? runtime.config.formats : []).filter((value: unknown): value is OcrFormat => value === 'image' || value === 'pdf');
      return {
        id: this.id,
        label: `${runtime.name} (configured OCR)`,
        external: true,
        languages: languages.length ? languages : ['eng'],
        formats: formats.length ? formats : ['image'],
        configHint: 'Configured in Service configuration → OCR & document processing.',
      };
    }
    return {
      id: this.id,
      label: process.env.OCR_HTTP_LABEL ?? 'External OCR endpoint',
      external: true,
      languages: envLanguages(),
      formats: envFormats(),
      configHint: 'Configure OCR_HTTP_URL, OCR_HTTP_KEY, OCR_HTTP_LANGUAGES and OCR_HTTP_FORMATS, or add an OCR provider in Service configuration.',
    };
  }

  async isAvailable(orgId?: string): Promise<boolean> {
    return Boolean(await configuredOcr(orgId)) || Boolean(process.env.OCR_HTTP_URL);
  }

  async recognize(input: OcrRecognitionInput): Promise<OcrRecognitionResult> {
    const runtime = await configuredOcr(input.orgId);
    if (runtime) {
      const caps = await this.capabilities(input.orgId);
      const unsupported = input.languages.filter((language) => !caps.languages.includes(language));
      if (unsupported.length) {
        throw new OcrProviderError(`The configured OCR endpoint is not declared for: ${unsupported.join(', ')}`, 'LANGUAGE_UNSUPPORTED');
      }
      const started = Date.now();
      try {
        const result = await recognizeWithProvider(runtime, {
          buffer: input.buffer,
          mimeType: input.mimeType,
          filename: input.filename,
          languages: input.languages,
        });
        const pages = result.pages.map((page) => ({
          pageNumber: page.pageNumber,
          text: page.text,
          confidence: page.confidence ?? null,
          width: null,
          height: null,
          blocks: null,
          language: input.languages[0] ?? null,
        }));
        return {
          text: result.text,
          pages,
          provider: this.id,
          durationMs: Date.now() - started,
          warnings: [],
        };
      } catch (error) {
        throw new OcrProviderError(`Configured OCR endpoint failed: ${(error as Error).message}`, 'OCR_PROVIDER_ERROR');
      }
    }
    const endpoint = process.env.OCR_HTTP_URL;
    if (!endpoint) throw new OcrProviderError('No external OCR endpoint is configured', 'OCR_PROVIDER_ERROR');
    const caps = await this.capabilities(input.orgId);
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
