-- Explicit workspace preferred account per integration.
--
-- A workspace can hold several connected accounts for one Composio toolkit.
-- Agents must not use a random one: the workspace chooses the account here.
-- The gateway uses this choice before it looks at the connected rows, and it
-- refuses to guess when more than one connected Composio account exists and
-- no explicit choice is stored.
--
-- One row per (org, integration). Deleting the credential removes the choice.
CREATE TABLE IF NOT EXISTS workspace_preferred_connections (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  integration_id text NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  credential_id uuid NOT NULL REFERENCES integration_credentials(id) ON DELETE CASCADE,
  set_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, integration_id)
);
CREATE INDEX IF NOT EXISTS workspace_preferred_connections_credential_idx
  ON workspace_preferred_connections (credential_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON workspace_preferred_connections TO nexus_app;

ALTER TABLE workspace_preferred_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_preferred_connections FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON workspace_preferred_connections;
CREATE POLICY tenant_isolation ON workspace_preferred_connections FOR ALL TO nexus_app
  USING (org_id = app_current_org() OR app_is_platform_admin())
  WITH CHECK (org_id = app_current_org() OR app_is_platform_admin());
