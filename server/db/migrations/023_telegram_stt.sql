-- STT Providers: Speech-to-Text providers for Telegram bot voice message transcription.
-- Mirrors the voice_providers pattern but for speech recognition.
-- Organization-specific configuration; platform owner manages global providers.

-- Create stt_providers table
CREATE TABLE IF NOT EXISTS stt_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('openai', 'deepgram', 'google', 'assemblyai', 'custom')),
  base_url text,  -- optional; falls back to kind DEFAULT when null
  api_key_enc text,
  api_key_hint text,
  extra_headers jsonb NOT NULL DEFAULT '{}'::jsonb,
  supported_languages text[] NOT NULL DEFAULT '{"en"}'::text[],  -- ISO language codes
  is_enabled boolean NOT NULL DEFAULT true,
  last_test_status text CHECK (last_test_status IN ('ok', 'error', 'pending')),
  last_test_error text,
  last_tested_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Enable RLS
ALTER TABLE stt_providers ENABLE ROW LEVEL SECURITY;

-- Create tenant isolation policy
CREATE POLICY tenant_isolation ON stt_providers FOR ALL TO nexus_app
USING (org_id = app_current_org() OR app_is_platform_admin())
WITH CHECK (org_id = app_current_org() OR app_is_platform_admin());

-- Index for org lookups
CREATE INDEX IF NOT EXISTS stt_providers_org_idx ON stt_providers (org_id, is_enabled DESC, created_at DESC);

-- Grant permissions
GRANT SELECT, INSERT, UPDATE, DELETE ON stt_providers TO nexus_app;

-- Grant usage permissions to public roles as needed
-- (application-level access controlled through organization membership)
