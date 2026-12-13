import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OcrProviderError, type OcrPageResult, type OcrProvider, type OcrProviderCapabilities, type OcrRecognitionInput, type OcrRecognitionResult, type OcrLanguage } from '../types.js';
import { canRenderPdf, isPdfBuffer, pdfRenderScale, renderPdfPages } from '../render.js';
import { preprocessForOcr } from '../preprocess.js';

const LANG_MAP: Record<OcrLanguage, string> = {
  eng: 'eng',
  amh: 'amh',
  orm: 'orm',
  tir: 'tir',
};

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Trained data is vendored with the app (server/assets/tessdata). Operators can
 * point TESSDATA_DIR elsewhere to install more languages; nothing is downloaded
 * at runtime.
 */
export function tessdataDir(): string {
  if (process.env.TESSDATA_DIR) return process.env.TESSDATA_DIR;
  const candidates = [
    path.join(process.cwd(), 'server', 'assets', 'tessdata'),
    path.join(here, '..', '..', '..', 'assets', 'tessdata'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0]!;
}

/** Only languages whose traineddata is present can be used or claimed. */
export function installedLanguages(): OcrLanguage[] {
  const dir = tessdataDir();
  return (Object.keys(LANG_MAP) as OcrLanguage[]).filter((language) =>
    fs.existsSync(path.join(dir, `${LANG_MAP[language]}.traineddata`)),
  );
}

let moduleAvailable: boolean | null = null;

async function loadTesseract(): Promise<any | null> {
  if (moduleAvailable === false) return null;
  try {
    // The specifier is held in a variable so the bundler and type checker treat
    // the dependency as optional; it is installed by default.
    const specifier = 'tesseract.js';
    const mod: any = await import(specifier);
    moduleAvailable = true;
    return mod.default ?? mod;
  } catch {
    moduleAvailable = false;
    return null;
  }
}

/**
 * Self-hosted Tesseract OCR through tesseract.js, using the traineddata that is
 * vendored on this deployment. A language without traineddata is reported as an
 * explicit provider error instead of being claimed as supported.
 *
 * Scanned PDFs are rasterised page by page with the bundled PDF renderer, so
 * they no longer need an external OCR endpoint: every page image is fed to
 * Tesseract and the per-page results keep their real page numbers.
 */
export class TesseractProvider implements OcrProvider {
  readonly id = 'tesseract';

  async capabilities(): Promise<OcrProviderCapabilities> {
    const languages = installedLanguages();
    const formats: OcrProviderCapabilities['formats'] = (await canRenderPdf()) ? ['image', 'pdf'] : ['image'];
    return {
      id: this.id,
      label: 'Tesseract (self-hosted)',
      external: false,
      languages,
      formats,
      configHint: languages.length
        ? `Uses the vendored traineddata in ${tessdataDir()}. Scanned PDFs are rendered locally at ${pdfRenderScale()}× and read page by page. Add more languages by placing .traineddata files there or in TESSDATA_DIR.`
        : 'No traineddata found. Place eng/amh/tir.traineddata in server/assets/tessdata or set TESSDATA_DIR.',
    };
  }

  async isAvailable(): Promise<boolean> {
    return (await loadTesseract()) !== null && installedLanguages().length > 0;
  }

  async recognize(input: OcrRecognitionInput): Promise<OcrRecognitionResult> {
    const tesseract = await loadTesseract();
    if (!tesseract) {
      throw new OcrProviderError('Tesseract is not installed on this deployment', 'OCR_PROVIDER_ERROR');
    }
    const installed = installedLanguages();
    const languages: OcrLanguage[] = input.languages.length ? input.languages : ['eng'];
    const unsupported = languages.filter((language) => !installed.includes(language));
    if (unsupported.length) {
      throw new OcrProviderError(
        `Tesseract has no traineddata for: ${unsupported.join(', ')}`,
        'LANGUAGE_UNSUPPORTED',
      );
    }
    const started = Date.now();
    const warnings: string[] = [];
    const images = await this.imagesFor(input, warnings);
    const langArg = languages.map((language) => LANG_MAP[language]).join('+');
    let worker: any;
    try {
      worker = await tesseract.createWorker(langArg, 1, {
        langPath: tessdataDir(),
        gzip: false,
        cachePath: process.env.TESSERACT_CACHE_DIR ?? path.join(process.cwd(), '.cache', 'tessdata'),
        logger: () => {},
      });
    } catch (error) {
      throw new OcrProviderError(
        `Tesseract could not load language data (${langArg}): ${(error as Error).message}`,
        'LANGUAGE_UNSUPPORTED',
      );
    }
    try {
      const pages: OcrPageResult[] = [];
      for (const item of images) {
        // Image quality analysis and lossless preprocessing (grayscale,
        // contrast stretch, upscaling of small photos). The original file is
        // unchanged; only this derived buffer goes to the engine.
        let image = item.image;
        try {
          const prepared = await preprocessForOcr(image);
          image = prepared.buffer;
          for (const warning of prepared.warnings) warnings.push(warning);
          if (prepared.applied.length) {
            warnings.push(`Page ${item.pageNumber} preprocessed: ${prepared.applied.join(', ')}`);
          }
        } catch {
          // Preprocessing is an optimisation; the raw image is still valid input.
        }
        const result = await worker.recognize(image);
        const data = result?.data ?? {};
        const text = String(data.text ?? '').trim();
        if (!text) {
          warnings.push(
            images.length > 1
              ? `OCR returned no text for page ${item.pageNumber}`
              : 'OCR returned no text for this image',
          );
        }
        pages.push({
          pageNumber: item.pageNumber,
          text,
          confidence: typeof data.confidence === 'number' ? Math.round(data.confidence) / 100 : null,
          width: data.width ?? null,
          height: data.height ?? null,
          blocks: Array.isArray(data.blocks) ? data.blocks : null,
          language: languages[0] ?? null,
        });
      }
      return {
        text: pages.map((page) => page.text).join('\n').trim(),
        pages,
        provider: this.id,
        durationMs: Date.now() - started,
        warnings,
      };
    } catch (error) {
      throw new OcrProviderError(`Tesseract failed: ${(error as Error).message}`, 'OCR_PROVIDER_ERROR');
    } finally {
      await worker?.terminate?.().catch?.(() => {});
    }
  }

  /**
   * One image per OCR pass: the input image itself, pre-rendered pages when the
   * caller supplied them, or every page of a PDF drawn locally.
   */
  private async imagesFor(
    input: OcrRecognitionInput,
    warnings: string[],
  ): Promise<{ pageNumber: number; image: Buffer }[]> {
    if (input.pages?.length) {
      return input.pages.map((page) => ({ pageNumber: page.pageNumber, image: page.image }));
    }
    const pdf = input.mimeType.toLowerCase().includes('pdf') || /\.pdf$/i.test(input.filename) || isPdfBuffer(input.buffer);
    if (!pdf) return [{ pageNumber: 1, image: input.buffer }];
    if (!(await canRenderPdf())) {
      throw new OcrProviderError(
        'Scanned PDFs need the @napi-rs/canvas renderer, which is not installed on this deployment',
        'UNSUPPORTED_FORMAT',
      );
    }
    const rendered = await renderPdfPages(input.buffer, { maxPages: input.maxPages });
    if (rendered.totalPages > rendered.pages.length) {
      warnings.push(`Only the first ${rendered.pages.length} of ${rendered.totalPages} pages were OCR'd`);
    }
    return rendered.pages.map((page) => ({ pageNumber: page.pageNumber, image: page.image }));
  }
}
