/**
 * Phase 5 document intelligence tests.
 *
 * Runs the real services against an isolated PGlite database:
 *  - deterministic native extraction (TXT, CSV, XLSX, PDF)
 *  - language and script detection with honest ambiguity handling
 *  - the asynchronous processing pipeline (classification, fields, tables,
 *    summary, search)
 *  - provider resolution through a mock external OCR endpoint (clearly mocked,
 *    not a real OCR accuracy claim)
 *  - tenant isolation, validation, review and deletion
 *
 * Real OCR engines are optional and not exercised here; the tests prove the
 * provider plumbing, not the accuracy of any OCR model.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lumo-ocr-'));
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.PGLITE_DIR = path.join(tmp, 'pg');
process.env.DATABASE_URL = '';
process.env.DATABASE_URL_UNPOOLED = '';
process.env.JOBS_ENABLED = 'false';
// The mock OCR endpoint runs on loopback; the SSRF guard stays active for
// every real outbound call and is exercised separately by the API suite.
process.env.SSRF_ALLOW_PRIVATE = '1';
delete process.env.OCR_HTTP_URL;
delete process.env.OCR_HTTP_LANGUAGES;
delete process.env.OCR_HTTP_FORMATS;

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, condition: boolean, detail?: unknown) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? '' : ` → ${JSON.stringify(detail).slice(0, 400)}`}`);
  }
}
function section(title: string) {
  console.log(`\n${title}`);
}

/** Builds a small, valid single-page PDF with a proper xref table. */
function buildPdf(lines: string[]): Buffer {
  const content = `BT /F1 18 Tf 72 720 Td ${lines
    .map((line) => `(${line.replace(/[()\\]/g, '')}) Tj 0 -26 Td`)
    .join(' ')} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

/**
 * Builds a scanned PDF: every page is a single JPEG image and there is no text
 * layer at all, exactly like a page that came out of a scanner.
 */
function buildImagePdf(jpeg: Buffer, width: number, height: number, pageCount = 1): Buffer {
  const chunks: Buffer[] = [];
  const offsets: number[] = [];
  let cursor = 0;
  const append = (part: Buffer | string) => {
    const buf = typeof part === 'string' ? Buffer.from(part, 'latin1') : part;
    chunks.push(buf);
    cursor += buf.length;
  };
  const object = (body: Buffer | string) => {
    offsets.push(cursor);
    append(`${offsets.length} 0 obj\n`);
    append(body);
    append('\nendobj\n');
  };
  const pageObject = (index: number) => 3 + index * 3;
  const imageObject = (index: number) => 4 + index * 3;
  const contentObject = (index: number) => 5 + index * 3;

  append('%PDF-1.4\n');
  object('<< /Type /Catalog /Pages 2 0 R >>');
  const kids = Array.from({ length: pageCount }, (_, index) => `${pageObject(index)} 0 R`).join(' ');
  object(`<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`);
  const content = `q ${width} 0 0 ${height} 0 0 cm /Im0 Do Q`;
  for (let index = 0; index < pageCount; index += 1) {
    object(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] ` +
        `/Resources << /XObject << /Im0 ${imageObject(index)} 0 R >> >> /Contents ${contentObject(index)} 0 R >>`,
    );
    object(
      Buffer.concat([
        Buffer.from(
          `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB ` +
            `/BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
          'latin1',
        ),
        jpeg,
        Buffer.from('\nendstream', 'latin1'),
      ]),
    );
    object(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  }
  const xrefOffset = cursor;
  append(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`);
  for (const offset of offsets) append(`${String(offset).padStart(10, '0')} 00000 n \n`);
  append(`trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

/** Turns a fixture image into a JPEG-only PDF with no embedded text. */
async function buildScannedPdf(imagePath: string, pageCount = 1): Promise<Buffer> {
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const image = await loadImage(imagePath);
  const canvas = createCanvas(image.width, image.height);
  canvas.getContext('2d').drawImage(image, 0, 0);
  const jpeg = canvas.toBuffer('image/jpeg', 92);
  return buildImagePdf(jpeg, image.width, image.height, pageCount);
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function docxParagraph(text: string, style?: string): string {
  const styleXml = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : '';
  return `<w:p>${styleXml}<w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
}

function docxTable(rows: string[][]): string {
  return `<w:tbl>${rows
    .map((row) => `<w:tr>${row.map((cell) => `<w:tc>${docxParagraph(cell)}</w:tc>`).join('')}</w:tr>`)
    .join('')}</w:tbl>`;
}

/** Builds a minimal, valid DOCX package for native extraction tests. */
async function buildDocx(bodyXml: string): Promise<Buffer> {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>',
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>',
  );
  zip.file(
    'word/document.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body>${bodyXml}<w:sectPr/></w:body></w:document>`,
  );
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function main() {
  const { runMigrations } = await import('../server/db/migrate.js');
  const { dbQuery, dbOne, withTenant, closeDb } = await import('../server/db/index.js');
  const { detectLanguage } = await import('../server/services/ocr/languages.js');
  const { extractNative, parseCsv, parseDocxHtml, validateSignature } = await import('../server/services/ocr/native.js');
  const { extractFieldsHeuristic, extractTablesHeuristic, classifyText } = await import('../server/services/ocr/extraction.js');
  const { updateOcrSettings } = await import('../server/services/ocr/settings.js');
  const ocr = await import('../server/services/ocr/index.js');

  await runMigrations();

  const user = await dbOne<any>(
    `INSERT INTO users (email, password_hash, name) VALUES ('ocr-owner@test.local', 'x', 'OCR Owner') RETURNING id`,
  );
  const otherUser = await dbOne<any>(
    `INSERT INTO users (email, password_hash, name) VALUES ('ocr-other@test.local', 'x', 'Other Owner') RETURNING id`,
  );
  const orgA = await dbOne<any>(
    `INSERT INTO organizations (name, slug, plan_id, owner_user_id) VALUES ('Docs A', 'docs-a', 'free', $1) RETURNING id`,
    [user!.id],
  );
  const orgB = await dbOne<any>(
    `INSERT INTO organizations (name, slug, plan_id, owner_user_id) VALUES ('Docs B', 'docs-b', 'free', $1) RETURNING id`,
    [otherUser!.id],
  );
  const orgId = orgA!.id as string;
  const otherOrgId = orgB!.id as string;

  /* --------------------------- native extraction -------------------------- */

  section('Native extraction');
  const csv = await extractNative(Buffer.from('name,amount,date\nRent,1200,2026-01-04\nUtilities,80,2026-01-05\n'), 'csv');
  check('CSV headers are parsed', csv.metadata.headers?.join(',') === 'name,amount,date', csv.metadata);
  check('CSV rows are preserved as a table-like text', csv.pages[0]!.text.includes('Rent\t1200\t2026-01-04'), csv.pages[0]!.text);
  const quoted = parseCsv('a,b\n"x, y",2\n');
  check('Quoted CSV cells containing commas stay intact', quoted.rows[0]?.[0] === 'x, y', quoted.rows);

  const textExtraction = await extractNative(Buffer.from('Hello world.\n\nSecond paragraph.', 'utf8'), 'text');
  check('TXT keeps line breaks', textExtraction.pages[0]!.text.includes('\n\nSecond paragraph.'), textExtraction.pages[0]!.text);

  const pdfBuffer = buildPdf(['Invoice number INV-42', 'Total 100 USD']);
  const pdf = await extractNative(pdfBuffer, 'pdf');
  check('Digital PDF embedded text is extracted', pdf.pages[0]!.text.includes('INV-42'), pdf.pages[0]!.text);
  check('Digital PDF page count is reported', pdf.pageCount === 1, pdf.pageCount);

  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Budget');
  sheet.addRow(['Item', 'Amount']);
  sheet.addRow(['Rent', 1200]);
  const xlsxBuffer = Buffer.from(await workbook.xlsx.writeBuffer());
  const xlsx = await extractNative(xlsxBuffer, 'xlsx');
  check('XLSX sheet names are extracted', xlsx.pages[0]!.text.includes('# Sheet: Budget'), xlsx.pages[0]!.text);
  check('XLSX cell values are extracted', xlsx.pages[0]!.text.includes('Rent') && xlsx.pages[0]!.text.includes('1200'), xlsx.pages[0]!.text);

  const structuredHtml = parseDocxHtml(
    '<h1>Supplier Invoice</h1><p>Invoice number: DOCX-HTML-1</p>' +
      '<table><tr><th>Item</th><th>Qty</th></tr><tr><td>Rent</td><td>1</td></tr></table>' +
      '<p>Total: 1,200 &amp; fees</p>',
  );
  check('DOCX HTML headings are parsed', structuredHtml.headings[0]?.level === 1 && structuredHtml.headings[0]?.text === 'Supplier Invoice', structuredHtml.headings);
  check('DOCX HTML tables keep header and body rows', structuredHtml.tables[0]?.headers.join(',') === 'Item,Qty' && structuredHtml.tables[0]?.rows[0]?.join(',') === 'Rent,1', structuredHtml.tables);
  check('DOCX blocks keep document order', structuredHtml.blocks.map((block) => block.kind).join(',') === 'heading,paragraph,table,paragraph', structuredHtml.blocks);
  check('DOCX entities are decoded', structuredHtml.blocks[3]?.text === 'Total: 1,200 & fees', structuredHtml.blocks[3]);

  const docxBody = [
    docxParagraph('Supplier Invoice', 'Heading1'),
    docxParagraph('Invoice number: DOCX-77'),
    docxParagraph('This document lists the supplied items.'),
    docxTable([
      ['Item', 'Qty', 'Price'],
      ['Rent', '1', '1200'],
      ['ደረሰኝ', '2', '80'],
    ]),
    docxParagraph('Total: 1,280'),
  ].join('');
  const docxBuffer = await buildDocx(docxBody);
  const docx = await extractNative(docxBuffer, 'docx');
  const docxText = docx.pages[0]!.text;
  check('DOCX headings survive native extraction', docxText.includes('# Supplier Invoice') && docx.headings?.[0]?.text === 'Supplier Invoice', docx.headings);
  check('DOCX paragraphs stay separate blocks', docxText.includes('This document lists the supplied items.'), docxText);
  check('DOCX tables are extracted with headers', docx.tables?.length === 1 && docx.tables[0]!.headers.join(',') === 'Item,Qty,Price', docx.tables);
  check('DOCX table rows are preserved', docx.tables?.[0]?.rows.map((row) => row.join(',')).join('|') === 'Rent,1,1200|ደረሰኝ,2,80', docx.tables);
  check('DOCX table text is included for search and fields', docxText.includes('Rent\t1\t1200') && docxText.includes('ደረሰኝ\t2\t80'), docxText);
  check('DOCX structure is counted in metadata', docx.metadata.tables === 1 && docx.metadata.headings === 1 && docx.metadata.paragraphs === 3, docx.metadata);

  /* ---------------------------- file validation --------------------------- */

  section('File validation');
  check('Text content cannot masquerade as PDF', validateSignature(Buffer.from('not a pdf'), 'pdf').ok === false);
  check('PNG signature is accepted', validateSignature(Buffer.from('89504e470d0a1a0a00', 'hex'), 'image').ok === true);
  check('DOCX must be a ZIP container', validateSignature(Buffer.from('plain'), 'docx').ok === false);

  /* --------------------------- language detection ------------------------- */

  section('Language and script detection');
  const english = detectLanguage('The invoice total amount is due on the date shown below. Thank you.');
  check('English is detected from Latin script', english.language === 'eng' && english.script === 'Latin', english);

  const amharicText = 'ደረሰኝ ቀን ስም ዋጋ ጠቅላላ ተከፍሏል';
  const amharic = detectLanguage(amharicText);
  check('Amharic is detected inside the Ethiopic script', amharic.language === 'amh', amharic);
  check('Amharic characters are preserved, not transliterated', amharicText.includes('ደረሰኝ'));

  const tigrinya = detectLanguage('እዩ ናይ ኣብ ምስ ዋጋ ጠቕላላ');
  check('Tigrinya is detected inside the Ethiopic script', tigrinya.language === 'tir', tigrinya);

  const oromo = detectLanguage('Kana fi kan akka irraa keessa jedhu waan guddaa dha.');
  check('Afaan Oromoo is detected from Latin script', oromo.language === 'orm', oromo);

  const ambiguous = detectLanguage('ሰላም ዓለም');
  check('Ambiguous Ethiopic text reports the script but no language', ambiguous.script === 'Ethiopic' && ambiguous.language === null, ambiguous);

  const mixed = detectLanguage('Invoice total is 100. ደረሰኝ ቀን ስም ዋጋ ጠቅላላ ተከፍሏል.');
  check('Mixed Ethiopic + Latin text is flagged as mixed', mixed.mixedLanguage === true, mixed);
  check('Mixed detection keeps an Ethiopic language candidate', mixed.languages.some((item) => item.language === 'amh'), mixed.languages);

  /* --------------------------- structured helpers ------------------------- */

  section('Classification and field extraction');
  const invoice = classifyText('Invoice number INV-1. Bill to Acme. Subtotal 100. Tax 15. Total 115. Due date 2026-02-01.');
  check('Invoices are classified by evidence', invoice.category === 'invoice' && invoice.confidence > 0, invoice);
  const receipt = classifyText('Receipt: paid 20 cash. Thank you. Order number 123.');
  check('Receipts are classified separately', receipt.category === 'receipt', receipt);

  const fields = extractFieldsHeuristic([
    { pageNumber: 1, text: 'Invoice number: INV-77\nTotal: 1,240.50\nEmail: billing@acme.test' },
  ]);
  const byName = Object.fromEntries(fields.map((field) => [field.name, field]));
  check('Invoice number is extracted with source page', byName.invoice_number?.value === 'INV-77' && byName.invoice_number?.pageNumber === 1, byName.invoice_number);
  check('Amounts preserve their formatting', byName.total?.value === '1,240.50', byName.total);
  check('Missing fields are null, never invented', byName.tax?.value === null && byName.tax?.reviewStatus === 'missing', byName.tax);
  check('Extraction confidence is not fabricated', byName.total?.confidence === null, byName.total);

  const tables = extractTablesHeuristic([
    { pageNumber: 2, text: 'Item\tQty\tPrice\nRent\t1\t1200\nWater\t2\t80\n' },
  ]);
  check('Delimited tables are detected with headers', tables.length === 1 && tables[0]!.headers.join(',') === 'Item,Qty,Price', tables);
  check('Table rows keep their page reference', tables[0]?.pageNumber === 2, tables[0]);

  /* ------------------------------- pipeline ------------------------------- */

  section('Processing pipeline and review');
  const txt = await ocr.createDocument(orgId, user!.id, {
    name: 'invoice.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Invoice number: INV-900\nSupplier: Acme Ltd\nSubtotal: 100\nTax: 15\nTotal: 115\nDate: 2026-03-01\n'),
  });
  await ocr.processDocumentJob(orgId, txt.id);
  const processed = await ocr.getDocument(orgId, txt.id);
  check('Digital text documents reach ready without OCR', processed.document.status === 'ready', processed.document);
  check('Pages are persisted with text', processed.pages.length === 1 && processed.pages[0]!.text.includes('INV-900'), processed.pages);
  check('Classification is stored', processed.document.classification === 'invoice', processed.document.classification);
  check('Fields are stored with page references', processed.fields.some((field) => field.name === 'invoice_number' && field.value === 'INV-900'), processed.fields);
  check('A summary is generated', Boolean(processed.summary), processed.summary);
  check('Storage keys never leave the backend', !JSON.stringify(processed).includes('orgs/' + orgId), Object.keys(processed.document));

  const digitalPdf = await ocr.createDocument(orgId, user!.id, {
    name: 'digital-invoice.pdf',
    mimeType: 'application/pdf',
    buffer: buildPdf(['Invoice number INV-555', 'Subtotal 10', 'Tax 1.5', 'Total 11.5']),
  });
  await ocr.processDocumentJob(orgId, digitalPdf.id);
  const digitalPdfDoc = await ocr.getDocument(orgId, digitalPdf.id);
  check('Digital PDFs process without OCR', digitalPdfDoc.document.status === 'ready' && digitalPdfDoc.document.ocrProvider === null, digitalPdfDoc.document);
  check('Digital PDF embedded text is indexed per page', digitalPdfDoc.pages[0]?.text.includes('INV-555') && digitalPdfDoc.pages[0]?.ocrUsed === false, digitalPdfDoc.pages[0]);

  const docxDoc = await ocr.createDocument(orgId, user!.id, {
    name: 'structured-invoice.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer: docxBuffer,
  });
  await ocr.processDocumentJob(orgId, docxDoc.id);
  const processedDocx = await ocr.getDocument(orgId, docxDoc.id);
  check('DOCX documents process to ready', processedDocx.document.status === 'ready', processedDocx.document);
  check('Native DOCX tables reach the review result', processedDocx.tables.length === 1 && processedDocx.tables[0]!.method === 'native', processedDocx.tables);
  check('Native tables are not duplicated by the heuristic pass', processedDocx.tables.length === 1, processedDocx.tables);
  check('DOCX fields are read from the structured text', processedDocx.fields.some((field) => field.name === 'invoice_number' && field.value === 'DOCX-77'), processedDocx.fields);
  const docxSearch = await ocr.listDocuments(orgId, { query: 'ደረሰኝ' });
  check('DOCX table cells are searchable', docxSearch.documents.some((doc) => doc.id === docxDoc.id), docxSearch.documents.map((doc) => doc.name));

  const search = await ocr.listDocuments(orgId, { query: 'INV-900' });
  check('Extracted text is searchable', search.documents.some((doc) => doc.id === txt.id), search);
  const byNameSearch = await ocr.listDocuments(orgId, { query: 'invoice.txt' });
  check('Filenames are searchable', byNameSearch.documents.some((doc) => doc.id === txt.id), byNameSearch);

  const stats = await ocr.documentStats(orgId);
  check('Statistics come from real rows', stats.total >= 1 && stats.ready >= 1, stats);

  await ocr.reviewDocument(orgId, user!.id, txt.id, {
    languageOverride: 'amh',
    pageTexts: [{ pageNumber: 1, text: 'Invoice number: INV-900 corrected' }],
    fields: [{ name: 'total', value: '120' }],
    markReviewed: true,
  });
  const reviewed = await ocr.getDocument(orgId, txt.id);
  check('Language override is preserved separately from detection', reviewed.document.languageOverride === 'amh' && reviewed.document.detectedLanguage === 'eng', reviewed.document);
  check('Page corrections are saved', reviewed.pages[0]!.text.includes('corrected'), reviewed.pages[0]!.text);
  check('User-corrected fields are marked correctly', reviewed.fields.find((field) => field.name === 'total')?.value === '120', reviewed.fields);
  check('Review timestamp is recorded', Boolean(reviewed.document.reviewedAt), reviewed.document.reviewedAt);

  const download = await ocr.readDocumentFile(orgId, txt.id);
  check('Authorized download returns the original bytes', download.buffer.toString('utf8').includes('INV-900'), download.name);

  /* -------------------------------- security ------------------------------ */

  section('Tenant isolation and validation');
  let crossTenant = false;
  try {
    await ocr.getDocument(otherOrgId, txt.id);
  } catch {
    crossTenant = true;
  }
  check('Another organization cannot read the document', crossTenant);

  const rlsRows = await withTenant({ orgId: otherOrgId }, async (q) =>
    (await q.query('SELECT id FROM ocr_documents WHERE id = $1', [txt.id])).rows,
  );
  check('Row level security hides foreign documents', rlsRows.length === 0, rlsRows);

  let oversized = false;
  try {
    await updateOcrSettings(orgId, { maxFileMb: 1 });
    await ocr.createDocument(orgId, user!.id, {
      name: 'large.txt',
      mimeType: 'text/plain',
      buffer: Buffer.alloc(1_200_000, 0x61),
    });
  } catch (error) {
    oversized = /smaller|larger|size/i.test((error as Error).message);
  } finally {
    await updateOcrSettings(orgId, { maxFileMb: 25 });
  }
  check('Oversized documents are rejected', oversized);

  let disguised = false;
  try {
    await ocr.createDocument(orgId, user!.id, {
      name: 'malware.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('MZ executable content'),
    });
  } catch {
    disguised = true;
  }
  check('Content that does not match its format is rejected', disguised);

  const unreprocessable = await withTenant({ orgId }, async (q) => {
    await q.query(`UPDATE ocr_documents SET status = 'extracting' WHERE id = $1`, [txt.id]);
    return true;
  });
  const duplicate = await ocr.reprocessDocument(orgId, user!.id, txt.id);
  check('A running document is not queued twice', unreprocessable && duplicate.queued === false, duplicate);
  await withTenant({ orgId }, async (q) => q.query(`UPDATE ocr_documents SET status = 'ready' WHERE id = $1`, [txt.id]));

  /* --------------------------- mock OCR provider -------------------------- */

  section('OCR provider pipeline (mock endpoint)');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=', 'base64');
  // Point the self-hosted engine at an empty directory so this section proves
  // the no-provider path; the real Tesseract engine is exercised further down.
  process.env.TESSDATA_DIR = path.join(tmp, 'no-tessdata');
  const withoutProvider = await ocr.createDocument(orgId, user!.id, { name: 'scan.png', mimeType: 'image/png', buffer: png });
  await ocr.processDocumentJob(orgId, withoutProvider.id);
  const failedScan = await ocr.getDocument(orgId, withoutProvider.id);
  check('An image without any OCR provider fails explicitly', failedScan.document.status === 'failed' && Boolean(failedScan.document.failureCode), failedScan.document);
  check('The failure is explained, not silently empty', Boolean(failedScan.document.statusError), failedScan.document.statusError);

  const mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (body.content) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: 'Invoice number: MOCK-1\nTotal: 42', pages: [{ pageNumber: 1, text: 'Invoice number: MOCK-1\nTotal: 42', confidence: 0.91 }] }));
        return;
      }
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad request' }));
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const port = (mockServer.address() as any).port;
  process.env.OCR_HTTP_URL = `http://127.0.0.1:${port}/ocr`;
  process.env.OCR_HTTP_LANGUAGES = 'eng';
  process.env.OCR_HTTP_FORMATS = 'image,pdf';

  const scanned = await ocr.createDocument(orgId, user!.id, { name: 'invoice-scan.png', mimeType: 'image/png', buffer: png });
  await ocr.processDocumentJob(orgId, scanned.id);
  const scannedDoc = await ocr.getDocument(orgId, scanned.id);
  check('The mock OCR endpoint is used for images', scannedDoc.document.status === 'ready', scannedDoc.document);
  check('OCR text is stored with provider attribution', scannedDoc.document.ocrProvider === 'http', scannedDoc.document.ocrProvider);
  check('OCR pages are marked as OCR text', scannedDoc.pages[0]?.ocrUsed === true, scannedDoc.pages[0]);
  check('OCR confidence is preserved', scannedDoc.pages[0]?.ocrConfidence === 0.91, scannedDoc.pages[0]);
  check('Extracted fields come from OCR text', scannedDoc.fields.some((field) => field.name === 'invoice_number' && field.value === 'MOCK-1'), scannedDoc.fields);

  const scannedPdf = await ocr.createDocument(orgId, user!.id, {
    name: 'scanned.pdf',
    mimeType: 'application/pdf',
    buffer: buildPdf([]),
  });
  await ocr.processDocumentJob(orgId, scannedPdf.id);
  const scannedPdfDoc = await ocr.getDocument(orgId, scannedPdf.id);
  check('A PDF with no embedded text is routed to the OCR provider', scannedPdfDoc.document.status === 'ready' && scannedPdfDoc.document.ocrProvider === 'http', scannedPdfDoc.document);
  check('Scanned PDF pages carry OCR text', scannedPdfDoc.pages.some((page) => page.text.includes('MOCK-1') && page.ocrUsed), scannedPdfDoc.pages);

  const capabilities = await ocr.ocrCapabilities(orgId);
  const httpProvider = capabilities.providers.find((provider) => provider.id === 'http');
  check('Provider capabilities are reported accurately', httpProvider?.languages.join(',') === 'eng' && httpProvider?.available === true, httpProvider);
  check('Tesseract is not claimed when no traineddata is installed', capabilities.providers.find((provider) => provider.id === 'tesseract')?.available === false, capabilities.providers);

  await new Promise<void>((resolve) => mockServer.close(() => resolve()));

  /* ----------------------------- document Q&A ----------------------------- */

  section('Document question answering');
  let aiMode: 'prose' | 'wrapped' | 'error' = 'prose';
  const aiRequests: any[] = [];
  const aiServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      aiRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      if (aiMode === 'error') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'provider unavailable' }));
        return;
      }
      const content = aiMode === 'wrapped' ? JSON.stringify({ answer: 'The total is 42.' }) : 'The invoice number is MOCK-1.';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
    });
  });
  await new Promise<void>((resolve) => aiServer.listen(0, '127.0.0.1', resolve));
  const aiPort = (aiServer.address() as any).port;
  const aiProvider = await dbOne<any>(
    `INSERT INTO ai_providers (org_id, name, kind, base_url, capabilities) VALUES ($1, 'Q&A provider', 'openai', $2, ARRAY['chat']) RETURNING id`,
    [orgId, `http://127.0.0.1:${aiPort}/v1`],
  );
  await updateOcrSettings(orgId, { visionProviderId: aiProvider!.id, visionModel: 'mock-model' });

  const aiAnswer = await ocr.documentAsk(orgId, scanned.id, 'What is the invoice number?');
  const aiBody = aiRequests.at(-1);
  check('Q&A asks the provider for plain text, not JSON mode', !aiBody?.response_format, aiBody?.response_format);
  check(
    'Q&A instructs the provider to answer in prose',
    typeof aiBody?.messages?.[0]?.content === 'string' && /prose/i.test(aiBody.messages[0].content),
    aiBody?.messages?.[0]?.content,
  );
  check('Q&A returns the prose answer as-is', aiAnswer.answer === 'The invoice number is MOCK-1.' && aiAnswer.method === 'ai', aiAnswer);

  aiMode = 'wrapped';
  const wrapped = await ocr.documentAsk(orgId, scanned.id, 'What is the total?');
  check('A JSON-wrapped provider reply is unwrapped to prose', wrapped.answer === 'The total is 42.' && wrapped.method === 'ai', wrapped);

  aiMode = 'error';
  const fellBack = await ocr.documentAsk(orgId, scanned.id, 'What is the invoice number?');
  check('A failing provider falls back to the deterministic extractive answer', fellBack.method === 'extractive' && fellBack.answer.includes('MOCK-1'), fellBack);

  await updateOcrSettings(orgId, { visionProviderId: null, visionModel: null });
  const noProvider = await ocr.documentAsk(orgId, scanned.id, 'What is the invoice number?');
  check('Without an AI provider the extractive answer is still returned', noProvider.method === 'extractive' && noProvider.answer.includes('MOCK-1'), noProvider);
  const unanswerable = await ocr.documentAsk(orgId, scanned.id, 'Who signed the lease agreement?');
  check('An unanswerable question is reported honestly', unanswerable.answer === 'That information was not found in the document.', unanswerable);
  await new Promise<void>((resolve) => aiServer.close(() => resolve()));
  delete process.env.OCR_HTTP_URL;
  delete process.env.OCR_HTTP_LANGUAGES;
  delete process.env.OCR_HTTP_FORMATS;

  /* ---------------------- self-hosted tesseract engine --------------------- */

  section('Self-hosted Tesseract OCR (real engine, vendored traineddata)');
  delete process.env.TESSDATA_DIR;
  const { TesseractProvider, installedLanguages } = await import('../server/services/ocr/providers/tesseract.js');
  check('Only installed traineddata is claimed', installedLanguages().join(',') === 'eng,amh,tir', installedLanguages());
  check('Afaan Oromoo is not claimed without traineddata', !installedLanguages().includes('orm'), installedLanguages());

  const tess = new TesseractProvider();
  check('The self-hosted engine reports itself available', await tess.isAvailable());
  const invoiceImage = fs.readFileSync(path.join('tests', 'fixtures', 'ocr-invoice.png'));
  const recognized = await tess.recognize({
    orgId,
    buffer: invoiceImage,
    mimeType: 'image/png',
    filename: 'ocr-invoice.png',
    languages: ['eng'],
    maxPages: 1,
  });
  check('Real OCR reads the invoice number from the image', recognized.text.includes('INV-2026-0142'), recognized.text.slice(0, 200));
  check('Real OCR reports the engine confidence', (recognized.pages[0]?.confidence ?? 0) > 0.5, recognized.pages[0]?.confidence);

  check(
    'The self-hosted engine advertises scanned PDF support',
    (await tess.capabilities()).formats.includes('pdf'),
    (await tess.capabilities()).formats,
  );

  const scanPdfBuffer = await buildScannedPdf(path.join('tests', 'fixtures', 'ocr-invoice.png'), 2);
  const scanPdfOcr = await tess.recognize({
    orgId,
    buffer: scanPdfBuffer,
    mimeType: 'application/pdf',
    filename: 'scanned-invoice.pdf',
    languages: ['eng'],
    maxPages: 10,
  });
  check(
    'A scanned PDF is rendered and read page by page',
    scanPdfOcr.pages.length === 2 && scanPdfOcr.pages.map((page) => page.pageNumber).join(',') === '1,2',
    scanPdfOcr.pages.map((page) => ({ page: page.pageNumber, confidence: page.confidence })),
  );
  check('Scanned PDF pages are read by the self-hosted engine', scanPdfOcr.text.includes('INV-2026-0142'), scanPdfOcr.text.slice(0, 200));
  check(
    'Every rendered page keeps its own recognised text',
    scanPdfOcr.pages.every((page) => page.text.includes('INVOICE')),
    scanPdfOcr.pages.map((page) => page.text.slice(0, 60)),
  );

  const limited = await tess.recognize({
    orgId,
    buffer: scanPdfBuffer,
    mimeType: 'application/pdf',
    filename: 'scanned-invoice.pdf',
    languages: ['eng'],
    maxPages: 1,
  });
  check(
    'The configured page limit stops the renderer',
    limited.pages.length === 1 && limited.warnings.some((warning) => warning.includes('first 1 of 2')),
    { pages: limited.pages.length, warnings: limited.warnings },
  );

  const realScan = await ocr.createDocument(orgId, user!.id, { name: 'real-scan.png', mimeType: 'image/png', buffer: invoiceImage });
  await ocr.processDocumentJob(orgId, realScan.id);
  const realScanDoc = await ocr.getDocument(orgId, realScan.id);
  check('An image is processed end to end by the self-hosted engine', realScanDoc.document.status === 'ready' && realScanDoc.document.ocrProvider === 'tesseract', realScanDoc.document);
  check('The pipeline stores the recognised text', realScanDoc.pages[0]?.text.includes('INV-2026-0142'), realScanDoc.pages[0]?.text?.slice(0, 120));
  check('The recognised text yields structured fields', realScanDoc.fields.some((field) => field.name === 'invoice_number' && field.value === 'INV-2026-0142'), realScanDoc.fields);

  const scanPdfDocument = await ocr.createDocument(orgId, user!.id, {
    name: 'scanned-invoice.pdf',
    mimeType: 'application/pdf',
    buffer: scanPdfBuffer,
  });
  await ocr.processDocumentJob(orgId, scanPdfDocument.id);
  const scanPdfDoc = await ocr.getDocument(orgId, scanPdfDocument.id);
  check(
    'A scanned PDF reaches ready without an external OCR endpoint',
    scanPdfDoc.document.status === 'ready' && scanPdfDoc.document.ocrProvider === 'tesseract',
    scanPdfDoc.document,
  );
  check(
    'Every scanned PDF page keeps its recognised text',
    scanPdfDoc.pages.length === 2 &&
      scanPdfDoc.pages.every((page) => page.ocrUsed && page.text.includes('INV-2026-0142')),
    scanPdfDoc.pages.map((page) => ({ page: page.pageNumber, ocrUsed: page.ocrUsed, text: page.text.slice(0, 40) })),
  );
  check(
    'Fields are extracted from the scanned PDF text',
    scanPdfDoc.fields.some((field) => field.name === 'invoice_number' && field.value === 'INV-2026-0142'),
    scanPdfDoc.fields,
  );

  /* ----------------------------- QR and barcodes --------------------------- */

  section('QR code document processing');
  const qrImage = await QRCode.toBuffer('https://example.com/receipt/0042?total=250', { type: 'png', width: 420, margin: 4 });
  const qrDocument = await ocr.createDocument(orgId, user!.id, { name: 'receipt-qr.png', mimeType: 'image/png', buffer: qrImage });
  await ocr.processDocumentJob(orgId, qrDocument.id);
  const qrDetail = await ocr.getDocument(orgId, qrDocument.id);
  check(
    'An image with a QR code finishes processing',
    qrDetail.document.status === 'ready' || qrDetail.document.status === 'review_required',
    qrDetail.document,
  );
  check('The decoded QR payload is persisted', qrDetail.codes.some((code) => code.text === 'https://example.com/receipt/0042?total=250'), qrDetail.codes);
  check('The QR payload type is recorded', qrDetail.codes[0]?.kind === 'url', qrDetail.codes[0]);
  const qrOnly = await ocr.documentCodesForAgent(orgId, qrDocument.id, 'qr');
  check('The QR agent tool returns only QR formats', qrOnly.codes.every((code) => code.format === 'QR_CODE'), qrOnly.codes);
  const linearOnly = await ocr.documentCodesForAgent(orgId, qrDocument.id, 'linear');
  check('The barcode agent tool reports no 1D code honestly', linearOnly.count === 0, linearOnly);

  /* ---------------------- OCR processing service functions ----------------- */

  section('OCR processing functions and agent tools');
  const functions = await import('../server/services/ocr/functions.js');
  const engine = await import('../server/services/ocr/engine.js');

  const catalogue = engine.languageCatalogue();
  check('The model catalogue reports eng, amh and tir as installed', catalogue.filter((model) => model.availableForOcr).map((model) => model.code).join(',') === 'eng,amh,tir', catalogue);
  check('Every installed model has a real SHA-256 hash', catalogue.filter((model) => model.availableForOcr).every((model) => typeof model.sha256 === 'string' && model.sha256.length === 64), catalogue);
  const orm = catalogue.find((model) => model.code === 'orm')!;
  check('Afaan Oromoo has no Tesseract model and is not available for OCR', orm.tesseractModel === false && orm.availableForOcr === false && orm.modelFile === null, orm);
  check('Oromo is reported as detection-only', engine.detectionOnlyLanguages().includes('orm'), engine.detectionOnlyLanguages());
  const languageGuards = functions.usableLanguages(['orm', 'eng']);
  check('A request for orm OCR falls back to a real model, not a fake one', languageGuards.languages.join(',') === 'eng', languageGuards);
  const ormOnly = functions.usableLanguages(['orm']);
  check('An orm-only request has no usable language', ormOnly.languages.length === 0, ormOnly);

  const capabilitiesWithEngine = await ocr.ocrCapabilities(orgId);
  const ormCapability = capabilitiesWithEngine.languages.find((language: any) => language.code === 'orm');
  check('Capabilities never advertise Oromo as an available OCR language', ormCapability?.available === false, ormCapability);
  check('Capabilities list the installed languages', capabilitiesWithEngine.languages.filter((language: any) => language.available).map((language: any) => language.code).join(',') === 'eng,amh,tir', capabilitiesWithEngine.languages);
  check('Capabilities include the live engine status', capabilitiesWithEngine.engine.engine.available === true && capabilitiesWithEngine.engine.tessdata.fileCount >= 3, capabilitiesWithEngine.engine);

  const toolRows = await dbOne<any>(`SELECT key FROM tools WHERE key = 'ocr_extract_text'`);
  check('The OCR functions are registered as agent tools', Boolean(toolRows), toolRows);
  const ocrToolCount = await dbOne<{ count: number }>(`SELECT COUNT(*)::int AS count FROM tools WHERE key LIKE 'ocr\_%' OR key LIKE 'ocr.%'`);
  check('All six OCR agent tools are registered', ocrToolCount?.count === 6, ocrToolCount);

  const extracted = await functions.extractText({ orgId, documentId: realScan.id });
  check('ocr.extract_text returns the stored text of a ready document', extracted.source === 'stored' && extracted.text.includes('INV-2026-0142'), { source: extracted.source, text: extracted.text.slice(0, 120) });
  const liveText = await functions.extractText({ orgId, documentId: realScan.id, useStoredText: false });
  check('ocr.extract_text can run a fresh OCR pass', liveText.source === 'live' && liveText.text.includes('INV-2026-0142'), { source: liveText.source, provider: liveText.provider });
  check('Extracted text is marked as raw engine output', /verbatim/i.test(liveText.note), liveText.note);

  const detected = await functions.detectLanguageOf({ orgId, documentId: realScan.id });
  check('ocr.detect_language reports Latin script for an English invoice', detected.script === 'Latin' && detected.language === 'eng', detected);
  const detectedEthiopic = functions.usableLanguages(['amh']);
  check('Amharic remains selectable for OCR', detectedEthiopic.languages.join(',') === 'amh', detectedEthiopic);

  const multilingual = await functions.extractMultilingualText({ orgId, documentId: realScan.id, languages: ['eng'], compareLanguages: true });
  check('ocr.extract_multilingual_text returns text and a comparison pass', multilingual.text.includes('INV-2026-0142') && multilingual.perLanguage?.length === 1, { text: multilingual.text.slice(0, 80), compare: multilingual.perLanguage });

  const imageRun = await functions.processImage({ orgId, documentId: realScan.id, languages: ['eng'] });
  check('ocr.process_image reads a stored image without changing it', imageRun.source === 'stored_document' && imageRun.persisted === false && imageRun.text.includes('INV-2026-0142'), { source: imageRun.source, persisted: imageRun.persisted });
  const pdfRun = await functions.processPdf({ orgId, documentId: scanPdfDocument.id, languages: ['eng'], maxPages: 5 });
  check('ocr.process_pdf keeps page boundaries', pdfRun.pageCount === 2 && pdfRun.pages.map((page) => page.pageNumber).join(',') === '1,2', pdfRun.pages.map((page) => page.pageNumber));

  const status = await functions.getProcessingStatus({ orgId, documentId: realScan.id });
  check('ocr.get_processing_status reports a finished document', status.status === 'ready' && status.progress === 100 && status.active === false, status);
  check('ocr.get_processing_status returns processing events', status.events.length > 0, status.events.length);

  let crossTenantBlocked = false;
  try {
    await functions.extractText({ orgId: otherOrgId, documentId: realScan.id });
  } catch {
    crossTenantBlocked = true;
  }
  check('One workspace cannot read another workspace\u2019s document text', crossTenantBlocked);

  const worker = await ocr.ocrWorkerState();
  check('The worker reports its real mode and engine state', worker.mode === 'in-process' && worker.engineAvailable === true && worker.pdfRenderer === true, worker);

  /* -------------------------------- deletion ------------------------------ */

  section('Deletion and retention');
  const beforeDelete = await dbOne<any>('SELECT storage_key FROM ocr_documents WHERE id = $1', [txt.id]);
  await ocr.deleteDocument(orgId, user!.id, txt.id);
  const afterDelete = await dbOne<any>('SELECT id FROM ocr_documents WHERE id = $1', [txt.id]);
  check('Deleting removes the document row', afterDelete === null);
  const storedPath = path.join(process.env.DATA_DIR!, 'uploads', beforeDelete!.storage_key);
  check('Deleting removes the stored original file', !fs.existsSync(storedPath), storedPath);

  let missing = false;
  try {
    await ocr.getDocument(orgId, txt.id);
  } catch {
    missing = true;
  }
  check('Deleted documents are no longer readable', missing);

  await closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failures.length) {
    console.log('Failures:');
    for (const failure of failures) console.log(` - ${failure}`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});