-- Workspace-owned integrations: agents consume, workspaces own.
--
-- 1. agent_integration_permissions is the permission layer between an agent
--    and a workspace integration. An agent row says "this agent may use
--    integration X of workspace Y". It never stores a connection id, an
--    entity id, or a token: the Integration Gateway resolves the workspace
--    connection dynamically at call time.
-- 2. integration_credentials gains the ProviderConnection view used by the
--    gateway: provider_connection_id (the outside system's account id,
--    backend-only) and provider_metadata, backfilled from the existing
--    external_account_id / metadata columns so nothing is lost.
-- 3. tools.config stops carrying credentialId. A tool now names only the
--    workspace integration (integrationId) and the action; which connection
--    backs it is the gateway's lookup, so reconnecting or rotating a
--    workspace connection never touches agent configuration.

CREATE TABLE IF NOT EXISTS agent_integration_permissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  integration_id text NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (agent_id, integration_id)
);
CREATE INDEX IF NOT EXISTS agent_integration_permissions_org_agent_idx
  ON agent_integration_permissions (org_id, agent_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS agent_integration_permissions_org_integration_idx
  ON agent_integration_permissions (org_id, integration_id) WHERE deleted_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON agent_integration_permissions TO nexus_app;
ALTER TABLE agent_integration_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_integration_permissions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON agent_integration_permissions;
CREATE POLICY tenant_isolation ON agent_integration_permissions FOR ALL TO nexus_app
  USING (org_id = app_current_org() OR app_is_platform_admin())
  WITH CHECK (org_id = app_current_org() OR app_is_platform_admin());

-- Backfill: an existing agent_tools assignment for an integration tool is a
-- grant for that integration; an explicit tool_permissions deny (migration
-- 031) then wins over the assignment-derived grant.
INSERT INTO agent_integration_permissions (org_id, agent_id, integration_id, enabled)
SELECT DISTINCT t.org_id, at.agent_id, t.integration_id, true
  FROM agent_tools at
  JOIN tools t ON t.id = at.tool_id
 WHERE t.org_id IS NOT NULL AND t.integration_id IS NOT NULL AND at.enabled
ON CONFLICT (agent_id, integration_id) DO NOTHING;

INSERT INTO agent_integration_permissions (org_id, agent_id, integration_id, enabled, created_by)
SELECT tp.org_id, tp.agent_id, ic.integration_id, tp.allowed, tp.created_by
  FROM tool_permissions tp
  JOIN integration_credentials ic ON ic.id = tp.credential_id
 WHERE tp.deleted_at IS NULL
ON CONFLICT (agent_id, integration_id) DO UPDATE
  SET enabled = EXCLUDED.enabled, created_by = EXCLUDED.created_by, deleted_at = NULL, updated_at = now();

-- ProviderConnection view on the workspace connection row. Existing values
-- in provider ('composio', 'native', 'mcp', 'custom_api') remain valid; the
-- native provider keys join the allowed set for future adapters.
ALTER TABLE integration_credentials
  ADD COLUMN IF NOT EXISTS provider_connection_id text,
  ADD COLUMN IF NOT EXISTS provider_metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

UPDATE integration_credentials
   SET provider_connection_id = external_account_id
 WHERE provider_connection_id IS NULL AND external_account_id IS NOT NULL;

UPDATE integration_credentials
   SET provider_metadata = metadata
 WHERE provider_metadata = '{}'::jsonb AND metadata IS NOT NULL AND metadata <> '{}'::jsonb;

ALTER TABLE integration_credentials DROP CONSTRAINT IF EXISTS integration_credentials_provider_check;
ALTER TABLE integration_credentials
  ADD CONSTRAINT integration_credentials_provider_check
  CHECK (provider IN ('composio', 'native', 'google_native', 'microsoft_native', 'mcp', 'zapier', 'custom_api'));

CREATE INDEX IF NOT EXISTS integration_credentials_connection_idx
  ON integration_credentials (org_id, integration_id, status, last_verified_at DESC)
  WHERE revoked_at IS NULL;

-- Tools name the workspace integration, never a specific connection.
UPDATE tools
   SET config = (config - 'credentialId')
                || CASE
                     WHEN integration_id IS NOT NULL AND config->>'integrationId' IS NULL
                     THEN jsonb_build_object('integrationId', integration_id)
                     ELSE '{}'::jsonb
                   END
 WHERE config ? 'credentialId'
    OR (integration_id IS NOT NULL AND config->>'integrationId' IS NULL);
