/** Language codes used throughout document intelligence. */
export const OCR_LANGUAGES = ['eng', 'amh', 'orm', 'tir'] as const;
export type OcrLanguage = (typeof OCR_LANGUAGES)[number];

export const LANGUAGE_LABELS: Record<OcrLanguage, string> = {
  eng: 'English',
  amh: 'Amharic',
  orm: 'Afaan Oromoo',
  tir: 'Tigrinya',
};

export function isOcrLanguage(value: unknown): value is OcrLanguage {
  return typeof value === 'string' && (OCR_LANGUAGES as readonly string[]).includes(value);
}

export type OcrFormat = 'image' | 'pdf';

export interface OcrPageResult {
  pageNumber: number;
  text: string;
  confidence?: number | null;
  width?: number | null;
  height?: number | null;
  blocks?: unknown[] | null;
  language?: string | null;
}

export interface OcrRecognitionInput {
  orgId: string;
  buffer: Buffer;
  mimeType: string;
  filename: string;
  languages: OcrLanguage[];
  maxPages: number;
  /** Optional pre-rendered page images for providers that need them. */
  pages?: { pageNumber: number; image: Buffer; mimeType: string }[];
}

export interface OcrRecognitionResult {
  text: string;
  pages: OcrPageResult[];
  provider: string;
  durationMs: number;
  warnings: string[];
}

export interface OcrProviderCapabilities {
  id: string;
  label: string;
  /** True when the provider processes files outside this deployment. */
  external: boolean;
  languages: OcrLanguage[];
  formats: OcrFormat[];
  /** Human readable configuration hint. */
  configHint: string | null;
}

export interface OcrProvider {
  readonly id: string;
  capabilities(orgId?: string): Promise<OcrProviderCapabilities> | OcrProviderCapabilities;
  isAvailable(orgId?: string): Promise<boolean> | boolean;
  recognize(input: OcrRecognitionInput): Promise<OcrRecognitionResult>;
}

export class OcrProviderError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'OCR_PROVIDER_ERROR'
      | 'LANGUAGE_UNSUPPORTED'
      | 'UNSUPPORTED_FORMAT'
      | 'PROCESSING_TIMEOUT'
      | 'REVIEW_REQUIRED',
  ) {
    super(message);
    this.name = 'OcrProviderError';
  }
}

export type FailureCode =
  | 'INVALID_FILE'
  | 'UNSUPPORTED_FORMAT'
  | 'FILE_TOO_LARGE'
  | 'PASSWORD_PROTECTED'
  | 'OCR_PROVIDER_ERROR'
  | 'LANGUAGE_UNSUPPORTED'
  | 'EXTRACTION_FAILED'
  | 'PROCESSING_TIMEOUT'
  | 'PROVIDER_NOT_CONFIGURED'
  | 'REVIEW_REQUIRED';
