import { dbOne, withTenant } from '../../db/index.js';
import { OCR_LANGUAGES, type OcrLanguage } from './types.js';

export interface OcrSettings {
  enabled: boolean;
  primaryProvider: 'auto' | 'tesseract' | 'http' | 'ai_vision';
  fallbackProvider: 'none' | 'tesseract' | 'http' | 'ai_vision';
  automaticTelegram: boolean;
  languages: OcrLanguage[];
  defaultLanguage: OcrLanguage | null;
  maxFileMb: number;
  maxPdfPages: number;
  autoClassify: boolean;
  autoExtract: boolean;
  requireReview: boolean;
  visionProviderId: string | null;
  visionModel: string | null;
  visionLanguages: OcrLanguage[];
}

export const DEFAULT_OCR_SETTINGS: OcrSettings = {
  enabled: true,
  primaryProvider: 'auto',
  fallbackProvider: 'none',
  // Automatic scanning is the default: a supported attachment is processed
  // without the user opening a separate scanner menu.
  automaticTelegram: true,
  // orm is not here on purpose: Tesseract publishes no Oromo model, so it can
  // never be a real OCR language. It stays a detection-only code.
  languages: ['eng', 'amh', 'tir'],
  defaultLanguage: null,
  maxFileMb: 25,
  maxPdfPages: 50,
  autoClassify: true,
  autoExtract: true,
  requireReview: false,
  visionProviderId: null,
  visionModel: null,
  visionLanguages: [],
};

function sanitizeLanguages(value: unknown): OcrLanguage[] {
  if (!Array.isArray(value)) return DEFAULT_OCR_SETTINGS.languages;
  const filtered = value.filter((item): item is OcrLanguage => typeof item === 'string' && (OCR_LANGUAGES as readonly string[]).includes(item));
  return filtered.length ? [...new Set(filtered)] : [];
}

function asLanguage(value: unknown): OcrLanguage | null {
  return typeof value === 'string' && (OCR_LANGUAGES as readonly string[]).includes(value) ? (value as OcrLanguage) : null;
}

function clamp(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.round(parsed), min), max);
}

export function normalizeOcrSettings(raw: any): OcrSettings {
  const input = raw && typeof raw === 'object' ? raw : {};
  const primary = ['auto', 'tesseract', 'http', 'ai_vision'].includes(input.primaryProvider)
    ? input.primaryProvider
    : DEFAULT_OCR_SETTINGS.primaryProvider;
  const fallback = ['none', 'tesseract', 'http', 'ai_vision'].includes(input.fallbackProvider)
    ? input.fallbackProvider
    : DEFAULT_OCR_SETTINGS.fallbackProvider;
  return {
    enabled: input.enabled === undefined ? DEFAULT_OCR_SETTINGS.enabled : Boolean(input.enabled),
    primaryProvider: primary,
    fallbackProvider: fallback,
    automaticTelegram: input.automaticTelegram === undefined ? DEFAULT_OCR_SETTINGS.automaticTelegram : Boolean(input.automaticTelegram),
    languages: sanitizeLanguages(input.languages),
    defaultLanguage: asLanguage(input.defaultLanguage),
    maxFileMb: clamp(input.maxFileMb, DEFAULT_OCR_SETTINGS.maxFileMb, 1, 100),
    maxPdfPages: clamp(input.maxPdfPages, DEFAULT_OCR_SETTINGS.maxPdfPages, 1, 500),
    autoClassify: input.autoClassify === undefined ? true : Boolean(input.autoClassify),
    autoExtract: input.autoExtract === undefined ? true : Boolean(input.autoExtract),
    requireReview: Boolean(input.requireReview),
    visionProviderId: typeof input.visionProviderId === 'string' && input.visionProviderId ? input.visionProviderId : null,
    visionModel: typeof input.visionModel === 'string' && input.visionModel ? input.visionModel : null,
    visionLanguages: sanitizeLanguages(input.visionLanguages).length ? sanitizeLanguages(input.visionLanguages) : [],
  };
}

export async function getOcrSettings(orgId: string): Promise<OcrSettings> {
  const row = await dbOne<{ settings: any }>('SELECT settings FROM organizations WHERE id = $1', [orgId]);
  return normalizeOcrSettings(row?.settings?.ocr);
}

export async function updateOcrSettings(orgId: string, patch: Partial<OcrSettings>): Promise<OcrSettings> {
  return withTenant({ orgId }, async (q) => {
    const row = (await q.query<{ settings: any }>('SELECT settings FROM organizations WHERE id = $1', [orgId])).rows[0];
    const current = normalizeOcrSettings(row?.settings?.ocr);
    const next = normalizeOcrSettings({ ...current, ...patch });
    const settings = { ...(row?.settings ?? {}), ocr: next };
    await q.query('UPDATE organizations SET settings = $2, updated_at = now() WHERE id = $1', [orgId, JSON.stringify(settings)]);
    return next;
  });
}
