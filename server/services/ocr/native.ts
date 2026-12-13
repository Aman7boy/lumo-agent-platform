import crypto from 'node:crypto';
import { ApiError } from '../../lib/errors.js';

export type DocumentFormat = 'pdf' | 'docx' | 'xlsx' | 'csv' | 'text' | 'image' | 'tiff' | 'webp';

export interface NativePage {
  pageNumber: number;
  text: string;
  width?: number | null;
  height?: number | null;
  blocks?: unknown[] | null;
}

export interface NativeTable {
  pageNumber: number;
  headers: string[];
  rows: string[][];
}

export interface NativeHeading {
  pageNumber: number;
  level: number;
  text: string;
}

export interface NativeExtraction {
  format: DocumentFormat;
  pages: NativePage[];
  pageCount: number;
  warnings: string[];
  metadata: Record<string, unknown>;
  /** Tables recovered from native document structure (currently DOCX). */
  tables?: NativeTable[];
  /** Heading hierarchy recovered from native document structure (currently DOCX). */
  headings?: NativeHeading[];
}

const MIME_FORMATS: Record<string, DocumentFormat> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/msword': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-excel': 'xlsx',
  'text/csv': 'csv',
  'text/plain': 'text',
  'text/markdown': 'text',
  'application/json': 'text',
  'image/jpeg': 'image',
  'image/jpg': 'image',
  'image/png': 'image',
  'image/webp': 'webp',
  'image/tiff': 'tiff',
  'image/gif': 'image',
};

export function detectFormat(name: string, mime: string): DocumentFormat {
  const byMime = MIME_FORMATS[mime?.toLowerCase?.() ?? ''];
  if (byMime) return byMime;
  const extension = (name.split('.').pop() ?? '').toLowerCase();
  switch (extension) {
    case 'pdf':
      return 'pdf';
    case 'docx':
    case 'doc':
      return 'docx';
    case 'xlsx':
    case 'xls':
      return 'xlsx';
    case 'csv':
    case 'tsv':
      return 'csv';
    case 'txt':
    case 'md':
    case 'json':
    case 'log':
      return 'text';
    case 'jpg':
    case 'jpeg':
    case 'png':
    case 'gif':
      return 'image';
    case 'webp':
      return 'webp';
    case 'tif':
    case 'tiff':
      return 'tiff';
    default:
      throw ApiError.badRequest(`Unsupported document format: ${name}. Use PDF, DOCX, XLSX, CSV, TXT, JPG, PNG, WEBP or TIFF.`);
  }
}

/** Validates the actual file signature, not just the extension or MIME claim. */
export function validateSignature(buffer: Buffer, format: DocumentFormat): { ok: boolean; reason?: string } {
  const head = buffer.subarray(0, 16);
  const ascii = head.toString('latin1');
  switch (format) {
    case 'pdf':
      return ascii.startsWith('%PDF-') ? { ok: true } : { ok: false, reason: 'File does not start with a PDF header' };
    case 'docx':
    case 'xlsx':
      return head[0] === 0x50 && head[1] === 0x4b ? { ok: true } : { ok: false, reason: 'Office file is not a valid ZIP container' };
    case 'image':
      if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { ok: true };
      if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ok: true };
      if (ascii.startsWith('GIF8')) return { ok: true };
      return { ok: false, reason: 'File is not a JPEG, PNG or GIF image' };
    case 'webp':
      return buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP'
        ? { ok: true }
        : { ok: false, reason: 'File is not a WEBP image' };
    case 'tiff':
      return ascii.startsWith('II*\u0000') || ascii.startsWith('MM\u0000*')
        ? { ok: true }
        : { ok: false, reason: 'File is not a TIFF image' };
    case 'csv':
    case 'text':
      return { ok: true };
    default:
      return { ok: false, reason: 'Unsupported format' };
  }
}

export function checksum(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function decodeText(buffer: Buffer): string {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le');
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.from(buffer.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  return buffer.toString('utf8').replace(/\u0000/g, '');
}

/** RFC4180-ish CSV parser with a hard cell budget to avoid pathological input. */
export function parseCsv(text: string, maxCells = 20000): { headers: string[]; rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let inQuotes = false;
  let cells = 0;
  let truncated = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
      cells += 1;
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index += 1;
      row.push(field);
      field = '';
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      cells += 1;
      if (cells >= maxCells) {
        truncated = true;
        break;
      }
    } else {
      field += char;
    }
  }
  if (!truncated && (field !== '' || row.length)) {
    row.push(field);
    if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  }
  const headers = (rows.shift() ?? []).map((header) => header.trim());
  return { headers, rows, truncated };
}

async function extractPdf(buffer: Buffer): Promise<NativeExtraction> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>>;
  try {
    pdf = await getDocumentProxy(new Uint8Array(buffer));
  } catch (error) {
    const message = (error as Error).message ?? '';
    if (/password|encrypt/i.test(message)) {
      const wrapped = new Error('This PDF is password protected') as Error & { failureCode?: string };
      wrapped.failureCode = 'PASSWORD_PROTECTED';
      throw wrapped;
    }
    const wrapped = new Error(`The PDF could not be read: ${message}`) as Error & { failureCode?: string };
    wrapped.failureCode = 'INVALID_FILE';
    throw wrapped;
  }
  const result = await extractText(pdf, { mergePages: false });
  const texts = Array.isArray(result.text) ? result.text : [String(result.text ?? '')];
  const total = Number((result as any).totalPages ?? texts.length) || texts.length;
  const pages: NativePage[] = [];
  for (let index = 0; index < Math.max(total, 1); index += 1) {
    pages.push({ pageNumber: index + 1, text: (texts[index] ?? '').trim() });
  }
  return {
    format: 'pdf',
    pages,
    pageCount: pages.length,
    warnings: [],
    metadata: { embeddedTextPages: pages.filter((page) => page.text.length >= 25).length },
  };
}

interface DocxBlock {
  kind: 'heading' | 'paragraph' | 'list' | 'table';
  level?: number;
  text?: string;
  headers?: string[];
  rows?: string[][];
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/gi, '&');
}

function htmlToText(html: string): string {
  return decodeHtmlEntities(html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Parses one HTML table into headers and rows, preserving cell order. */
function parseHtmlTable(tableHtml: string): { headers: string[]; rows: string[][] } | null {
  const allRows: { cells: string[]; header: boolean }[] = [];
  const rowPattern = /<tr\b[^>]*>[\s\S]*?<\/tr>/gi;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowPattern.exec(tableHtml))) {
    const cells: string[] = [];
    let header = false;
    const cellPattern = /<(t[hd])\b[^>]*>([\s\S]*?)<\/\1>/gi;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellPattern.exec(rowMatch[0]))) {
      if (cellMatch[1]!.toLowerCase() === 'th') header = true;
      cells.push(htmlToText(cellMatch[2] ?? ''));
    }
    if (cells.some((cell) => cell !== '')) allRows.push({ cells, header });
  }
  if (!allRows.length) return null;
  const headerIndex = allRows.findIndex((row) => row.header);
  const firstIndex = headerIndex >= 0 ? headerIndex : 0;
  const headers = allRows[firstIndex]!.cells;
  const dataRows = allRows.filter((_, index) => index !== firstIndex);
  const width = Math.min(Math.max(headers.length, ...dataRows.map((row) => row.cells.length), 1), 50);
  const pad = (cells: string[]) => Array.from({ length: width }, (_, index) => cells[index] ?? '');
  return { headers: pad(headers), rows: dataRows.map((row) => pad(row.cells)) };
}

/**
 * Converts mammoth's HTML into ordered blocks so DOCX headings, paragraph
 * breaks and real table structure survive instead of collapsing into raw text.
 */
export function parseDocxHtml(html: string): { blocks: DocxBlock[]; tables: NativeTable[]; headings: NativeHeading[] } {
  const blocks: DocxBlock[] = [];
  const tables: NativeTable[] = [];
  const headings: NativeHeading[] = [];
  const tokenPattern = /<table\b[^>]*>[\s\S]*?<\/table>|<h([1-6])\b[^>]*>[\s\S]*?<\/h\1>|<p\b[^>]*>[\s\S]*?<\/p>|<li\b[^>]*>[\s\S]*?<\/li>/gi;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(html))) {
    const token = match[0];
    if (/^<table/i.test(token)) {
      const table = parseHtmlTable(token);
      if (!table) continue;
      blocks.push({ kind: 'table', headers: table.headers, rows: table.rows });
      tables.push({ pageNumber: 1, headers: table.headers, rows: table.rows });
      continue;
    }
    if (/^<h[1-6]/i.test(token)) {
      const level = Math.min(Math.max(Number(match[1] ?? 1), 1), 6);
      const text = htmlToText(token);
      if (!text) continue;
      blocks.push({ kind: 'heading', level, text });
      headings.push({ pageNumber: 1, level, text });
      continue;
    }
    const text = htmlToText(token);
    if (!text) continue;
    blocks.push({ kind: /^<li/i.test(token) ? 'list' : 'paragraph', text });
  }
  return { blocks, tables, headings };
}

async function extractDocx(buffer: Buffer): Promise<NativeExtraction> {
  const mammoth = (await import('mammoth')).default;
  const result = await mammoth.convertToHtml({ buffer });
  const html = String(result.value ?? '');
  const { blocks, tables, headings } = parseDocxHtml(html);
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.kind === 'table') {
      // Keep table cells in the page text (tab-aligned) so search, field
      // extraction and agents still see them; the structured copy is saved
      // separately as native tables below.
      parts.push([block.headers ?? [], ...(block.rows ?? [])].map((row) => row.join('\t')).join('\n'));
      continue;
    }
    if (!block.text) continue;
    parts.push(block.kind === 'heading' ? `${'#'.repeat(block.level ?? 1)} ${block.text}` : block.text);
  }
  const text = parts.filter((part) => part.trim()).join('\n\n').trim();
  // DOCX has no inherent page boundaries; expose the document as one logical
  // page while keeping heading, paragraph and table structure.
  return {
    format: 'docx',
    pages: [{ pageNumber: 1, text }],
    pageCount: 1,
    warnings: result.messages?.map((message: any) => String(message.message ?? message)).slice(0, 5) ?? [],
    metadata: {
      paragraphs: blocks.filter((block) => block.kind === 'paragraph').length,
      listItems: blocks.filter((block) => block.kind === 'list').length,
      headings: headings.length,
      tables: tables.length,
      structure: 'docx-html',
    },
    tables,
    headings,
  };
}

async function extractXlsx(buffer: Buffer): Promise<NativeExtraction> {
  const ExcelJS = (await import('exceljs')).default;
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as any);
  const pages: NativePage[] = [];
  const sheets: { name: string; rows: number; columns: number }[] = [];
  workbook.eachSheet((sheet) => {
    const lines: string[] = [];
    let rowCount = 0;
    let columnCount = 0;
    sheet.eachRow((row) => {
      const values = (row.values as any[]).slice(1).map((value) => {
        if (value === null || value === undefined) return '';
        if (typeof value === 'object') {
          if ('text' in value) return String((value as any).text);
          if ('result' in value) return String((value as any).result);
          if (value instanceof Date) return value.toISOString().slice(0, 10);
        }
        return String(value);
      });
      columnCount = Math.max(columnCount, values.length);
      if (values.some((value) => value !== '')) {
        lines.push(values.join('\t'));
        rowCount += 1;
      }
    });
    pages.push({ pageNumber: pages.length + 1, text: `# Sheet: ${sheet.name}\n${lines.join('\n')}`.trim() });
    sheets.push({ name: sheet.name, rows: rowCount, columns: columnCount });
  });
  return { format: 'xlsx', pages, pageCount: pages.length || 1, warnings: [], metadata: { sheets } };
}

async function extractCsv(buffer: Buffer): Promise<NativeExtraction> {
  const { headers, rows, truncated } = parseCsv(decodeText(buffer));
  const lines = [headers.join('\t'), ...rows.map((row) => row.join('\t'))];
  return {
    format: 'csv',
    pages: [{ pageNumber: 1, text: lines.join('\n') }],
    pageCount: 1,
    warnings: truncated ? ['CSV was truncated after 20,000 cells'] : [],
    metadata: { headers, rowCount: rows.length, truncated },
  };
}

async function extractPlainText(buffer: Buffer): Promise<NativeExtraction> {
  const text = decodeText(buffer);
  return {
    format: 'text',
    pages: [{ pageNumber: 1, text: text.trim() }],
    pageCount: 1,
    warnings: [],
    metadata: { characters: text.length },
  };
}

/** Extracts embedded text without OCR. Images yield empty pages on purpose. */
export async function extractNative(buffer: Buffer, format: DocumentFormat): Promise<NativeExtraction> {
  switch (format) {
    case 'pdf':
      return extractPdf(buffer);
    case 'docx':
      return extractDocx(buffer);
    case 'xlsx':
      return extractXlsx(buffer);
    case 'csv':
      return extractCsv(buffer);
    case 'text':
      return extractPlainText(buffer);
    case 'image':
    case 'webp':
    case 'tiff':
      return { format, pages: [{ pageNumber: 1, text: '' }], pageCount: 1, warnings: [], metadata: { imageOnly: true } };
    default:
      throw ApiError.badRequest('Unsupported document format');
  }
}

/** Formats that are inherently images and must go through OCR. */
export function formatNeedsOcr(format: DocumentFormat): boolean {
  return format === 'image' || format === 'webp' || format === 'tiff';
}
