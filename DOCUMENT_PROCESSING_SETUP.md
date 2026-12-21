# Document Processing Setup

This guide covers the document intelligence and scanning system in Lumo: OCR, native parsing, QR/barcode decoding, the web inbox and automatic Telegram scanning.

## 1. What runs where

| Piece | Default | Configuration |
| --- | --- | --- |
| OCR engine | Self-hosted Tesseract via `tesseract.js` | `TESSDATA_DIR`, `TESSERACT_CACHE_DIR` |
| Language models | `eng`, `amh`, `tir` in `server/assets/tessdata` | Add `.traineddata` files or set `TESSDATA_DIR` |
| Scanned PDF rendering | Local PDF.js + `@napi-rs/canvas` | `OCR_PDF_RENDER_SCALE` (default 2) |
| QR and barcode decoding | Local ZXing, no network | None |
| External OCR endpoint | Off | `OCR_HTTP_URL`, `OCR_HTTP_KEY`, `OCR_HTTP_LANGUAGES`, `OCR_HTTP_FORMATS`, `OCR_HTTP_TIMEOUT_MS`, `OCR_HTTP_LABEL` |
| AI vision OCR | Off | Choose a vision provider and model in the workspace document settings |
| Storage | Local disk under `DATA_DIR/uploads` or configured object storage | Existing storage configuration |
| Jobs | Built-in Postgres job worker | `JOBS_ENABLED`, `JOBS_POLL_MS` |

No paid OCR service is required. The self-hosted path handles images, photos and scanned PDFs.

## 2. Install and migrate

```bash
npm ci
npm run migrate
```

Migration `024_document_codes.sql` adds the `codes` extraction kind and three tools. It is additive and does not reset data.

Start the app in development:

```bash
npm run dev
```

In production the API process must stay up so the job worker can process documents. If jobs are disabled, documents stay `queued` until a worker runs.

## 3. Environment variables

```bash
# Optional: where .traineddata files live
TESSDATA_DIR=/app/server/assets/tessdata

# Optional: writable cache for the Tesseract worker
TESSERACT_CACHE_DIR=/tmp/tesseract-cache

# OCR timeout for one provider call
OCR_TIMEOUT_MS=120000

# How long a Telegram webhook waits for a scan before continuing in background
OCR_WEBHOOK_TIMEOUT_MS=60000

# PDF page render scale (2 ≈ 144 DPI)
OCR_PDF_RENDER_SCALE=2

# Optional external OCR endpoint (files leave the server when this is set)
# OCR_HTTP_URL=https://ocr.example.com/recognize
# OCR_HTTP_KEY=...
# OCR_HTTP_LANGUAGES=eng,amh
# OCR_HTTP_FORMATS=image,pdf
# OCR_HTTP_TIMEOUT_MS=60000
# OCR_HTTP_LABEL=External OCR
```

Keep keys in the environment or the secret store. Never commit them.

## 4. Workspace settings

Open **Documents → Settings**. Available options:

- Enable document processing.
- Primary and fallback OCR provider (`auto`, `tesseract`, `http`, `ai_vision`, or `none` for fallback).
- Process Telegram documents automatically. **On by default.**
- Default languages and maximum file size and PDF pages.
- Automatic classification, field extraction and review requirement.
- Vision provider, model and declared languages for the AI vision adapter.

An OCR provider is shown as available only when its configuration and models are actually present.

## 5. Telegram setup

1. Create a Telegram deployment for an agent and set the webhook. The app registers `https://<your-domain>/api/public/telegram/<deployment-id>`.
2. In document settings, keep "Process Telegram documents automatically" enabled.
3. Send a photo, PDF, DOCX, XLSX, CSV, TXT or an image containing a QR code or barcode.
4. The bot replies "Document received. Scanning and extracting its contents…" and then answers with the real content.
5. A scan that exceeds `OCR_WEBHOOK_TIMEOUT_MS` continues in the background and the finished result is sent to the same chat.

Voice messages still use the existing speech-to-text path and are not changed.

## 6. Web usage

Open `/app/documents`:

- Upload a file and watch its status.
- Open a document to see extracted text per page, fields, tables, QR/barcode results and activity.
- Review or correct language, category, page text and fields.
- Reprocess with a different language.
- Download the original privately or delete it.

## 7. QR and barcode behaviour

- Decoding is local. Payloads are shown exactly as decoded.
- Supported formats include QR Code, Data Matrix, PDF417, Aztec, EAN-13, EAN-8, UPC-A, UPC-E, Code 128, Code 39, Code 93, ITF and Codabar.
- Several codes in one photo are found by scanning overlapping tiles.
- Links are never opened. The UI marks a URL and asks the user to check the destination.
- An image without a code returns an empty list, not invented content.

## 8. Security notes

- Original files are immutable and stored privately per organization.
- File signatures are validated; size is limited per workspace.
- Extracted text is treated as untrusted data in agent prompts.
- Document content cannot grant permissions or approve actions.
- No antivirus scanner is integrated. Use an AV gateway in front of uploads if your policy requires malware scanning.

## 9. Troubleshooting

| Symptom | Cause | Action |
| --- | --- | --- |
| `No available OCR provider...` | No traineddata, or languages not supported | Check `server/assets/tessdata`; install the model or choose a supported language |
| `LANGUAGE_UNSUPPORTED` | Requested language has no model | Use `eng`, `amh` or `tir`, or configure an external endpoint |
| Document stays `queued` | Job worker not running | Start the API process or enable jobs |
| `PASSWORD_PROTECTED` | PDF is encrypted | Remove the password and upload again |
| Empty text but a QR code found | The page is only a code | The code result is still stored; open the QR & barcodes tab |
| Low-confidence review status | OCR confidence below 0.6 or review required in settings | Review the text and fields, or rescan with better light and resolution |
| Telegram says the scan is in progress | Scan exceeded the webhook wait | The result arrives in the chat when done |
