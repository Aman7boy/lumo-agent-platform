-- Phase 5: OCR & multilingual document intelligence.
-- Original files stay in private object storage; extracted text and structured
-- results are stored separately, scoped to the organization.

CREATE TABLE IF NOT EXISTS ocr_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  source text NOT NULL DEFAULT 'upload' CHECK (source IN ('upload', 'telegram', 'api')),
  telegram_attachment_id uuid,
  name text NOT NULL,
  mime_type text,
  size_bytes bigint NOT NULL DEFAULT 0,
  storage_key text NOT NULL,
  checksum text,
  format text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN (
    'uploaded', 'queued', 'validating', 'extracting', 'ocr_processing',
    'language_detection', 'normalizing', 'classifying', 'structured_extraction',
    'indexing', 'ready', 'review_required', 'failed'
  )),
  failure_code text,
  status_error text,
  language text,
  language_confidence real,
  languages jsonb NOT NULL DEFAULT '[]'::jsonb,
  script text,
  mixed_language boolean NOT NULL DEFAULT false,
  language_method text,
  language_override text,
  page_count integer NOT NULL DEFAULT 0,
  ocr_provider text,
  processing_ms integer,
  classification text,
  classification_confidence real,
  reviewed_at timestamptz,
  reviewed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ocr_documents_org_idx ON ocr_documents (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ocr_documents_status_idx ON ocr_documents (org_id, status);
CREATE INDEX IF NOT EXISTS ocr_documents_checksum_idx ON ocr_documents (org_id, checksum);

CREATE TABLE IF NOT EXISTS ocr_document_pages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES ocr_documents(id) ON DELETE CASCADE,
  page_number integer NOT NULL,
  text text NOT NULL DEFAULT '',
  char_count integer NOT NULL DEFAULT 0,
  ocr_used boolean NOT NULL DEFAULT false,
  ocr_confidence real,
  width integer,
  height integer,
  blocks jsonb,
  language text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, page_number)
);
CREATE INDEX IF NOT EXISTS ocr_pages_doc_idx ON ocr_document_pages (document_id, page_number);
CREATE INDEX IF NOT EXISTS ocr_pages_org_idx ON ocr_document_pages (org_id);
CREATE INDEX IF NOT EXISTS ocr_pages_fts_idx ON ocr_document_pages
  USING gin (to_tsvector('simple', text));

CREATE TABLE IF NOT EXISTS ocr_extractions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES ocr_documents(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('classification', 'fields', 'tables', 'summary')),
  schema jsonb,
  result jsonb NOT NULL DEFAULT '{}'::jsonb,
  provider text,
  method text,
  confidence real,
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'review_required', 'error')),
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ocr_extractions_doc_idx ON ocr_extractions (document_id, kind, created_at DESC);
CREATE INDEX IF NOT EXISTS ocr_extractions_org_idx ON ocr_extractions (org_id);

CREATE TABLE IF NOT EXISTS ocr_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES ocr_documents(id) ON DELETE CASCADE,
  stage text NOT NULL,
  level text NOT NULL DEFAULT 'info' CHECK (level IN ('info', 'warn', 'error')),
  message text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ocr_events_doc_idx ON ocr_events (document_id, created_at DESC);

-- Tenant isolation and grants for the new tables.
DO $grants$
BEGIN
  EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON ocr_documents, ocr_document_pages, ocr_extractions, ocr_events TO nexus_app';
EXCEPTION WHEN OTHERS THEN
  NULL;
END
$grants$;

DO $policies$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['ocr_documents', 'ocr_document_pages', 'ocr_extractions', 'ocr_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I FOR ALL TO nexus_app '
      'USING (org_id = app_current_org() OR app_is_platform_admin()) '
      'WITH CHECK (org_id = app_current_org() OR app_is_platform_admin())', tbl);
  END LOOP;
END
$policies$;

-- Built-in document intelligence tools (platform level, assigned per agent).
INSERT INTO tools (org_id, key, name, description, category, kind, schema, config, is_system, is_enabled)
VALUES
  (NULL, 'document_search', 'Search documents',
   'Search the organization document library by filename and extracted text. Returns matching documents with page references.',
   'Documents', 'builtin',
   $cfg${"type":"object","properties":{"query":{"type":"string","description":"Text or filename to search for"},"language":{"type":"string","description":"Optional ISO language code filter (eng, amh, orm, tir)"},"limit":{"type":"integer","minimum":1,"maximum":20}},"required":["query"]}$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'document_get_metadata', 'Get document metadata',
   'Return metadata, detected language, status and page count for one document the organization owns.',
   'Documents', 'builtin',
   $cfg${"type":"object","properties":{"documentId":{"type":"string","description":"Document id"}},"required":["documentId"]}$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'document_get_extracted_text', 'Get extracted document text',
   'Return the normalized extracted text of a document, with page numbers and source references.',
   'Documents', 'builtin',
   $cfg${"type":"object","properties":{"documentId":{"type":"string"},"maxChars":{"type":"integer","minimum":100,"maximum":20000}},"required":["documentId"]}$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'document_get_page_text', 'Get document page text',
   'Return the extracted text of a single page of a document.',
   'Documents', 'builtin',
   $cfg${"type":"object","properties":{"documentId":{"type":"string"},"pageNumber":{"type":"integer","minimum":1}},"required":["documentId","pageNumber"]}$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'document_classify', 'Classify document',
   'Return the document category (invoice, receipt, contract and so on) that was detected during processing.',
   'Documents', 'builtin',
   $cfg${"type":"object","properties":{"documentId":{"type":"string"}},"required":["documentId"]}$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'document_extract_fields', 'Extract document fields',
   'Return previously extracted structured fields, or extract a requested field list from the document text. Missing values are returned as null.',
   'Documents', 'builtin',
   $cfg${"type":"object","properties":{"documentId":{"type":"string"},"fields":{"type":"array","items":{"type":"string"},"description":"Optional field names to extract"}},"required":["documentId"]}$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'document_extract_tables', 'Extract document tables',
   'Return tables extracted from the document, with page references.',
   'Documents', 'builtin',
   $cfg${"type":"object","properties":{"documentId":{"type":"string"}},"required":["documentId"]}$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'document_summarize', 'Summarize document',
   'Return a summary of the document extracted during processing.',
   'Documents', 'builtin',
   $cfg${"type":"object","properties":{"documentId":{"type":"string"}},"required":["documentId"]}$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'document_compare', 'Compare documents',
   'Compare key metadata and extracted fields of two documents the organization owns.',
   'Documents', 'builtin',
   $cfg${"type":"object","properties":{"documentIdA":{"type":"string"},"documentIdB":{"type":"string"}},"required":["documentIdA","documentIdB"]}$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'document_ask_question', 'Ask about a document',
   'Ask a question answered from the document text. Returns the answer plus the source pages used.',
   'Documents', 'builtin',
   $cfg${"type":"object","properties":{"documentId":{"type":"string"},"question":{"type":"string"}},"required":["documentId","question"]}$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'document_reprocess', 'Reprocess document',
   'Queue a document for reprocessing after a failure or settings change.',
   'Documents', 'builtin',
   $cfg${"type":"object","properties":{"documentId":{"type":"string"},"languages":{"type":"array","items":{"type":"string"},"description":"Optional languages to force, e.g. [\"amh\"]"}},"required":["documentId"]}$cfg$::jsonb,
   '{}'::jsonb, true, true)
ON CONFLICT DO NOTHING;
