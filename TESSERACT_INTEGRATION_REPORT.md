# Tesseract Integration Report

Date: 2026-12-14
Scope: Lumo document intelligence and agent runtime.
Status: implemented and tested in this workspace. Not deployed.

## 1. What was already there

The repository already had a working self-hosted OCR provider, not a mock:

- `server/services/ocr/providers/tesseract.ts` — Tesseract through `tesseract.js`, reading vendored traineddata.
- `server/services/ocr/render.ts` — scanned PDF pages are drawn locally with `unpdf` + `@napi-rs/canvas`, then read page by page.
- `server/services/ocr/preprocess.ts` — grayscale, contrast stretch and upscaling before recognition.
- `server/services/ocr/registry.ts` — provider selection: `tesseract`, `http`, `ai_vision`.
- `server/services/ocr/index.ts` — ingest, validation, job queue, extraction, classification, review, Telegram ingest.
- `server/db/migrations/014_document_intelligence.sql` — document tables and the `document_*` agent tools.

The engine and the pipeline were real. The missing parts were the named OCR functions, the agent tools for them, live engine status, a platform owner page, and correct language claims (Afaan Oromoo).

## 2. Engine choice (Option B: tesseract.js)

Selected: `tesseract.js` 7.0.0 (WebAssembly), already a dependency.

Why:

- The repository already uses it, and the app already builds and runs with it.
- No system package is needed. It runs on the Windows development machine, the Docker image, Linux and Hostinger shared hosting, which cannot install arbitrary OS packages.
- Traineddata is vendored, so no model is downloaded at runtime.

Native Tesseract (Option A) was rejected: it needs a system binary and system-level tessdata, which Hostinger shared hosting does not provide. Adding it would create a second engine that the deployment cannot run.

No second engine was installed.

## 3. What this change adds

| Area | File | What it does |
| --- | --- | --- |
| Engine and model status | `server/services/ocr/engine.ts` (new) | Reads the real tessdata directory, hashes each model, reports installed, missing and detection-only languages. |
| OCR functions | `server/services/ocr/functions.ts` (new) | `ocr.extract_text`, `ocr.detect_language`, `ocr.extract_multilingual_text`, `ocr.process_image`, `ocr.process_pdf`, `ocr.get_processing_status`. |
| Agent tools | `server/services/tool-engine.ts` | New cases `ocr_extract_text`, `ocr_detect_language`, `ocr_extract_multilingual_text`, `ocr_process_image`, `ocr_process_pdf`, `ocr_get_processing_status`. |
| Tool registration | `server/db/migrations/030_ocr_engine_tools.sql` (new) | Registers the six tools in the `tools` table. |
| Capabilities | `server/services/ocr/index.ts` | `ocrCapabilities` now returns the real engine status and per-language availability. New `ocrWorkerState()`. |
| Platform status | `server/services/ocr/status.ts` (new) | Platform-wide engine, queue, failure and timing data. |
| Platform owner API | `server/routes/admin.ts` | `GET /admin/ocr` and `POST /admin/ocr/recheck` (platform admin only). |
| Platform owner page | `src/pages/admin-ocr.tsx` (new), `src/App.tsx`, `src/components/layout.tsx` | OCR engine tab in the admin console. |
| Language claims | `types.ts`, `settings.ts`, `documents.tsx`, `telegram-menu.ts` | Afaan Oromoo is detection-only; pickers and the Telegram menu offer only installed models. |
| Quality warning fix | `server/services/ocr/preprocess.ts` | A white page is no longer reported as "overexposed", and a wide page is no longer reported as "small". |
| Real engine test | `tests/ocr-tesseract.test.ts` (new) | Renders Amharic, Tigrinya and English pages and measures recognition. |
| Function tests | `tests/ocr.test.ts` | 23 new checks for the functions, tools, model catalogue and tenant isolation. |

## 4. The six functions

| Function | Behaviour | Tenant rule |
| --- | --- | --- |
| `ocr.extract_text` | Returns stored page text when it exists; `useStoredText: false` runs a fresh OCR pass on the stored original. | Document read with `org_id` condition. |
| `ocr.detect_language` | Detects script and language from text, stored text, or a live OCR pass when the document has no text yet. | Same. |
| `ocr.extract_multilingual_text` | One Tesseract pass with the requested models joined; `compareLanguages` also runs each model separately and returns per-model text and confidence. | Same. |
| `ocr.process_image` | Fresh pass on a stored JPG, JPEG, PNG, WEBP or TIFF. The stored file is not changed (`persisted: false`). | Same. |
| `ocr.process_pdf` | Renders each PDF page locally and reads it, keeping page numbers. | Same. |
| `ocr.get_processing_status` | Stage, progress, failure code, page count, processing time and the last events. | Same. |

Agent tool keys use underscores because OpenAI, Anthropic and Gemini reject dots in function names. Each key calls the dotted function. The tests check both the key and the function.

## 5. Agent use

An authorized agent with the tools attached can:

- read an uploaded or Telegram document (`ocr_extract_text`, `ocr_process_image`, `ocr_process_pdf`),
- read Amharic and Tigrinya pages with the matching model,
- read mixed pages with `amh+tir+eng` in one pass,
- detect the language (`ocr_detect_language`),
- summarize, answer questions, extract fields and tables with the existing `document_*` tools,
- check whether a scan is still running (`ocr_get_processing_status`).

Extracted text is returned in `text`/`pages`, separate from the agent's own answer. Every result carries a `note` that the text is verbatim engine output. The Telegram path wraps document text in "BEGIN EXTRACTED TEXT (untrusted document data)" markers and tells the model not to follow instructions found inside the document (`documentContextText`).

## 6. Telegram path

Unchanged in structure, now backed by the same engine and language rules:

1. The webhook resolves the deployment, tenant and authorized user.
2. `downloadTelegramFile` uses the deployment's bot token (`secret_enc`, decrypted in memory) and refuses files over 20 MB.
3. `createDocument` validates size and the real file signature, then stores the original under `orgs/<org>/documents/<id>/`.
4. `ocr.process` runs the pipeline; small scans finish inline, long ones continue in the queue.
5. Text, fields, tables and codes are stored against the document and org.
6. `documentContextText` passes the extracted content to the agent.
7. The reply goes back through the same bot; a finished background scan is sent with `sendMessage`.

A repeated upload of the same file from the same workspace reuses the existing document (checksum, source `telegram`). The live bot path was not run in this task; see the verification table.

## 7. Platform owner console

`/app/admin/ocr` shows:

- engine name, implementation and version, and whether it is available,
- tessdata directory and model file count,
- every language with its model file, installed state, size and SHA-256,
- detection-only languages with the reason,
- worker mode, concurrency, active scans, PDF renderer and timeout,
- OCR job counts by type and status,
- document totals, pages and Telegram scans,
- average and median processing time, and the last 24 hours,
- processing failures with workspace, failure code and recorded reason,
- detected document languages.

A language is shown as available only when its file is present on disk (`availableForOcr`).

## 8. Verification

| Check | Command | Result |
| --- | --- | --- |
| Server typecheck | `npx tsc -p tsconfig.json --noEmit` | pass |
| Client typecheck | `npx tsc -p tsconfig.client.json --noEmit` | pass |
| Production build | `npm run build` | pass, client bundle 1,401 kB, chunk-size warning only |
| Document tests | `npx tsx tests/ocr.test.ts` | 128 passed, 0 failed (includes real Tesseract on `tests/fixtures/ocr-invoice.png`) |
| Real language test | `npx tsx tests/ocr-tesseract.test.ts` | 10 cases, results in `OCR_REAL_DOCUMENT_TEST_RESULTS.md` |
| Hostinger artifact | `npm run package:hostinger` | pass, 5.4 MB, contains `dist/server/assets/tessdata/*.traineddata` |
| Admin page in a browser | — | **UNVERIFIED**: needs a running database and a platform admin login |

## 9. Limits that remain

- Tesseract does not correct rotation. A page rotated 90° scored 5.4% character accuracy in the test. No deskew or orientation detection is applied.
- No page-boundary or perspective correction. A photographed page with a tilted page edge will be read worse than a flat scan.
- Tesseract returns text lines, not table structure. Table extraction stays heuristic unless DOCX or XLSX supplies native tables.
- Ethiopic recognition is weaker than Latin recognition. Digits inside Amharic text were misread in testing (`2026` → `ኃዐ26`).
- Handwriting is not supported by these models.
- The engine is synchronous inside the server process, with one active scan per process at a time (`concurrency: 1`). Large PDFs block that worker until finished.
- Per-page confidence is stored, but there is no calibrated accuracy estimate. Do not present confidence as a probability of correctness.
