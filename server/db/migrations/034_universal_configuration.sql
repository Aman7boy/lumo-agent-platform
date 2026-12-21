-- Universal manual provider configuration.
-- One registry for every external service category (STT, TTS, OCR, storage,
-- email, payments, and so on). AI chat providers keep their dedicated table.
-- Secrets use the existing AES-256-GCM encryptJson envelope under MASTER_KEY.

CREATE TABLE IF NOT EXISTS service_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  category text NOT NULL,
  name text NOT NULL,
  adapter text NOT NULL,
  description text,
  base_url text,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  secrets_enc text,
  secret_hints jsonb NOT NULL DEFAULT '{}'::jsonb,
  header_names text[] NOT NULL DEFAULT ARRAY[]::text[],
  header_hints jsonb NOT NULL DEFAULT '{}'::jsonb,
  capabilities text[] NOT NULL DEFAULT ARRAY[]::text[],
  docs_url text,
  is_enabled boolean NOT NULL DEFAULT true,
  is_active boolean NOT NULL DEFAULT false,
  last_test_status text CHECK (last_test_status IN ('ok', 'error')),
  last_test_error text,
  last_test_details jsonb,
  last_test_latency_ms integer,
  last_tested_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS service_providers_scope_name_idx
  ON service_providers (COALESCE(org_id, '00000000-0000-0000-0000-000000000000'::uuid), category, lower(name));
CREATE INDEX IF NOT EXISTS service_providers_org_category_idx
  ON service_providers (org_id, category, created_at DESC);
CREATE INDEX IF NOT EXISTS service_providers_category_idx
  ON service_providers (category, is_enabled, is_active);

CREATE TABLE IF NOT EXISTS service_provider_defaults (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  category text NOT NULL,
  provider_id uuid NOT NULL REFERENCES service_providers(id) ON DELETE CASCADE,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS service_provider_defaults_scope_idx
  ON service_provider_defaults (COALESCE(org_id, '00000000-0000-0000-0000-000000000000'::uuid), category);

-- Encourage consistent speech usage metering: STT minutes are recorded by the
-- STT runtime. Older code tried to insert this kind before it was allowed.
DO $usage_kind$
DECLARE
  conname text;
BEGIN
  SELECT c.conname INTO conname
  FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
  WHERE t.relname = 'usage_records' AND c.contype = 'c' AND pg_get_constraintdef(c.oid) LIKE '%kind%';
  IF conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE usage_records DROP CONSTRAINT %I', conname);
  END IF;
  ALTER TABLE usage_records ADD CONSTRAINT usage_records_kind_check
    CHECK (kind IN ('tokens_in', 'tokens_out', 'tool_execution', 'voice_chars',
                    'embedding_tokens', 'storage_bytes', 'channel_message', 'stt_minutes'));
EXCEPTION WHEN OTHERS THEN
  NULL;
END
$usage_kind$;

DO $grants$
BEGIN
  EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON service_providers, service_provider_defaults TO nexus_app';
EXCEPTION WHEN OTHERS THEN
  NULL;
END
$grants$;

DO $policies$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['service_providers', 'service_provider_defaults'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I FOR ALL TO nexus_app '
      'USING (org_id = app_current_org() OR org_id IS NULL OR app_is_platform_admin()) '
      'WITH CHECK (org_id = app_current_org() OR app_is_platform_admin())', tbl);
  END LOOP;
END
$policies$;
