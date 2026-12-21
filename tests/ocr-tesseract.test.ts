/**
 * Real Tesseract recognition test for Lumo document intelligence.
 *
 * This script does not mock OCR. It renders printed Amharic, Tigrinya and
 * English pages with a real Ethiopic font, runs them through the same
 * TesseractProvider the server uses, and reports the measured result.
 *
 * Run: npx tsx tests/ocr-tesseract.test.ts
 * The Ethiopic font (Noto Sans Ethiopic, SIL OFL) is downloaded once into
 * /tmp/lumo-ocr/fonts when it is not present.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { GlobalFonts, createCanvas, loadImage } from '@napi-rs/canvas';
import { TesseractProvider } from '../server/services/ocr/providers/tesseract.js';
import { engineStatus, languageCatalogue } from '../server/services/ocr/engine.js';
import { detectLanguage } from '../server/services/ocr/languages.js';
import { OcrProviderError, type OcrLanguage } from '../server/services/ocr/types.js';

const FONT_URL = 'https://raw.githubusercontent.com/googlefonts/noto-fonts/main/hinted/ttf/NotoSansEthiopic/NotoSansEthiopic-Regular.ttf';
const LATIN_FONT_URL = 'https://raw.githubusercontent.com/googlefonts/noto-fonts/main/hinted/ttf/NotoSans/NotoSans-Regular.ttf';
const OUT_DIR = process.env.OCR_TEST_DIR ?? '/tmp/lumo-ocr';
const FONT_PATH = path.join(OUT_DIR, 'fonts', 'NotoSansEthiopic-Regular.ttf');
const LATIN_FONT_PATH = path.join(OUT_DIR, 'fonts', 'NotoSans-Regular.ttf');
const ETHIOPIC = /[\u1200-\u137F\u1380-\u139F\u2D80-\u2DDF\uAB00-\uAB2F]/;

const ENGLISH = [
  'LUMO INVOICE 2026',
  'Customer: Abebe Bekele',
  'Invoice No: INV-2026-0042',
  'Date: 14 December 2026',
  'Subtotal: 10,800.00 ETB',
  'Tax: 1,650.00 ETB',
  'Total: 12,450.00 ETB',
  'Thank you for your business',
].join('\n');

const AMHARIC = [
  'የኢንቨስትመንት ደረሰኝ',
  'ስም፡ አበበ በቀለ',
  'ቀን፡ 14 ታህሳስ 2026',
  'ጠቅላላ ዋጋ፡ 12,450 ብር',
  'ታክስ፡ 1,650 ብር',
  'አመሰግናለሁ',
].join('\n');

const TIGRINYA = [
  'ናይ ግዢ ደረሰኝ',
  'ስም፡ ተስፋይ ገብረ',
  'መዓልቲ፡ 14 ታሕሳስ 2026',
  'ጠቕላላ ዋጋ፡ 12,450 ብር',
  'ታክስ፡ 1,650 ብር',
  'ኣመስግነካ',
].join('\n');

const MIXED = ['የደረሰኝ ቁጥር / Invoice No: INV-2026-0042', 'ስም / Customer: አበበ በቀለ', 'Total: 12,450.00 ETB', 'አመሰግናለሁ / Thank you'].join('\n');

interface CaseResult {
  name: string;
  languages: OcrLanguage[];
  file: string;
  bytes: number;
  width: number | null;
  height: number | null;
  pages: number;
  durationMs: number;
  confidence: number | null;
  charAccuracy: number | null;
  detectedScript: string | null;
  detectedLanguage: string | null;
  expectedError?: string;
  text: string;
  warnings: string[];
  note?: string;
}

function download(url: string, target: string) {
  if (fs.existsSync(target)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    execFileSync('curl', ['-fsSL', url, '-o', target], { stdio: 'inherit' });
  } catch {
    throw new Error(`Could not download the test font. Place it at ${target}.`);
  }
}

function ensureFonts() {
  download(FONT_URL, FONT_PATH);
  download(LATIN_FONT_URL, LATIN_FONT_PATH);
}

function renderPage(
  lines: string[],
  options: { width?: number; fontPx?: number; background?: string; color?: string; rotate?: number; format?: 'png' | 'jpeg'; quality?: number; noise?: number } = {},
): Buffer {
  const width = options.width ?? 1600;
  const fontPx = options.fontPx ?? 46;
  const lineHeight = Math.round(fontPx * 1.65);
  const height = Math.max(400, Math.round(lines.length * lineHeight + fontPx * 3));
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = options.background ?? '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = options.color ?? '#111111';
  ctx.textBaseline = 'top';
  // Noto Sans Ethiopic has no Latin glyphs, so each line is drawn as runs with
  // the font that has the glyphs. This is what a real mixed document does.
  lines.forEach((line, index) => {
    let x = Math.round(fontPx * 0.9);
    const y = Math.round(fontPx * 1.2 + index * lineHeight);
    const runs: { text: string; ethiopic: boolean }[] = [];
    for (const char of line) {
      const ethiopic = ETHIOPIC.test(char);
      const last = runs[runs.length - 1];
      if (last && last.ethiopic === ethiopic) last.text += char;
      else runs.push({ text: char, ethiopic });
    }
    for (const run of runs) {
      ctx.font = `${fontPx}px ${run.ethiopic ? 'NotoEthiopic' : 'NotoLatin'}`;
      ctx.fillText(run.text, x, y);
      x += ctx.measureText(run.text).width;
    }
  });
  // Simulated scanner noise, applied to the rendered pixels before encoding.
  if (options.noise) {
    const frame = ctx.getImageData(0, 0, width, height);
    const data = frame.data;
    let seed = 1234567;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let index = 0; index < data.length; index += 4) {
      const delta = (random() - 0.5) * 2 * options.noise;
      for (let channel = 0; channel < 3; channel += 1) {
        data[index + channel] = Math.max(0, Math.min(255, data[index + channel]! + delta));
      }
    }
    ctx.putImageData(frame, 0, 0);
  }
  if (!options.rotate) {
    return options.format === 'jpeg' ? canvas.toBuffer('image/jpeg', options.quality ?? 90) : canvas.toBuffer('image/png');
  }
  const radians = (options.rotate * Math.PI) / 180;
  // Rotated bounding box, so no part of the page is clipped.
  const rotatedWidth = Math.round(Math.abs(width * Math.cos(radians)) + Math.abs(height * Math.sin(radians)));
  const rotatedHeight = Math.round(Math.abs(width * Math.sin(radians)) + Math.abs(height * Math.cos(radians)));
  const rotated = createCanvas(rotatedWidth, rotatedHeight);
  const rctx = rotated.getContext('2d');
  rctx.fillStyle = options.background ?? '#ffffff';
  rctx.fillRect(0, 0, rotatedWidth, rotatedHeight);
  rctx.translate(rotatedWidth / 2, rotatedHeight / 2);
  rctx.rotate(radians);
  rctx.drawImage(canvas, -width / 2, -height / 2);
  return options.format === 'jpeg' ? rotated.toBuffer('image/jpeg', options.quality ?? 90) : rotated.toBuffer('image/png');
}

/** Minimal multi-page PDF with one JPEG per page. Keeps the real page order. */
function buildPdf(pages: { image: Buffer; width: number; height: number }[]): Buffer {
  const objects: string[] = [];
  const add = (body: string) => {
    objects.push(body);
    return objects.length;
  };
  const catalog = add('');
  const pagesObj = add('');
  const pageIds: number[] = [];
  const contentIds: number[] = [];
  const imageIds: number[] = [];
  for (const page of pages) {
    imageIds.push(add(''));
    contentIds.push(add(''));
    pageIds.push(add(''));
  }
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objects[pagesObj - 1] = `<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>`;
  pages.forEach((page, index) => {
    const imageId = imageIds[index]!;
    const contentId = contentIds[index]!;
    const content = `q ${page.width} 0 0 ${page.height} 0 0 cm /Im0 Do Q`;
    objects[contentId - 1] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
    objects[pageIds[index]! - 1] =
      `<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${page.width} ${page.height}] ` +
      `/Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`;
  });

  const chunks: Buffer[] = [];
  const offsets: number[] = [];
  let length = 0;
  const push = (value: string | Buffer) => {
    const buffer = typeof value === 'string' ? Buffer.from(value, 'latin1') : value;
    chunks.push(buffer);
    length += buffer.length;
  };
  push('%PDF-1.4\n');
  const binaryObjects = new Map<number, Buffer>();
  pages.forEach((page, index) => {
    binaryObjects.set(imageIds[index]!, Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.image.length} >>\nstream\n`,
        'latin1',
      ),
      page.image,
      Buffer.from('\nendstream', 'latin1'),
    ]));
  });
  objects.forEach((body, index) => {
    const id = index + 1;
    if (body === '') return;
    offsets[id] = length;
    push(`${id} 0 obj\n${body}\nendobj\n`);
  });
  // Binary image objects are written after the text objects but offsets are
  // patched in the xref table below, so order is not important.
  for (const [id, body] of binaryObjects) {
    offsets[id] = length;
    push(`${id} 0 obj\n`);
    push(body);
    push('\nendobj\n');
  }
  const xrefStart = length;
  const count = objects.length + 1;
  let xref = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let id = 1; id < count; id += 1) {
    xref += `${String(offsets[id] ?? 0).padStart(10, '0')} 00000 n \n`;
  }
  push(xref);
  push(`trailer\n<< /Size ${count} /Root ${catalog} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

function normalise(text: string): string {
  return text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Character-level similarity: 1 - editDistance / length. */
function charAccuracy(expected: string, actual: string): number {
  const a = [...normalise(expected)];
  const b = [...normalise(actual)];
  if (!a.length) return 0;
  const previous = new Array<number>(b.length + 1);
  const current = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) previous[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
    }
    for (let j = 0; j <= b.length; j += 1) previous[j] = current[j]!;
  }
  const distance = previous[b.length]!;
  return Math.max(0, 1 - distance / a.length);
}

function imageSize(buffer: Buffer): { width: number | null; height: number | null } {
  // PNG header
  if (buffer.subarray(1, 4).toString('latin1') === 'PNG') {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  return { width: null, height: null };
}

async function main() {
  ensureFonts();
  GlobalFonts.registerFromPath(FONT_PATH, 'NotoEthiopic');
  GlobalFonts.registerFromPath(LATIN_FONT_PATH, 'NotoLatin');
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const provider = new TesseractProvider();
  const capabilities = await provider.capabilities();
  const status = await engineStatus();
  console.log('Engine:', status.engine.implementation, status.engine.version ?? '(version unknown)');
  console.log('Available for OCR:', status.ocrLanguages.join(', ') || 'none');
  console.log('Detection only:', status.detectionOnly.join(', ') || 'none');
  console.log('Tessdata:', status.tessdata.directory, `(${status.tessdata.fileCount} files)`);
  console.log('PDF renderer:', status.pdfRenderer ? 'yes' : 'no');
  console.log('Provider capabilities:', JSON.stringify({ languages: capabilities.languages, formats: capabilities.formats }));

  const results: CaseResult[] = [];

  const runImage = async (options: {
    name: string;
    lines: string[];
    languages: OcrLanguage[];
    expected: string;
    width?: number;
    fontPx?: number;
    rotate?: number;
    format?: 'png' | 'jpeg';
    quality?: number;
    noise?: number;
    expectEmpty?: boolean;
    note?: string;
  }) => {
    const buffer = renderPage(options.lines, {
      width: options.width,
      fontPx: options.fontPx,
      rotate: options.rotate,
      format: options.format,
      quality: options.quality,
      noise: options.noise,
    });
    const file = path.join(OUT_DIR, `${options.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.${options.format === 'jpeg' ? 'jpg' : 'png'}`);
    fs.writeFileSync(file, buffer);
    const size = imageSize(buffer);
    const started = Date.now();
    try {
      const result = await provider.recognize({
        orgId: 'test',
        buffer,
        mimeType: options.format === 'jpeg' ? 'image/jpeg' : 'image/png',
        filename: path.basename(file),
        languages: options.languages,
        maxPages: 1,
      });
      const page = result.pages[0]!;
      const detection = detectLanguage(page.text);
      results.push({
        name: options.name,
        languages: options.languages,
        file,
        bytes: buffer.length,
        width: size.width ?? page.width ?? null,
        height: size.height ?? page.height ?? null,
        pages: result.pages.length,
        durationMs: Date.now() - started,
        confidence: page.confidence ?? null,
        charAccuracy: options.expectEmpty ? (page.text.trim() ? 0 : 1) : charAccuracy(options.expected, page.text),
        detectedScript: detection.script,
        detectedLanguage: detection.language,
        text: page.text,
        warnings: result.warnings,
        note: options.note,
      });
      console.log(`✓ ${options.name}: ${Math.round((results.at(-1)!.charAccuracy ?? 0) * 100)}% chars, ${page.confidence ?? '?'}% engine confidence, ${Date.now() - started}ms`);
    } catch (error) {
      results.push({
        name: options.name,
        languages: options.languages,
        file,
        bytes: buffer.length,
        width: size.width,
        height: size.height,
        pages: 0,
        durationMs: Date.now() - started,
        confidence: null,
        charAccuracy: null,
        detectedScript: null,
        detectedLanguage: null,
        expectedError: (error as Error).message,
        text: '',
        warnings: [],
        note: options.note,
      });
      console.log(`✗ ${options.name}: ${(error as Error).message}`);
    }
  };

  // 1. Clear printed English
  await runImage({ name: 'clear-english', lines: ENGLISH.split('\n'), languages: ['eng'], expected: ENGLISH, fontPx: 46 });

  // 2. Clear printed Amharic
  await runImage({ name: 'clear-amharic', lines: AMHARIC.split('\n'), languages: ['amh'], expected: AMHARIC, fontPx: 48 });

  // 3. Clear printed Tigrinya
  await runImage({ name: 'clear-tigrinya', lines: TIGRINYA.split('\n'), languages: ['tir'], expected: TIGRINYA, fontPx: 48 });

  // 4. Low-resolution Amharic photo-like JPEG
  await runImage({
    name: 'low-resolution-amharic',
    lines: AMHARIC.split('\n').slice(0, 4),
    languages: ['amh'],
    expected: AMHARIC.split('\n').slice(0, 4).join('\n'),
    width: 640,
    fontPx: 26,
    format: 'jpeg',
    quality: 45,
    note: '640 px wide, JPEG quality 45',
  });

  // 5. Noisy, skewed, low-quality scan of an Amharic page
  await runImage({
    name: 'scanned-noisy-amharic',
    lines: AMHARIC.split('\n'),
    languages: ['amh'],
    expected: AMHARIC,
    width: 1100,
    fontPx: 34,
    format: 'jpeg',
    quality: 70,
    rotate: 1.5,
    noise: 20,
    note: '1100 px wide, JPEG quality 70, ±20 luminance noise, 1.5° skew',
  });

  // 6. Rotated English document
  await runImage({
    name: 'rotated-english-90',
    lines: ['LUMO RECEIPT', 'Customer: Abebe Bekele', 'Total: 12,450.00 ETB'],
    languages: ['eng'],
    expected: 'LUMO RECEIPT Customer: Abebe Bekele Total: 12,450.00 ETB',
    rotate: 90,
    note: 'Rendered then rotated 90 degrees, without deskew or rotation correction',
  });

  // 6. Mixed Amharic + English page
  await runImage({
    name: 'mixed-amharic-english',
    lines: MIXED.split('\n'),
    languages: ['amh', 'eng'],
    expected: MIXED,
    fontPx: 44,
  });

  // 7. Empty (blank) page
  await runImage({
    name: 'empty-blank',
    lines: [],
    languages: ['eng'],
    expected: '',
    expectEmpty: true,
  });

  // 8. Large A4 at 300 DPI in Amharic
  const largeLines = [...AMHARIC.split('\n'), '', ...AMHARIC.split('\n'), '', ...AMHARIC.split('\n')];
  await runImage({
    name: 'large-a4-300dpi-amharic',
    lines: largeLines,
    languages: ['amh'],
    expected: largeLines.join('\n'),
    width: 2480,
    fontPx: 64,
    note: '2480 px wide A4 at 300 DPI',
  });

  // 9. Multi-page PDF: page 1 Amharic, page 2 English
  {
    const amharicImage = renderPage(AMHARIC.split('\n'), { width: 1600, fontPx: 48, format: 'jpeg', quality: 92 });
    const englishImage = renderPage(ENGLISH.split('\n'), { width: 1600, fontPx: 46, format: 'jpeg', quality: 92 });
    const amharicCanvasSize = await loadImage(amharicImage);
    const englishCanvasSize = await loadImage(englishImage);
    const pdf = buildPdf([
      { image: amharicImage, width: amharicCanvasSize.width, height: amharicCanvasSize.height },
      { image: englishImage, width: englishCanvasSize.width, height: englishCanvasSize.height },
    ]);
    const file = path.join(OUT_DIR, 'multipage-amharic-english.pdf');
    fs.writeFileSync(file, pdf);
    const started = Date.now();
    const result = await provider.recognize({
      orgId: 'test',
      buffer: pdf,
      mimeType: 'application/pdf',
      filename: 'multipage-amharic-english.pdf',
      languages: ['amh', 'eng'],
      maxPages: 5,
    });
    const pageOne = result.pages.find((page) => page.pageNumber === 1)?.text ?? '';
    const pageTwo = result.pages.find((page) => page.pageNumber === 2)?.text ?? '';
    const accuracy = (charAccuracy(AMHARIC, pageOne) + charAccuracy(ENGLISH, pageTwo)) / 2;
    results.push({
      name: 'multipage-pdf-2-pages',
      languages: ['amh', 'eng'],
      file,
      bytes: pdf.length,
      width: amharicCanvasSize.width,
      height: amharicCanvasSize.height,
      pages: result.pages.length,
      durationMs: Date.now() - started,
      confidence: result.pages[0]?.confidence ?? null,
      charAccuracy: accuracy,
      detectedScript: detectLanguage(result.text).script,
      detectedLanguage: detectLanguage(result.text).language,
      text: result.pages.map((page) => `--- page ${page.pageNumber} ---\n${page.text}`).join('\n'),
      warnings: result.warnings,
      note: 'Page 1 Amharic, page 2 English. Page numbers come from the rendered PDF pages.',
    });
    console.log(`✓ multipage-pdf-2-pages: ${Math.round(accuracy * 100)}% chars, pages=${result.pages.length}, ${Date.now() - started}ms`);
  }

  // 10. Unsupported language: Afaan Oromoo must be refused, never faked
  {
    const buffer = renderPage(['Afaan Oromoo test', 'Maqaa: Abebe Bekele', 'Guyyaa: 14 Muddee 2026'], { width: 1200, fontPx: 42 });
    const file = path.join(OUT_DIR, 'orm-refused.png');
    fs.writeFileSync(file, buffer);
    const started = Date.now();
    try {
      await provider.recognize({
        orgId: 'test',
        buffer,
        mimeType: 'image/png',
        filename: 'orm-refused.png',
        languages: ['orm'],
        maxPages: 1,
      });
      results.push({
        name: 'unsupported-orm',
        languages: ['orm'],
        file,
        bytes: buffer.length,
        width: null,
        height: null,
        pages: 0,
        durationMs: Date.now() - started,
        confidence: null,
        charAccuracy: null,
        detectedScript: null,
        detectedLanguage: null,
        text: '',
        warnings: [],
        note: 'FAILURE: orm was accepted, which must not happen',
      });
      console.log('✗ unsupported-orm: orm was accepted');
    } catch (error) {
      const code = error instanceof OcrProviderError ? error.code : 'NOT_AN_OCR_ERROR';
      results.push({
        name: 'unsupported-orm',
        languages: ['orm'],
        file,
        bytes: buffer.length,
        width: null,
        height: null,
        pages: 0,
        durationMs: Date.now() - started,
        confidence: null,
        charAccuracy: null,
        detectedScript: null,
        detectedLanguage: null,
        expectedError: `${code}: ${(error as Error).message}`,
        text: '',
        warnings: [],
        note: 'Expected refusal: no orm traineddata exists',
      });
      console.log(`✓ unsupported-orm refused: ${(error as Error).message}`);
    }
  }

  const summary = {
    engine: status,
    capabilities,
    caseCount: results.length,
    results,
    ranAt: new Date().toISOString(),
    platform: { node: process.version, platform: process.platform, arch: process.arch },
  };
  fs.writeFileSync(path.join(OUT_DIR, 'results.json'), JSON.stringify(summary, null, 2));

  const table = [
    '| Case | Languages | Pages | Accuracy | Confidence | Time |',
    '| --- | --- | --- | --- | --- | --- |',
    ...results.map((result) =>
      `| ${result.name} | ${result.languages.join('+')} | ${result.pages} | ${
        result.charAccuracy === null ? (result.expectedError ? 'refused' : '—') : `${(result.charAccuracy * 100).toFixed(1)}%`
      } | ${result.confidence === null ? '—' : `${(result.confidence * 100).toFixed(0)}%`} | ${result.durationMs} ms |`,
    ),
  ].join('\n');
  fs.writeFileSync(path.join(OUT_DIR, 'results.md'), `${table}\n`);
  console.log('\n' + table);
  console.log(`\nResults written to ${path.join(OUT_DIR, 'results.json')}`);
}

main().catch((error) => {
  console.error('OCR test failed:', error);
  process.exit(1);
});
