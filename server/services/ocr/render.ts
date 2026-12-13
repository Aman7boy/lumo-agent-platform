import { OcrProviderError } from './types.js';

/**
 * Rasterises PDF pages so the self-hosted OCR engine can read scanned PDFs.
 *
 * PDF.js (through unpdf) draws each page with @napi-rs/canvas; the resulting
 * PNG is then handed to Tesseract. No external service or system binary such as
 * pdftoppm is involved, so a scanned PDF no longer needs an HTTP OCR endpoint.
 */

export interface RenderedPage {
  pageNumber: number;
  image: Buffer;
  mimeType: string;
}

export interface RenderedPdf {
  pages: RenderedPage[];
  totalPages: number;
}

/** Default 2× ≈ 144 DPI; Tesseract needs roughly 150–300 DPI to read body text. */
export function pdfRenderScale(): number {
  const raw = Number(process.env.OCR_PDF_RENDER_SCALE ?? 2);
  if (!Number.isFinite(raw)) return 2;
  return Math.min(4, Math.max(1, raw));
}

export function isPdfBuffer(buffer: Buffer): boolean {
  return buffer.subarray(0, 5).toString('latin1') === '%PDF-';
}

let canvasAvailable: boolean | null = null;

/** True when the native canvas dependency needed to draw PDF pages is installed. */
export async function canRenderPdf(): Promise<boolean> {
  if (canvasAvailable !== null) return canvasAvailable;
  try {
    await import('@napi-rs/canvas');
    canvasAvailable = true;
  } catch {
    canvasAvailable = false;
  }
  return canvasAvailable;
}

export async function renderPdfPages(
  buffer: Buffer,
  options: { maxPages: number; scale?: number },
): Promise<RenderedPdf> {
  let unpdf: typeof import('unpdf');
  try {
    unpdf = await import('unpdf');
  } catch (error) {
    throw new OcrProviderError(
      `PDF rendering is unavailable on this deployment: ${(error as Error).message}`,
      'OCR_PROVIDER_ERROR',
    );
  }

  let pdf: Awaited<ReturnType<typeof unpdf.getDocumentProxy>>;
  try {
    pdf = await unpdf.getDocumentProxy(new Uint8Array(buffer));
  } catch (error) {
    const message = (error as Error).message ?? '';
    if (/password|encrypt/i.test(message)) {
      throw new OcrProviderError('This PDF is password protected and cannot be rendered', 'OCR_PROVIDER_ERROR');
    }
    throw new OcrProviderError(`The PDF could not be opened for rendering: ${message}`, 'OCR_PROVIDER_ERROR');
  }

  const totalPages = Number(pdf.numPages) || 0;
  if (totalPages < 1) {
    throw new OcrProviderError('The PDF has no pages to render', 'OCR_PROVIDER_ERROR');
  }
  const lastPage = Math.min(Math.max(1, Math.floor(options.maxPages) || 1), totalPages);
  const scale = options.scale ?? pdfRenderScale();
  const pages: RenderedPage[] = [];
  for (let pageNumber = 1; pageNumber <= lastPage; pageNumber += 1) {
    try {
      const image = await unpdf.renderPageAsImage(pdf, pageNumber, {
        canvasImport: () => import('@napi-rs/canvas'),
        scale,
        format: 'png',
      });
      if (typeof image === 'string') {
        throw new Error('the renderer returned a data URL instead of image bytes');
      }
      pages.push({ pageNumber, image: Buffer.from(image), mimeType: 'image/png' });
    } catch (error) {
      throw new OcrProviderError(
        `PDF page ${pageNumber} could not be rendered: ${(error as Error).message}`,
        'OCR_PROVIDER_ERROR',
      );
    }
  }
  return { pages, totalPages };
}
