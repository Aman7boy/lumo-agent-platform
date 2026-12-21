import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tessdataDir } from './providers/tesseract.js';
import { canRenderPdf, pdfRenderScale } from './render.js';
import { LANGUAGE_LABELS, OCR_LANGUAGES, type OcrLanguage } from './types.js';

/**
 * Real status of the local Tesseract engine.
 *
 * Nothing in this module reports a language as usable unless its traineddata
 * file is present on disk. Afaan Oromoo has no official Tesseract model, so it
 * is listed as a detection-only language and can never be selected for OCR.
 */

export interface LanguageModelStatus {
  code: OcrLanguage;
  label: string;
  script: 'Ethiopic' | 'Latin';
  /** True when Tesseract publishes an official model for this language code. */
  tesseractModel: boolean;
  modelFile: string | null;
  filePresent: boolean;
  fileBytes: number | null;
  sha256: string | null;
  /** The only flag callers may use to decide whether OCR is possible. */
  availableForOcr: boolean;
  note: string;
}

const MODELS: Record<OcrLanguage, { file: string | null; script: 'Ethiopic' | 'Latin'; note: string }> = {
  eng: {
    file: 'eng.traineddata',
    script: 'Latin',
    note: 'Official Tesseract model. Reads Latin script, including numbers and punctuation.',
  },
  amh: {
    file: 'amh.traineddata',
    script: 'Ethiopic',
    note: 'Official Tesseract model for Amharic (Ethiopic script, U+1200–U+137F).',
  },
  tir: {
    file: 'tir.traineddata',
    script: 'Ethiopic',
    note: 'Official Tesseract model for Tigrinya. It is a small model with limited training data, so accuracy is lower than Amharic.',
  },
  orm: {
    file: null,
    script: 'Latin',
    note: 'No official Tesseract model is published for Afaan Oromoo (tessdata and tessdata_best both have no orm.traineddata). Script detection still recognises Oromo, and the English model can read its Latin letters, but this engine is not validated for Oromo and must not be offered as Oromo OCR.',
  },
};

const hashCache = new Map<string, { size: number; mtimeMs: number; sha256: string }>();

function fileInfo(dir: string, file: string | null) {
  if (!file) return { present: false, bytes: null as number | null, sha256: null as string | null };
  const full = path.join(dir, file);
  try {
    const stat = fs.statSync(full);
    if (!stat.isFile() || stat.size === 0) return { present: false, bytes: null, sha256: null };
    let hash = hashCache.get(full);
    if (!hash || hash.size !== stat.size || hash.mtimeMs !== stat.mtimeMs) {
      hash = { size: stat.size, mtimeMs: stat.mtimeMs, sha256: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex') };
      hashCache.set(full, hash);
    }
    return { present: true, bytes: stat.size, sha256: hash.sha256 };
  } catch {
    return { present: false, bytes: null, sha256: null };
  }
}

/** The full model catalogue, with real file checks. */
export function languageCatalogue(): LanguageModelStatus[] {
  const dir = tessdataDir();
  return OCR_LANGUAGES.map((code) => {
    const model = MODELS[code];
    const info = fileInfo(dir, model.file);
    return {
      code,
      label: LANGUAGE_LABELS[code],
      script: model.script,
      tesseractModel: Boolean(model.file),
      modelFile: model.file,
      filePresent: info.present,
      fileBytes: info.bytes,
      sha256: info.sha256,
      availableForOcr: Boolean(model.file) && info.present,
      note: model.note,
    };
  });
}

/** Language codes the engine can actually run right now. */
export function availableOcrLanguages(): OcrLanguage[] {
  return languageCatalogue()
    .filter((model) => model.availableForOcr)
    .map((model) => model.code);
}

/** Language codes the engine can only detect, never read. */
export function detectionOnlyLanguages(): OcrLanguage[] {
  return languageCatalogue()
    .filter((model) => !model.availableForOcr)
    .map((model) => model.code);
}

function tesseractModuleVersion(): string | null {
  try {
    const pkgPath = path.join(process.cwd(), 'node_modules', 'tesseract.js', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

let engineAvailable: boolean | null = null;

async function enginePresent(): Promise<boolean> {
  if (engineAvailable !== null) return engineAvailable;
  try {
    const specifier = 'tesseract.js';
    const mod: any = await import(specifier);
    engineAvailable = typeof (mod.default ?? mod)?.createWorker === 'function';
  } catch {
    engineAvailable = false;
  }
  return engineAvailable;
}

export interface EngineStatus {
  engine: {
    name: string;
    implementation: string;
    version: string | null;
    available: boolean;
    external: boolean;
    note: string;
  };
  tessdata: { directory: string; exists: boolean; fileCount: number };
  models: LanguageModelStatus[];
  ocrLanguages: OcrLanguage[];
  detectionOnly: OcrLanguage[];
  pdfRenderer: boolean;
  limits: { timeoutMs: number; pdfRenderScale: number };
  checkedAt: string;
}

/** Live engine status. Safe to expose to administrators; no secret is read. */
export async function engineStatus(): Promise<EngineStatus> {
  let fileCount = 0;
  const dir = tessdataDir();
  let exists = false;
  try {
    exists = fs.statSync(dir).isDirectory();
    fileCount = fs.readdirSync(dir).filter((name) => name.endsWith('.traineddata')).length;
  } catch {
    exists = false;
  }
  const models = languageCatalogue();
  return {
    engine: {
      name: 'Tesseract',
      implementation: 'tesseract.js (WebAssembly, in-process worker)',
      version: tesseractModuleVersion(),
      available: await enginePresent(),
      external: false,
      note: 'Runs inside the Lumo server process. No file leaves the deployment when this engine is used.',
    },
    tessdata: { directory: dir, exists, fileCount },
    models,
    ocrLanguages: models.filter((model) => model.availableForOcr).map((model) => model.code),
    detectionOnly: models.filter((model) => !model.availableForOcr).map((model) => model.code),
    pdfRenderer: await canRenderPdf(),
    limits: {
      timeoutMs: Number(process.env.OCR_TIMEOUT_MS ?? 120_000),
      pdfRenderScale: pdfRenderScale(),
    },
    checkedAt: new Date().toISOString(),
  };
}

/** Short label for logs and audit events, e.g. "tesseract 7.0.0 (amh+eng+tir)". */
export async function engineSummary(): Promise<string> {
  const status = await engineStatus();
  const version = status.engine.version ? ` ${status.engine.version}` : '';
  return `tesseract${version} (${status.ocrLanguages.join('+') || 'no models'})`;
}
