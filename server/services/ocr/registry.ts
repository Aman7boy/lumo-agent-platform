import type { OcrFormat, OcrLanguage, OcrProvider, OcrProviderCapabilities } from './types.js';
import { formatNeedsOcr, type DocumentFormat } from './native.js';
import { TesseractProvider } from './providers/tesseract.js';
import { HttpOcrProvider } from './providers/http.js';
import { AiVisionProvider } from './providers/ai-vision.js';

const registry: OcrProvider[] = [new TesseractProvider(), new HttpOcrProvider(), new AiVisionProvider()];

export function providerIds(): string[] {
  return registry.map((provider) => provider.id);
}

export interface ProviderStatus extends OcrProviderCapabilities {
  available: boolean;
}

/** Lists every adapter with its declared capabilities and live availability. */
export async function listProviderStatus(orgId?: string): Promise<ProviderStatus[]> {
  const statuses: ProviderStatus[] = [];
  for (const provider of registry) {
    const [capabilities, available] = await Promise.all([
      Promise.resolve(provider.capabilities(orgId)),
      Promise.resolve(provider.isAvailable(orgId)).catch(() => false),
    ]);
    statuses.push({ ...capabilities, available });
  }
  return statuses;
}

function requiredFormat(format: DocumentFormat): OcrFormat {
  return formatNeedsOcr(format) ? 'image' : 'pdf';
}

function supports(capabilities: OcrProviderCapabilities, format: DocumentFormat, languages: OcrLanguage[]): boolean {
  if (!capabilities.formats.includes(requiredFormat(format))) return false;
  if (!languages.length) return capabilities.languages.length > 0;
  return languages.every((language) => capabilities.languages.includes(language));
}

export interface ResolveInput {
  orgId: string;
  format: DocumentFormat;
  languages: OcrLanguage[];
  primary: string;
  fallback: string;
}

export interface ResolvedProvider {
  provider: OcrProvider;
  capabilities: OcrProviderCapabilities;
  preferred: boolean;
}

/**
 * Chooses the primary provider when it is available and can handle the file
 * format and languages, otherwise the configured fallback, otherwise any
 * eligible available provider. Returns null when nothing can handle the input;
 * callers surface that as an explicit error instead of producing empty text.
 */
export async function resolveOcrProvider(input: ResolveInput): Promise<ResolvedProvider | null> {
  const order: string[] = [];
  if (input.primary && input.primary !== 'auto') order.push(input.primary);
  if (input.fallback && input.fallback !== 'none') order.push(input.fallback);
  for (const provider of registry) {
    if (!order.includes(provider.id)) order.push(provider.id);
  }

  for (const id of order) {
    const provider = registry.find((candidate) => candidate.id === id);
    if (!provider) continue;
    const capabilities = await Promise.resolve(provider.capabilities(input.orgId));
    if (!supports(capabilities, input.format, input.languages)) continue;
    const available = await Promise.resolve(provider.isAvailable(input.orgId)).catch(() => false);
    if (!available) continue;
    return { provider, capabilities, preferred: id === input.primary };
  }
  return null;
}

export function unsupportedLanguageMessage(languages: OcrLanguage[], format: DocumentFormat): string {
  const wanted = languages.join(', ') || 'the detected language';
  return `No available OCR provider can process ${format} documents in: ${wanted}. Install a self-hosted OCR engine, configure an external OCR endpoint, or upload a digital (text) document.`;
}
