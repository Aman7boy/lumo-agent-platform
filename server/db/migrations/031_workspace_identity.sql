-- Workspace identity, type, agency hierarchy, and tool permissions.
--
-- A workspace is an organization. organizations.id stays the primary key
-- (users, agents, credentials and row level security already point at it);
-- the fields below are additive and never change existing ids.
--
-- integration_identity is the only workspace value the outside integration
-- layer sees. It is generated in SQL as workspace_<uuid without dashes>,
-- is unique, and is never shown in the product responses for a workspace.
-- Users never create or manage an outside account: a connection is always
-- started with this identity's user id, so the platform owner's own
-- Google, Slack or CRM account can never be the source of a tenant tool.

ALTER TABLE organizations
  ADD COLUMN IF NOT EXISTS workspace_type text NOT NULL DEFAULT 'business'
    CHECK (workspace_type IN ('individual', 'business', 'agency')),
  ADD COLUMN IF NOT EXISTS integration_identity text,
  ADD COLUMN IF NOT EXISTS parent_workspace_id uuid REFERENCES organizations(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

UPDATE organizations
   SET integration_identity = 'workspace_' || replace(id::text, '-', '')
 WHERE integration_identity IS NULL;

ALTER TABLE organizations ALTER COLUMN integration_identity SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS organizations_integration_identity_idx
  ON organizations (integration_identity);
CREATE INDEX IF NOT EXISTS organizations_parent_workspace_idx
  ON organizations (parent_workspace_id) WHERE parent_workspace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS organizations_type_idx
  ON organizations (workspace_type) WHERE deleted_at IS NULL;

-- A client workspace belongs to at most one agency workspace, and an agency
-- workspace cannot be its own client. The agency (parent) still may not read
-- the child workspace rows: tenant isolation is by membership only, so the
-- parent link grants no data access. See server/lib/rbac.ts and the
-- integration connect guards.
DO $agencies$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'organizations_parent_not_self') THEN
    ALTER TABLE organizations
      ADD CONSTRAINT organizations_parent_not_self CHECK (parent_workspace_id IS NULL OR parent_workspace_id <> id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'organizations_parent_is_agency') THEN
    ALTER TABLE organizations
      ADD CONSTRAINT organizations_parent_is_agency
      CHECK (parent_workspace_id IS NULL OR workspace_type = 'business' OR workspace_type = 'individual');
  END IF;
END
$agencies$;

-- Per-workspace integration provider choice. 'composio' is the default
-- hidden provider; native and mcp are reserved provider keys for adapters
-- behind the same gateway (server/services/integration-gateway.ts).
ALTER TABLE integration_credentials
  ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'composio'
    CHECK (provider IN ('composio', 'native', 'mcp', 'custom_api')),
  ADD COLUMN IF NOT EXISTS authorized_by uuid REFERENCES users(id) ON DELETE SET NULL;

UPDATE integration_credentials
   SET provider = CASE
         WHEN mode = 'composio' THEN 'composio'
         WHEN mode = 'oauth2' THEN 'native'
         ELSE 'native'
       END,
       authorized_by = created_by
 WHERE authorized_by IS NULL;

CREATE INDEX IF NOT EXISTS integration_credentials_workspace_provider_idx
  ON integration_credentials (org_id, provider, integration_id)
  WHERE revoked_at IS NULL;

-- Agent-level tool permissions. The existing agent_tools row already says
-- "this agent may use this tool"; this table records the explicit
-- allow/deny choice per agent and connection used by the Integration
-- Gateway. A missing row means "no explicit choice": the gateway still
-- requires the agent_tools assignment, so nothing runs by default.
CREATE TABLE IF NOT EXISTS tool_permissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  credential_id uuid NOT NULL REFERENCES integration_credentials(id) ON DELETE CASCADE,
  allowed boolean NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (agent_id, credential_id)
);
CREATE INDEX IF NOT EXISTS tool_permissions_org_idx ON tool_permissions (org_id, agent_id);
CREATE INDEX IF NOT EXISTS tool_permissions_credential_idx ON tool_permissions (credential_id) WHERE deleted_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON tool_permissions TO nexus_app;
ALTER TABLE tool_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE tool_permissions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON tool_permissions;
CREATE POLICY tenant_isolation ON tool_permissions FOR ALL TO nexus_app
  USING (org_id = app_current_org() OR app_is_platform_admin())
  WITH CHECK (org_id = app_current_org() OR app_is_platform_admin());
