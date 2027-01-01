-- Per-user OAuth account management.
--
-- No new tables are needed: connected accounts already live in
-- integration_credentials (encrypted tokens or provider connection references,
-- owner created_by, connection scope in metadata, status and health columns),
-- OAuth transactions live in integration_oauth_states (single-use state hash,
-- encrypted PKCE verifier, redirect URI, scope and expiry), and per-agent
-- account choice lives in agent_integration_permissions.preferred_credential_id.
--
-- This index speeds up the lookup of the caller's own personal accounts and of
-- the single-use OAuth state during the callback.
CREATE INDEX IF NOT EXISTS integration_credentials_owner_scope_idx
  ON integration_credentials (org_id, integration_id, created_by)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS integration_oauth_states_expiry_idx
  ON integration_oauth_states (expires_at)
  WHERE consumed_at IS NULL;
