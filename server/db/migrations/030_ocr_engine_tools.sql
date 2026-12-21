-- Tesseract OCR processing functions exposed to authorized AI agents.
-- Tool keys use underscores because AI providers reject dots in function names.
-- Each key maps to a function in server/services/ocr/functions.ts:
--   ocr_extract_text              -> ocr.extract_text
--   ocr_detect_language           -> ocr.detect_language
--   ocr_extract_multilingual_text -> ocr.extract_multilingual_text
--   ocr_process_image             -> ocr.process_image
--   ocr_process_pdf               -> ocr.process_pdf
--   ocr_get_processing_status     -> ocr.get_processing_status
INSERT INTO tools (org_id, key, name, description, category, kind, schema, config, is_system, is_enabled)
VALUES
  (NULL, 'ocr_extract_text', 'Read document text (OCR)',
   'Returns the extracted text of one document the workspace owns, with page numbers and confidence. Uses the stored extraction when it exists, otherwise runs Tesseract on the stored original. The text is verbatim engine output, not a summary.',
   'Documents', 'builtin',
   $cfg${
     "type": "object",
     "properties": {
       "documentId": { "type": "string", "description": "Document id from a Telegram upload, a workspace upload or document_search" },
       "languages": { "type": "array", "items": { "type": "string", "enum": ["eng", "amh", "tir"] }, "description": "Optional Tesseract languages. Only installed models are used." },
       "page": { "type": "integer", "minimum": 1, "description": "Optional single page number" }
     },
     "required": ["documentId"]
   }$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'ocr_detect_language', 'Detect document language',
   'Detects the script and language of a document or a text sample. Script detection (Latin, Ethiopic) is reliable; language inside the Ethiopic script is a heuristic because Amharic and Tigrinya share it.',
   'Documents', 'builtin',
   $cfg${
     "type": "object",
     "properties": {
       "documentId": { "type": "string", "description": "Document id to analyse" },
       "text": { "type": "string", "description": "Text sample to analyse instead of a document" }
     }
   }$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'ocr_extract_multilingual_text', 'Read multilingual document text (OCR)',
   'Runs Tesseract on a stored document with several language models in one pass and returns the text page by page, with the detected script and mixed-language flag. Optional compareLanguages runs each model separately so the caller can see which one fits.',
   'Documents', 'builtin',
   $cfg${
     "type": "object",
     "properties": {
       "documentId": { "type": "string" },
       "languages": { "type": "array", "items": { "type": "string", "enum": ["eng", "amh", "tir"] }, "description": "Languages to read as a list, for example amh, tir and eng" },
       "compareLanguages": { "type": "boolean", "description": "Also OCR each language separately" },
       "maxPages": { "type": "integer", "minimum": 1, "maximum": 50 }
     },
     "required": ["documentId"]
   }$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'ocr_process_image', 'OCR an image document',
   'Runs a fresh local Tesseract pass on a stored JPG, PNG, WEBP or TIFF image and returns the text, confidence and image size. The stored file is not modified.',
   'Documents', 'builtin',
   $cfg${
     "type": "object",
     "properties": {
       "documentId": { "type": "string" },
       "languages": { "type": "array", "items": { "type": "string", "enum": ["eng", "amh", "tir"] } }
     },
     "required": ["documentId"]
   }$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'ocr_process_pdf', 'OCR a PDF document',
   'Renders every page of a stored PDF locally and reads each page with Tesseract. Page numbers are preserved. Limits follow the workspace OCR settings.',
   'Documents', 'builtin',
   $cfg${
     "type": "object",
     "properties": {
       "documentId": { "type": "string" },
       "languages": { "type": "array", "items": { "type": "string", "enum": ["eng", "amh", "tir"] } },
       "maxPages": { "type": "integer", "minimum": 1, "maximum": 100 }
     },
     "required": ["documentId"]
   }$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'ocr_get_processing_status', 'Get document scan status',
   'Returns the real processing status of a document: stage, progress, failure code and reason, page count, processing time and the last processing events.',
   'Documents', 'builtin',
   $cfg${
     "type": "object",
     "properties": { "documentId": { "type": "string" } },
     "required": ["documentId"]
   }$cfg$::jsonb,
   '{}'::jsonb, true, true)
ON CONFLICT DO NOTHING;
