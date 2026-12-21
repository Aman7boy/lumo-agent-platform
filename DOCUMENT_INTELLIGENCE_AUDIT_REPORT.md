# Document Intelligence Audit Report

Date: 2026-12-11
Scope: Lumo AI Agent Builder (`nexus-agent-os`), Node.js + Express + TypeScript backend, React 19 client, PostgreSQL/Neon, Better Auth.
Method: code review of the OCR service, document routes, Telegram webhook, agent tool engine, job worker, migrations and tests, plus running the existing test suites.

This report describes what existed **before** the QR/barcode and automatic-Telegram work in this change, and what was found to be missing.

## Summary table (before this change)

| Area | Classification | Evidence |
| --- | --- | --- |
| Upload, signature validation, private storage | REAL AND FUNCTIONAL | `server/services/ocr/index.ts` `createDocument`, `validateSignature`, `storage()`; tenant key `orgs/<org>/documents/<id>/...` |
| Native PDF text extraction | REAL AND FUNCTIONAL | `server/services/ocr/native.ts` with `unpdf`; tested in `tests/ocr.test.ts` |
| DOCX parsing (headings, paragraphs, tables) | REAL AND FUNCTIONAL | `parseDocxHtml` with `mammoth`; tested |
| XLSX / CSV / TXT parsing | REAL AND FUNCTIONAL | `native.ts` with `exceljs`; tested |
| Scanned PDF OCR (render + OCR) | REAL AND FUNCTIONAL | `render.ts` renders pages with PDF.js + `@napi-rs/canvas`; tested with a generated image-only PDF |
| Self-hosted Tesseract OCR | REAL AND FUNCTIONAL | `providers/tesseract.ts`; real invoice fixture read; `eng`, `amh`, `tir` traineddata present, `orm` absent |
| External OCR HTTP adapter | REAL AND FUNCTIONAL | `providers/http.ts`; only active when `OCR_HTTP_URL` is configured |
| AI vision OCR adapter | REAL AND FUNCTIONAL (needs operator configuration) | `providers/ai-vision.ts`; requires a chosen vision provider/model and declared languages |
| Provider selection and fallback | REAL AND FUNCTIONAL | `registry.ts`; explicit primary/fallback, no silent fabrication |
| Language and script detection | PARTIALLY IMPLEMENTED | `languages.ts` detects Latin/Ethiopic script and gives heuristic language with confidence; Ethiopic language ambiguity is reported, not guessed |
| Classification and structured fields | PARTIALLY IMPLEMENTED | `extraction.ts` is rule based; AI extraction is optional. Heuristics can miss fields; missing values are stored as `null` |
| Table extraction | PARTIALLY IMPLEMENTED | Native DOCX tables are real; text-aligned heuristic tables are best effort |
| Document summarisation | PARTIALLY IMPLEMENTED | Extractive heuristic summary only; no abstractive model summary unless an AI provider answers |
| Document search | REAL AND FUNCTIONAL | Postgres full-text and `ILIKE` over pages, org scoped |
| Review, reprocess, delete, download | REAL AND FUNCTIONAL | `routes/documents.ts`, `ocr/index.ts`; tested |
| Tenant isolation | REAL AND FUNCTIONAL | `org_id` on every table, RLS policies, `withTenant`; tested with a second organization |
| Background jobs | REAL AND FUNCTIONAL | `jobs.ts` worker, retries with backoff, `ocr.process` handler |
| QR code decoding | NOT IMPLEMENTED | No decoder library or module existed |
| Barcode decoding | NOT IMPLEMENTED | No decoder library or module existed |
| Image preprocessing (quality, grayscale, contrast, upscale) | NOT IMPLEMENTED | Images were passed to the OCR engine unchanged |
| Deskew / perspective correction | NOT IMPLEMENTED | No transform, and no honest limitation was documented before |
| Handwriting recognition | NOT IMPLEMENTED | No trained handwriting model |
| Telegram attachment metadata | REAL AND FUNCTIONAL | `deployments.ts` extracts photos and documents, records `telegram_attachments`, dedupes `update_id` |
| Automatic Telegram scanning | PARTIALLY IMPLEMENTED | `queueTelegramAttachment` existed but was **off by default** and ran after the agent turn, so the agent replied from a filename, not from the document |
| Telegram result notification for long scans | NOT IMPLEMENTED | No completion message was sent |
| Agent tools for documents | REAL AND FUNCTIONAL | `document_search`, `document_get_extracted_text`, `document_extract_fields`, `document_ask_question`, `document_compare`, `document_reprocess` and others, registered in migration 014 and executed in `tool-engine.ts` |
| Agent tools for QR/barcode | NOT IMPLEMENTED | No tool existed |
| Web document UI (inbox, detail, text, fields, tables, events, review, reprocess, download) | REAL AND FUNCTIONAL | `src/pages/documents.tsx` |
| Web UI for codes | NOT IMPLEMENTED | No tab or field existed |
| Malware scanning | NOT IMPLEMENTED | No antivirus engine. Boundaries were size, signature validation and no execution of files |

## Existing fake or misleading behaviour found

1. **The Telegram agent did not read attachments.** The file was queued for OCR, but the agent turn ran immediately with `Document: name (bytes)`. The user got a reply that could look like document understanding while the content was not used.
2. **Automatic Telegram scanning was disabled by default** (`automaticTelegram: false`), so most workspaces never scanned an attachment.
3. **QR and barcode images were described as "unsupported" or produced no code result**, even though the product promised scanning.
4. **No quality warning existed for blurry or small images.** Tesseract returned whatever it returned.

No code path was found that invented OCR text. Failure paths in `processDocumentJob` already marked a document `failed` with a failure code.

## What this change adds

- Real local QR and 1D barcode decoding with ZXing, stored as a document extraction, exposed as agent tools and in the web UI.
- Honest image quality analysis and preprocessing before Tesseract.
- Automatic Telegram scanning on by default, with the extracted content injected into the same agent turn, plus background notification when a scan is slow.
- Telegram duplicate-file protection by checksum.
- A migration for the new `codes` extraction kind and the three new tools.

See `DOCUMENT_INTELLIGENCE_IMPLEMENTATION_REPORT.md` for the implementation status of each item.
