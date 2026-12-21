-- Integration Center: provider metadata, OAuth connections, custom API actions.
-- Reuses `integrations` (catalog) and `integration_credentials` (tenant
-- connections) rather than introducing a parallel connection model.

ALTER TABLE integrations ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'native';
ALTER TABLE integrations ADD COLUMN IF NOT EXISTS toolkit_slug text;
ALTER TABLE integrations ADD COLUMN IF NOT EXISTS logo_url text;
ALTER TABLE integrations ADD COLUMN IF NOT EXISTS auth_scheme text;
ALTER TABLE integrations ADD COLUMN IF NOT EXISTS enabled_globally boolean NOT NULL DEFAULT true;
ALTER TABLE integrations ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE integration_credentials
  ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'credentials',
  ADD COLUMN IF NOT EXISTS external_account_id text,
  ADD COLUMN IF NOT EXISTS auth_config_id text,
  ADD COLUMN IF NOT EXISTS account_label text,
  ADD COLUMN IF NOT EXISTS scopes text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN IF NOT EXISTS token_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_used_at timestamptz,
  ADD COLUMN IF NOT EXISTS revoked_at timestamptz,
  ADD COLUMN IF NOT EXISTS config jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE integration_credentials DROP CONSTRAINT IF EXISTS integration_credentials_status_check;
ALTER TABLE integration_credentials
  ADD CONSTRAINT integration_credentials_status_check
  CHECK (status IN ('unconfigured', 'pending', 'connected', 'error', 'revoked'));

DO $constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'integration_credentials_mode_check'
  ) THEN
    ALTER TABLE integration_credentials
      ADD CONSTRAINT integration_credentials_mode_check
      CHECK (mode IN ('credentials', 'oauth2', 'composio'));
  END IF;
END
$constraints$;

CREATE INDEX IF NOT EXISTS integration_credentials_external_idx
  ON integration_credentials (org_id, external_account_id);

-- Short-lived OAuth state records. Only the SHA-256 hash is stored, so a
-- database read cannot be replayed as a valid callback.
CREATE TABLE IF NOT EXISTS integration_oauth_states (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  integration_id text NOT NULL,
  state_hash text NOT NULL UNIQUE,
  code_verifier_enc text,
  redirect_uri text NOT NULL,
  return_path text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE INDEX IF NOT EXISTS integration_oauth_states_org_idx ON integration_oauth_states (org_id, created_at DESC);

-- Reusable actions for one custom API connection. Executed through the normal
-- tool engine so approvals, metering and logging are shared.
CREATE TABLE IF NOT EXISTS integration_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  credential_id uuid NOT NULL REFERENCES integration_credentials(id) ON DELETE CASCADE,
  integration_id text NOT NULL DEFAULT 'custom_rest',
  key text NOT NULL,
  name text NOT NULL,
  description text NOT NULL,
  method text NOT NULL DEFAULT 'GET',
  path text NOT NULL DEFAULT '/',
  headers jsonb NOT NULL DEFAULT '{}'::jsonb,
  query jsonb NOT NULL DEFAULT '{}'::jsonb,
  body jsonb,
  schema jsonb NOT NULL DEFAULT '{"type":"object","properties":{}}'::jsonb,
  requires_approval boolean NOT NULL DEFAULT true,
  is_enabled boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (credential_id, key)
);
CREATE INDEX IF NOT EXISTS integration_actions_org_idx ON integration_actions (org_id, credential_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON integration_oauth_states, integration_actions TO nexus_app;

DO $policies$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['integration_oauth_states', 'integration_actions'] LOOP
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

-- OAuth-capable catalog rows that did not exist before.
INSERT INTO integrations (id, name, category, description, auth_type, config_schema, docs_url, capabilities, sort_order, provider, auth_scheme)
VALUES
  ('github', 'GitHub', 'Developer', 'Repositories, issues and pull requests with OAuth 2.0.', 'oauth2',
   '[]'::jsonb, 'https://docs.github.com/en/rest', ARRAY['list_repos', 'create_issue', 'list_issues'], 16, 'native', 'oauth2'),
  ('hubspot', 'HubSpot', 'Business', 'CRM contacts, companies and deals with OAuth 2.0.', 'oauth2',
   '[]'::jsonb, 'https://developers.hubspot.com/docs/api/crm/contacts', ARRAY['list_contacts', 'create_contact'], 17, 'native', 'oauth2')
ON CONFLICT (id) DO NOTHING;

UPDATE integrations SET auth_scheme = 'oauth2' WHERE auth_type = 'oauth2' AND auth_scheme IS NULL;
