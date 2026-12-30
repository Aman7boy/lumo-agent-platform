-- Individual user OAuth connections.
-- No new table is needed: integration_credentials already stores the Lumo
-- owner (created_by), the connection scope in metadata, status, timestamps
-- and the Composio connected-account id. This index speeds up the per-user
-- lookup and the "reuse my own pending link" query.
CREATE INDEX IF NOT EXISTS integration_credentials_org_integration_owner_idx
  ON integration_credentials (org_id, integration_id, created_by, status);
