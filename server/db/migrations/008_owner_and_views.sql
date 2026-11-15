-- The application connection owns the schema and is used for privileged
-- platform operations (auth, admin console, background jobs). Tenant request
-- paths explicitly switch to the restricted nexus_app role, which is where RLS
-- enforces isolation. FORCE ROW LEVEL SECURITY would also subject owner
-- queries to role-scoped policies and silently break those privileged paths on
-- a non-superuser owner, so it is not used.

DO $no_force$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'organization_members', 'invitations', 'subscriptions', 'audit_logs', 'notifications',
    'agents', 'agent_versions', 'agent_instructions', 'agent_tools', 'tool_executions',
    'knowledge_sources', 'documents', 'document_chunks', 'agent_knowledge', 'agent_memory',
    'conversations', 'messages', 'deployments', 'api_keys', 'usage_records',
    'integration_credentials', 'workflows', 'workflow_steps', 'workflow_executions',
    'organizations', 'ai_providers', 'ai_models', 'voice_providers', 'voice_models',
    'tools', 'plans', 'integrations'
  ] LOOP
    EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', tbl);
  END LOOP;
END
$no_force$;

-- Tenant scoped queries often need the display name of a member. Expose a
-- narrow view instead of granting the tenant role access to users (which holds
-- password hashes).
CREATE OR REPLACE VIEW user_directory AS
  SELECT id, name, email, is_platform_admin, status, created_at, last_login_at FROM users;

GRANT SELECT ON user_directory TO nexus_app;
