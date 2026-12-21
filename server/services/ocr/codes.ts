/**
 * Real QR code and barcode decoding.
 *
 * Decoding is done locally with ZXing (@zxing/library); images are decoded to
 * luminance with the bundled @napi-rs/canvas dependency. Nothing is sent to an
 * external service. Scanned PDFs are rendered page by page and each page image
 * is decoded, so a QR code inside a scanned PDF is found as well.
 *
 * Decoded payloads are untrusted data. This module never opens a URL, follows a
 * redirect, or executes anything from a code; it only reports what was found and
 * classifies the payload type for display.
 */
import zxing from '@zxing/library';
import type { DecodeHintType as DecodeHintTypeType } from '@zxing/library';
import { renderPdfPages, isPdfBuffer } from './render.js';

// Node 22 cannot detect the named exports of the CommonJS @zxing/library build,
// so read them from the default export at runtime.
const {
  BarcodeFormat,
  BinaryBitmap,
  DecodeHintType,
  HybridBinarizer,
  MultiFormatReader,
  RGBLuminanceSource,
} = zxing;

export interface DecodedCode {
  /** QR Code, EAN-13, Code 128 and so on, as reported by the decoder. */
  format: string;
  /** Decoded payload exactly as stored in the code. */
  text: string;
  /** Page number for PDFs; 1 for single images. */
  pageNumber: number;
  /** Payload category, used for safe display. Never executed. */
  kind: 'url' | 'email' | 'phone' | 'sms' | 'geo' | 'wifi' | 'vcard' | 'payment' | 'text';
  /** Decoder-reported corner points when the reader provides them. */
  points?: { x: number; y: number }[];
}

export interface CodeScanResult {
  codes: DecodedCode[];
  warnings: string[];
  scannedPages: number;
}

const CODE_FORMATS = [
  BarcodeFormat.QR_CODE,
  BarcodeFormat.DATA_MATRIX,
  BarcodeFormat.PDF_417,
  BarcodeFormat.AZTEC,
  BarcodeFormat.EAN_13,
  BarcodeFormat.EAN_8,
  BarcodeFormat.UPC_A,
  BarcodeFormat.UPC_E,
  BarcodeFormat.CODE_128,
  BarcodeFormat.CODE_39,
  BarcodeFormat.CODE_93,
  BarcodeFormat.ITF,
  BarcodeFormat.CODABAR,
];

export const QR_FORMATS = new Set(['QR_CODE', 'DATA_MATRIX', 'PDF_417', 'AZTEC', 'MICRO_QR_CODE']);
export const LINEAR_FORMATS = new Set(['EAN_13', 'EAN_8', 'UPC_A', 'UPC_E', 'CODE_128', 'CODE_39', 'CODE_93', 'ITF', 'CODABAR']);

/** Classifies a decoded payload for safe display. The payload is not executed. */
export function classifyPayload(text: string): DecodedCode['kind'] {
  const value = text.trim();
  if (/^https?:\/\//i.test(value)) return 'url';
  if (/^mailto:/i.test(value) || /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(value)) return 'email';
  if (/^tel:/i.test(value) || /^\+?[0-9][0-9\s\-()]{6,}$/.test(value)) return 'phone';
  if (/^sms(to)?:/i.test(value)) return 'sms';
  if (/^geo:/i.test(value)) return 'geo';
  if (/^WIFI:/i.test(value)) return 'wifi';
  if (/BEGIN:VCARD/i.test(value)) return 'vcard';
  // Payment-style URIs used by common wallets; reported as text and never opened.
  if (/^(ethereum|bitcoin|bitcoincash|litecoin|dogecoin|upi|telebirr|chapa):/i.test(value)) return 'payment';
  return 'text';
}

function luminanceFromImageData(data: Uint8ClampedArray): Uint8ClampedArray {
  const out = new Uint8ClampedArray(data.length / 4);
  for (let i = 0, j = 0; i < data.length; i += 4, j += 1) {
    // Green-weighted luminance, the same weighting the ZXing port uses.
    out[j] = (data[i]! * 77 + data[i + 1]! * 150 + data[i + 2]! * 29) >> 8;
  }
  return out;
}

function decodeLuminance(luminance: Uint8ClampedArray, width: number, height: number): { format: string; text: string; points?: { x: number; y: number }[] } | null {
  if (width < 20 || height < 20) return null;
  const hints = new Map<DecodeHintTypeType, unknown>();
  hints.set(DecodeHintType.POSSIBLE_FORMATS, CODE_FORMATS);
  hints.set(DecodeHintType.TRY_HARDER, true);
  const reader = new MultiFormatReader();
  const source = new RGBLuminanceSource(luminance, width, height);
  const bitmap = new BinaryBitmap(new HybridBinarizer(source));
  // ZXing prints a stack trace through console.warn for every reader that does
  // not recognise the image; a failed decode is normal, not a warning.
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const result = reader.decode(bitmap, hints);
    const format = BarcodeFormat[result.getBarcodeFormat()] ?? 'UNKNOWN';
    const points = result.getResultPoints?.()?.map((point: any) => ({ x: Math.round(point.getX()), y: Math.round(point.getY()) }));
    return { format, text: result.getText(), points: points?.length ? points : undefined };
  } catch {
    return null;
  } finally {
    console.warn = originalWarn;
  }
}

async function imageCandidates(buffer: Buffer): Promise<{ luminance: Uint8ClampedArray; width: number; height: number }[]> {
  const { loadImage, createCanvas } = await import('@napi-rs/canvas');
  const image = await loadImage(buffer);
  const base = createCanvas(image.width, image.height);
  base.getContext('2d').drawImage(image, 0, 0);
  const candidates: { luminance: Uint8ClampedArray; width: number; height: number }[] = [];
  for (const angle of [0, 90, 180, 270]) {
    const rotated = angle === 0 ? base : rotateCanvas(createCanvas, base, angle);
    const context = rotated.getContext('2d');
    const { data } = context.getImageData(0, 0, rotated.width, rotated.height);
    candidates.push({ luminance: luminanceFromImageData(data), width: rotated.width, height: rotated.height });
  }
  // 1D readers need a quiet zone. A tightly cropped barcode photograph or a
  // barcode image without margins gets a white border before a second attempt.
  const pad = Math.max(32, Math.round(Math.min(image.width, image.height) * 0.08));
  const padded = createCanvas(image.width + pad * 2, image.height + pad * 2);
  const paddedContext = padded.getContext('2d');
  paddedContext.fillStyle = '#ffffff';
  paddedContext.fillRect(0, 0, padded.width, padded.height);
  paddedContext.drawImage(image, pad, pad);
  const paddedData = paddedContext.getImageData(0, 0, padded.width, padded.height);
  candidates.push({ luminance: luminanceFromImageData(paddedData.data), width: padded.width, height: padded.height });
  return candidates;
}

function rotateCanvas(createCanvas: (width: number, height: number) => any, canvas: any, angle: number): any {
  const swapped = angle === 90 || angle === 270;
  const out = createCanvas(swapped ? canvas.height : canvas.width, swapped ? canvas.width : canvas.height);
  const context = out.getContext('2d');
  context.translate(out.width / 2, out.height / 2);
  context.rotate((angle * Math.PI) / 180);
  context.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
  return out;
}

function invertLuminance(luminance: Uint8ClampedArray): Uint8ClampedArray {
  const out = new Uint8ClampedArray(luminance.length);
  for (let index = 0; index < luminance.length; index += 1) out[index] = 255 - luminance[index]!;
  return out;
}

/** Scans one image, including rotations, inverted colours and image tiles. */
export async function decodeImageCodes(buffer: Buffer, pageNumber = 1): Promise<{ codes: DecodedCode[]; warnings: string[] }> {
  const warnings: string[] = [];
  const found = new Map<string, DecodedCode>();
  const collect = (result: { format: string; text: string; points?: { x: number; y: number }[] } | null) => {
    if (!result || !result.text) return;
    const key = `${result.format}:${result.text}`;
    if (found.has(key)) return;
    found.set(key, {
      format: result.format,
      text: result.text.slice(0, 4000),
      pageNumber,
      kind: classifyPayload(result.text),
      points: result.points,
    });
  };

  let candidates: { luminance: Uint8ClampedArray; width: number; height: number }[] = [];
  try {
    candidates = await imageCandidates(buffer);
  } catch (error) {
    warnings.push(`The image could not be decoded for QR or barcode content: ${(error as Error).message}`);
    return { codes: [], warnings };
  }

  for (const candidate of candidates) {
    collect(decodeLuminance(candidate.luminance, candidate.width, candidate.height));
    // White-on-black codes are valid; try the inverted luminance as well.
    collect(decodeLuminance(invertLuminance(candidate.luminance), candidate.width, candidate.height));
  }

  // Multiple codes in one photo: the full frame usually returns only one
  // symbol, so overlapping tiles are always scanned as well. Results are
  // deduplicated by format and payload.
  if (candidates.length) {
    const base = candidates[0]!;
    if (base.width >= 240 && base.height >= 240) {
      for (const [columns, rows] of [
        [2, 2],
        [3, 3],
      ] as const) {
        for (let row = 0; row < rows; row += 1) {
          for (let column = 0; column < columns; column += 1) {
            const tile = cropLuminance(base.luminance, base.width, base.height, column, row, columns, rows);
            collect(decodeLuminance(tile.luminance, tile.width, tile.height));
          }
        }
      }
    }
  }

  return { codes: [...found.values()], warnings };
}

function cropLuminance(
  luminance: Uint8ClampedArray,
  width: number,
  height: number,
  column: number,
  row: number,
  columns: number,
  rows: number,
): { luminance: Uint8ClampedArray; width: number; height: number } {
  // 10% overlap keeps a code on a tile boundary readable.
  const tileWidth = Math.floor(width / columns);
  const tileHeight = Math.floor(height / rows);
  const overlapX = Math.floor(tileWidth * 0.1);
  const overlapY = Math.floor(tileHeight * 0.1);
  const left = Math.max(0, column * tileWidth - overlapX);
  const top = Math.max(0, row * tileHeight - overlapY);
  const right = Math.min(width, left + tileWidth + overlapX * 2);
  const bottom = Math.min(height, top + tileHeight + overlapY * 2);
  const out = new Uint8ClampedArray((right - left) * (bottom - top));
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      out[(y - top) * (right - left) + (x - left)] = luminance[y * width + x]!;
    }
  }
  return { luminance: out, width: right - left, height: bottom - top };
}

export function mergeCodeResults(results: { codes: DecodedCode[]; warnings: string[] }[]): CodeScanResult {
  const codes = new Map<string, DecodedCode>();
  const warnings = new Set<string>();
  for (const result of results) {
    for (const code of result.codes) codes.set(`${code.pageNumber}:${code.format}:${code.text}`, code);
    for (const warning of result.warnings) warnings.add(warning);
  }
  return { codes: [...codes.values()], warnings: [...warnings], scannedPages: results.length };
}

/** Decodes QR and barcode content from an image or a PDF (page by page). */
export async function decodeCodes(
  buffer: Buffer,
  options: { mimeType?: string | null; filename?: string | null; maxPages?: number } = {},
): Promise<CodeScanResult> {
  const isPdf = (options.mimeType ?? '').toLowerCase().includes('pdf') || /\.pdf$/i.test(options.filename ?? '') || isPdfBuffer(buffer);
  if (!isPdf) {
    const result = await decodeImageCodes(buffer, 1);
    return { ...mergeCodeResults([result]), scannedPages: 1 };
  }
  const rendered = await renderPdfPages(buffer, { maxPages: Math.max(1, Math.min(options.maxPages ?? 20, 50)) });
  const results = [];
  const warnings: string[] = [];
  for (const page of rendered.pages) {
    const result = await decodeImageCodes(page.image, page.pageNumber);
    results.push(result);
    warnings.push(...result.warnings);
  }
  const merged = mergeCodeResults(results);
  if (rendered.totalPages > rendered.pages.length) {
    merged.warnings.push(`Only the first ${rendered.pages.length} of ${rendered.totalPages} pages were scanned for codes`);
  }
  merged.warnings.push(...warnings);
  return merged;
}

/** Short, human-readable summary that is safe to send to a model or Telegram. */
export function describeCodes(codes: DecodedCode[]): string {
  if (!codes.length) return '';
  return codes
    .map((code) => {
      const page = code.pageNumber > 1 ? ` (page ${code.pageNumber})` : '';
      const safety = code.kind === 'url' ? ' [link: show the destination before opening]' : '';
      return `- ${code.format}${page}: ${code.text}${safety}`;
    })
    .join('\n');
}
