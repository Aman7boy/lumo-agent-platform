-- Google Workspace (Sheets + Drive) integration.
--
-- Reuses:
--   * integration_credentials  -> tenant OAuth tokens (encrypted AES-256-GCM)
--   * integration_oauth_states -> OAuth state + PKCE verifier
--   * tools / agent_tools / agent_integration_permissions -> agent tooling
--   * service_providers        -> platform Google OAuth configuration
--                               (category = 'google_workspace', org_id IS NULL)
--
-- Nothing here stores a customer token as a platform credential.

INSERT INTO integrations
  (id, name, category, description, auth_type, config_schema, docs_url, capabilities, sort_order, provider, auth_scheme)
VALUES
  (
    'google_workspace',
    'Google Workspace',
    'Productivity',
    'Google Sheets and Google Drive for AI agents, connected with each workspace''s own Google account.',
    'oauth2',
    '[]'::jsonb,
    'https://developers.google.com/identity/protocols/oauth2/web-server',
    ARRAY[]::text[],
    2,
    'native',
    'oauth2'
  )
ON CONFLICT (id) DO UPDATE
  SET name = EXCLUDED.name,
      category = EXCLUDED.category,
      description = EXCLUDED.description,
      auth_type = EXCLUDED.auth_type,
      auth_scheme = EXCLUDED.auth_scheme,
      provider = EXCLUDED.provider,
      docs_url = EXCLUDED.docs_url;

-- Last successful synchronisation / API use per tenant connection.
ALTER TABLE integration_credentials
  ADD COLUMN IF NOT EXISTS last_synced_at timestamptz;

-- Which connected Google (or other OAuth) account an agent should use when a
-- workspace has multiple accounts for the same integration. NULL means the
-- gateway picks the most recently verified connected account.
ALTER TABLE agent_integration_permissions
  ADD COLUMN IF NOT EXISTS preferred_credential_id uuid REFERENCES integration_credentials(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS integration_credentials_google_workspace_idx
  ON integration_credentials (org_id, integration_id, account_label)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS agent_integration_permissions_preferred_idx
  ON agent_integration_permissions (org_id, agent_id, integration_id)
  WHERE preferred_credential_id IS NOT NULL;

-- Google Workspace configuration is platform-scoped. The unique scope/name
-- index from migration 034 already guarantees one row per platform.
