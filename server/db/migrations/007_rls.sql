-- Tenant isolation is enforced in PostgreSQL itself.
-- The application role has no BYPASSRLS and every tenant query runs after
-- SET LOCAL ROLE nexus_app with app.org_id bound for the transaction.

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app') THEN
    CREATE ROLE nexus_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END
$roles$;

DO $grant_role$
BEGIN
  EXECUTE format('GRANT nexus_app TO %I', current_user);
EXCEPTION WHEN OTHERS THEN
  NULL;
END
$grant_role$;

GRANT USAGE ON SCHEMA public TO nexus_app;

CREATE OR REPLACE FUNCTION app_current_org() RETURNS uuid
  LANGUAGE sql STABLE AS $fn$
  SELECT NULLIF(current_setting('app.org_id', true), '')::uuid
$fn$;

CREATE OR REPLACE FUNCTION app_is_platform_admin() RETURNS boolean
  LANGUAGE sql STABLE AS $fn$
  SELECT COALESCE(current_setting('app.is_platform_admin', true), '') = 'on'
$fn$;

GRANT EXECUTE ON FUNCTION app_current_org() TO nexus_app;
GRANT EXECUTE ON FUNCTION app_is_platform_admin() TO nexus_app;

-- Table level grants (explicit list; identity and job tables stay owner-only).
GRANT SELECT, INSERT, UPDATE, DELETE ON
  plans, organizations, organization_members, invitations, subscriptions, audit_logs, notifications,
  ai_providers, ai_models, voice_providers, voice_models, agents, agent_versions, agent_instructions,
  tools, agent_tools, tool_executions,
  knowledge_sources, documents, document_chunks, agent_knowledge, agent_memory,
  conversations, messages, deployments, api_keys, usage_records, integration_credentials,
  workflows, workflow_steps, workflow_executions
TO nexus_app;

GRANT SELECT ON integrations TO nexus_app;

-- Uniform tenant tables: org_id must match the transaction tenant.
DO $policies$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'organization_members', 'invitations', 'subscriptions', 'audit_logs', 'notifications',
    'agents', 'agent_versions', 'agent_instructions', 'agent_tools', 'tool_executions',
    'knowledge_sources', 'documents', 'document_chunks', 'agent_knowledge', 'agent_memory',
    'conversations', 'messages', 'deployments', 'api_keys', 'usage_records',
    'integration_credentials', 'workflows', 'workflow_steps', 'workflow_executions'
  ] LOOP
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

-- Organizations are keyed by their own id.
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON organizations;
CREATE POLICY tenant_isolation ON organizations FOR ALL TO nexus_app
  USING (id = app_current_org() OR app_is_platform_admin())
  WITH CHECK (id = app_current_org() OR app_is_platform_admin());

-- Provider and tool tables can hold shared platform-level rows (org_id IS NULL).
DO $shared$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['ai_providers', 'ai_models', 'voice_providers', 'voice_models', 'tools'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_write ON %I', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_read ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_write ON %I FOR ALL TO nexus_app '
      'USING (org_id = app_current_org() OR app_is_platform_admin()) '
      'WITH CHECK (org_id = app_current_org() OR app_is_platform_admin())', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_read ON %I FOR SELECT TO nexus_app USING (org_id IS NULL)', tbl);
  END LOOP;
END
$shared$;

-- Plans are readable reference data for every tenant.
ALTER TABLE plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE plans FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plan_read ON plans;
CREATE POLICY plan_read ON plans FOR SELECT TO nexus_app USING (true);

ALTER TABLE integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE integrations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS integration_read ON integrations;
CREATE POLICY integration_read ON integrations FOR SELECT TO nexus_app USING (true);
