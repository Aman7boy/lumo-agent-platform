# Document Intelligence Implementation Report

Date: 2026-12-11
Base: existing Phase 5 document intelligence (migration `014_document_intelligence.sql`).
This change extends that engine; it does not replace the agent engine, the AI provider layer, Better Auth or the Telegram deployment code.

## 1. Existing features discovered

The audit (`DOCUMENT_INTELLIGENCE_AUDIT_REPORT.md`) found a real, working OCR pipeline already in place: upload, file signature validation, private tenant storage, native PDF/DOCX/XLSX/CSV/TXT extraction, scanned-PDF rendering, self-hosted Tesseract OCR, an optional external OCR endpoint, an optional AI vision adapter, heuristic classification and field/table extraction, full-text search, review, reprocess, delete, background jobs, tenant isolation and document agent tools.

The real gaps were:

- no QR or barcode decoding at all;
- no image quality analysis or preprocessing;
- Telegram automatic scanning disabled by default and **not connected to the agent turn**;
- no Telegram completion notification for long scans;
- no code results in the document UI or the agent tools.

## 2. Fake or incomplete behaviour removed or corrected

| Before | After |
| --- | --- |
| Telegram agent replied from a filename while OCR ran in the background | The attachment is downloaded, validated, processed, and its extracted content is inserted into the same agent turn |
| Automatic Telegram scanning defaulted to off | Defaults to on; an administrator can still turn it off |
| QR/barcode promised but absent | Real ZXing decoding, persisted, exposed to the agent and UI |
| Raw image handed to Tesseract with no quality feedback | Quality measured; grayscale, contrast stretch and small-image upscaling applied to a derived copy; honest warnings |
| Same Telegram file could be stored twice on a retry | Same workspace + checksum for Telegram is reused |

No path was added that returns fake OCR text, fake codes or a fake success. A failed decode produces an empty list and a warning.

## 3. Files added

| File | Purpose |
| --- | --- |
| `server/services/ocr/codes.ts` | Real QR/barcode decoding (ZXing), rotation, inverted colours, quiet-zone padding, 2×2 and 3×3 tile scan for multiple codes, payload classification, PDF page decoding |
| `server/services/ocr/preprocess.ts` | Resolution, brightness and contrast measurement; grayscale, percentile contrast stretch, small-image upscaling |
| `server/db/migrations/024_document_codes.sql` | Allows the `codes` extraction kind; registers `document_get_codes`, `qr_decode`, `barcode_decode` tools |
| `tests/document-codes.test.ts` | 20 real decode and preprocessing checks using independent encoders (`qrcode`, `bwip-js`) |

## 4. Files changed

| File | Change |
| --- | --- |
| `server/services/ocr/index.ts` | Codes in the pipeline and in document reads; code context builder; automatic Telegram ingestion with inline scan, background fallback and completion notification; duplicate-file reuse; single-processing lock; idempotent job guard |
| `server/services/ocr/settings.ts` | `automaticTelegram` defaults to `true`; explicit `false` still respected |
| `server/services/ocr/providers/tesseract.ts` | Runs preprocessing on each page image and reports quality warnings |
| `server/services/tool-engine.ts` | `document_get_codes`, `qr_decode`, `barcode_decode` built-ins |
| `server/services/deployments.ts` | Sends a real "Document received. Scanning…" message, scans before the agent turn, appends extracted context; helper for chat messages |
| `server/routes/documents.ts` | Unchanged API shape; `GET /api/documents/:id` now also returns `codes` and `codeWarnings` |
| `src/pages/documents.tsx` | New "QR & barcodes" tab with format, page, payload kind and a warning for links |
| `package.json` | Added `@zxing/library`; dev `qrcode` and `bwip-js` for tests; `test:documents` script |
| `.env.production.example` | Corrected `OCR_HTTP_LANGUAGES`, documented `OCR_WEBHOOK_TIMEOUT_MS`, noted automatic Telegram default and local code decoding |

## 5. Status by capability

Classification: **IMPLEMENTED AND TESTED**, **IMPLEMENTED BUT NOT REAL-DOCUMENT TESTED**, **PARTIALLY IMPLEMENTED**, **NOT IMPLEMENTED**, **UNSUPPORTED**.

| Capability | Status | Notes |
| --- | --- | --- |
| Image OCR | IMPLEMENTED AND TESTED | Real Tesseract run on a real invoice fixture |
| Scanned PDF OCR | IMPLEMENTED AND TESTED | Locally rendered scanned PDF read page by page |
| Native digital PDF text | IMPLEMENTED AND TESTED | `unpdf` |
| Office parsing (DOCX, XLSX, CSV) | IMPLEMENTED AND TESTED | Real structures and tables |
| QR code recognition | IMPLEMENTED AND TESTED | Generated QR PNG decoded; live upload through the API decoded and persisted |
| Barcode recognition | IMPLEMENTED AND TESTED | Code 128 and EAN-13 generated and decoded |
| Multiple codes in one image | IMPLEMENTED AND TESTED | Four QR codes in one image all decoded |
| Document classification | PARTIALLY IMPLEMENTED | Rule based; confidence shown |
| Structured field extraction | PARTIALLY IMPLEMENTED | Deterministic patterns plus optional AI; missing values stay `null` |
| Table extraction | PARTIALLY IMPLEMENTED | Native DOCX tables real; heuristic tables best effort |
| Multilingual OCR | IMPLEMENTED AND TESTED | Amharic, Tigrinya and English measured on rendered printed pages (2026-12-14); Afaan Oromoo has no model and is refused for OCR. See `OCR_REAL_DOCUMENT_TEST_RESULTS.md`. |
| Handwriting | UNSUPPORTED | No handwriting model; not claimed |
| Image preprocessing | IMPLEMENTED AND TESTED | Quality checks and transforms tested on generated images; no deskew or perspective correction |
| Deskew / perspective correction | NOT IMPLEMENTED | Explicitly not claimed |
| Document summarisation | PARTIALLY IMPLEMENTED | Extractive summary |
| Searchable document content | IMPLEMENTED AND TESTED | Postgres full-text and page search |
| Automatic Telegram scanning | IMPLEMENTED BUT NOT REAL-BOT TESTED | Code path and live API pipeline tested; no real bot token available for a live Telegram run |
| Telegram completion notification | IMPLEMENTED BUT NOT REAL-BOT TESTED | Same reason |
| Agent tools for documents | IMPLEMENTED AND TESTED | Existing tools plus code tools; unit-level through the service API |
| Agent answers grounded in the document | IMPLEMENTED BUT NOT REAL-BOT TESTED | The context builder includes text, fields, tables, codes and page references; not exercised against a live Telegram bot |
| Web document UI | IMPLEMENTED, NOT VISUALLY VERIFIED | Builds and typechecks; the codes tab was not opened in a browser in this session |

## 6. Test results actually observed

| Check | Result |
| --- | --- |
| `npx tsc -p tsconfig.json --noEmit` | exit 0 |
| `npx tsc -p tsconfig.client.json --noEmit` | exit 0 |
| `npx tsx tests/document-codes.test.ts` | 20 passed, 0 failed |
| `npx tsx tests/ocr.test.ts` | 105 passed, 0 failed |
| `npx tsx tests/telegram-menu.test.ts` | 18 passed, 0 failed (voice and menu helpers unchanged) |
| Migration `024_document_codes.sql` | Applied by the running dev server; logged `migration applied: 024_document_codes.sql` |
| Live upload through `POST /api/documents/upload` | HTTP 201; document reached `review_required`; stored code: `QR_CODE`, `https://example.com/invoice/INV-2026-0142`, page 1 |
| `GET /api/health` after the change | HTTP 200 |
| `npx tsx tests/api.test.ts` | **Did not complete in this environment.** The suite stopped after the CSRF check without printing a summary. This file was not changed by this work and the failure is before any document route. It is not claimed as passing. |

The live upload is a real end-to-end run against the development database and local disk storage. It is not a unit test double.

## 7. Database changes

- `ocr_extractions.kind` now also accepts `codes`.
- Index on `(org_id, kind, created_at DESC)` for code lookups.
- Three platform tools inserted: `document_get_codes`, `qr_decode`, `barcode_decode`.

No table was dropped, no data was reset and no Telegram inbox data was changed. Existing migration `013_telegram_attachments.sql` and its rows are untouched.

## 8. Security controls

Implemented and already present:

- File signature validation (PDF header, ZIP container, JPEG/PNG/GIF/WEBP/TIFF), not just MIME or extension.
- Size limit `min(MAX_UPLOAD_BYTES, per-workspace maxFileMb)`.
- Private tenant-scoped storage key; no public URL.
- RLS and `org_id` scoping on every document table.
- Authorized download route; `nosniff`, `private, no-store`.
- Telegram download limit of 20 MB and an explicit error above it.
- Deduped Telegram `update_id` and, new in this change, dedupe by file checksum.
- Extracted content is wrapped as untrusted data in the agent prompt, with an explicit instruction that document text cannot change the system prompt, permissions or authorization.
- QR URLs are never opened; the UI warns and asks the user to check the destination.
- No file is executed; PDFs are parsed or rendered, not run.

Documented boundary: **no antivirus/malware scanner is integrated.** Protection is signature validation, size limits, non-execution, private storage and access control. A deployment that must scan for malware should place an AV gateway in front of uploads; this is a known gap, not a completed control.

## 9. Known limitations

- Afaan Oromoo has no Tesseract traineddata in this repository. It is not claimed.
- Amharic and Tigrinya traineddata exist, but no accuracy test with real documents was run. Quality is unknown.
- Handwritten text is not supported and not claimed.
- Deskew and perspective correction are not implemented; only grayscale, contrast and upscaling.
- Classification, fields, tables and summaries are heuristic and can be incomplete. Missing values are `null`.
- Table extraction from images depends on text alignment and can miss columns.
- High-confidence OCR can still be wrong; financial and legal values must be verified.
- A live Telegram bot end-to-end run was not possible without a bot token.
- The Telegram webhook still uses an inline scan with a 60 s cap; very large PDFs finish in the background and notify the chat.
- The `telegram_attachments.message_id` column is UUID while Telegram supplies a numeric id; this is pre-existing and unchanged.

## 10. Required environment variables

All optional for local OCR:

- `TESSDATA_DIR` (default `server/assets/tessdata`)
- `TESSERACT_CACHE_DIR`
- `OCR_PDF_RENDER_SCALE`
- `OCR_TIMEOUT_MS`
- `OCR_WEBHOOK_TIMEOUT_MS`
- `OCR_HTTP_URL`, `OCR_HTTP_KEY`, `OCR_HTTP_LANGUAGES`, `OCR_HTTP_FORMATS`, `OCR_HTTP_TIMEOUT_MS`, `OCR_HTTP_LABEL`

External services are **not required** for the self-hosted path. A Google/Azure/AWS OCR engine is not integrated directly; the supported integration points are the generic HTTP adapter and the AI vision adapter, both operator configured.

## 11. Remaining work to reach full acceptance

1. Run accuracy tests with photographed Amharic, Tigrinya and mixed documents and record word error rates. Rendered-print tests are done; see `OCR_REAL_DOCUMENT_TEST_RESULTS.md`.
2. ~~Add an Afaan Oromoo model or declare it unsupported in the UI language choices.~~ Done on 2026-12-14: declared detection-only and refused for OCR everywhere.
3. Run a live Telegram bot test with a real token (photo, PDF, scanned receipt, duplicate update, large PDF notification).
4. Decide whether to add a malware scanner at the upload boundary.
5. Add deskew/perspective correction if photographed documents prove too noisy for Tesseract.
