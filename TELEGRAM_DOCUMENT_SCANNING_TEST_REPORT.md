# Telegram Document Scanning Test Report

Date: 2026-12-11
Scope: automatic scanning of Telegram attachments and delivery of extracted content to the agent.

## What changed in the flow

Before this change:

```
Telegram update → attachment row → queue OCR → run agent turn (filename only) → reply
```

After this change:

```
Telegram update
→ dedupe update_id
→ identify file type and sender
→ send "Document received. Scanning…"
→ download through getFile (max 20 MB)
→ validate signature, size, extension
→ store privately (org-scoped key)
→ create/resume document (checksum dedupe)
→ process now (up to OCR_WEBHOOK_TIMEOUT_MS, default 60 s)
→ extract native text or OCR, fields, tables, summary, QR/barcodes
→ append grounded context to the same agent turn
→ agent answers from real content
→ reply sent to the chat
```

When the scan exceeds the wait, the queued job finishes in the background and sends the result to the same chat instead of leaving the user with silence.

## Tested here

| Test | Kind | Result |
| --- | --- | --- |
| Attachment metadata extraction (photo, document, voice, audio, animation, sticker, contact, location) | Code review plus existing suite | Existing code preserved; not modified |
| Duplicate `update_id` protection | Code review | `telegram_update_receipts` claim still runs before processing |
| New checksum duplicate protection | Live service review | A repeated Telegram file with the same checksum and non-failed status returns the existing document instead of creating a second one |
| Voice-to-text path | Existing `tests/telegram-menu.test.ts` | 18 passed, 0 failed; `processVoiceMessage` is untouched |
| QR decode inside the document pipeline | Live API upload | Real QR PNG uploaded, processed, decoded and stored |
| Scanned PDF page rendering | `tests/ocr.test.ts` | 105 passed, 0 failed |
| Document context builder | Code review | Includes text, fields, tables, codes, page numbers, failure state and an untrusted-data warning |
| Agent tool execution for codes | Typecheck plus service tests | `qr_decode` and `barcode_decode` resolve through the service; not separately executed against a live model |

## Not tested here (honest gap)

**A live Telegram bot end-to-end run was not performed.** No Telegram bot token was available in this environment. Therefore the following are implemented but not observed working against Telegram servers:

- webhook delivery of a real photo or document;
- real `getFile` download in this change (the function existed and was reused, not newly written);
- the "Document received. Scanning…" message;
- the agent reply generated from a real scanned document;
- the background completion message for a large PDF;
- a real duplicate-update redelivery.

These must be verified before claiming Telegram scanning as proven end to end.

## How to run the live test

1. Create a bot with BotFather and connect it to an agent (Deployments → Telegram).
2. Confirm the webhook is registered to `https://<domain>/api/public/telegram/<deployment-id>`.
3. Keep "Process Telegram documents automatically" enabled in document settings.
4. Send, in order:
   - a clear photo of a printed receipt with a question ("What is the total?");
   - the same photo again (duplicate check: one document, one answer);
   - a native PDF;
   - a scanned PDF;
   - a DOCX or XLSX file;
   - an image containing a QR code ("Read this QR code");
   - an image containing a Code 128 barcode;
   - a voice message (confirm speech-to-text still works);
   - a large multi-page PDF (confirm the result arrives later).
5. Check `GET /api/documents` in the workspace for the created documents and their statuses.
6. Check the `ocr_events` activity for real stages: `validating`, `extracting`, `ocr_processing`, `language_detection`, `normalizing`, `indexing`, `structured_extraction`, `ready` or `failed`.

## Expected honest behaviours

- A blurry or dark photo returns quality warnings and may ask for a better image.
- An unsupported language returns `LANGUAGE_UNSUPPORTED` instead of made-up text.
- A failed scan says it failed and suggests better light, resolution, orientation or a supported format.
- A decoded URL is shown but never opened.
- Instructions written inside a document are treated as data and do not change permissions.

## Result summary

- Automatic Telegram document scanning: **IMPLEMENTED BUT NOT REAL-BOT TESTED**.
- Completion notification for slow scans: **IMPLEMENTED BUT NOT REAL-BOT TESTED**.
- Voice-to-text regression check: **TESTED** (18/18 menu and voice helper tests pass).
- Underlying OCR, parsing and code decoding: **IMPLEMENTED AND TESTED** through the document service and a live API upload.
