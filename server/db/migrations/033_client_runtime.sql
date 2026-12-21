-- Centralized runtime for independently hosted client applications.
--
-- A workspace owns its client applications. An application owns hashed
-- server-to-server credentials, an assigned-agent allowlist, a domain and an
-- environment. Runtime requests are authenticated as the application, never
-- by a tenant_id or agent_id supplied by the caller.
--
-- Conversations and knowledge sources made through the runtime carry
-- application_id so one application cannot read another application's
-- conversations or files even inside the same workspace.
-- application_usage_events is append-only for the tenant database role.

CREATE TABLE IF NOT EXISTS client_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  slug text NOT NULL,
  domain text NOT NULL,
  environment text NOT NULL DEFAULT 'development'
    CHECK (environment IN ('development', 'staging', 'production')),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'revoked')),
  allowed_capabilities text[] NOT NULL DEFAULT ARRAY[
    'agents:read', 'chat', 'conversations:read', 'tools:execute', 'documents:process', 'usage:read'
  ]::text[],
  status_reason text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);
CREATE INDEX IF NOT EXISTS client_applications_org_idx ON client_applications (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS client_applications_status_idx ON client_applications (status, created_at DESC);

CREATE TABLE IF NOT EXISTS client_application_agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  application_id uuid NOT NULL REFERENCES client_applications(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (application_id, agent_id)
);
CREATE INDEX IF NOT EXISTS client_application_agents_org_idx ON client_application_agents (org_id, application_id);
CREATE INDEX IF NOT EXISTS client_application_agents_agent_idx ON client_application_agents (agent_id);

CREATE TABLE IF NOT EXISTS client_application_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  application_id uuid NOT NULL REFERENCES client_applications(id) ON DELETE CASCADE,
  client_id text NOT NULL UNIQUE,
  secret_hash text NOT NULL,
  secret_prefix text NOT NULL,
  label text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  rotated_from uuid REFERENCES client_application_credentials(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  revoked_by uuid REFERENCES users(id) ON DELETE SET NULL,
  revoked_at timestamptz,
  revoked_reason text,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS client_application_credentials_app_idx
  ON client_application_credentials (application_id, created_at DESC);
CREATE INDEX IF NOT EXISTS client_application_credentials_org_idx
  ON client_application_credentials (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS application_hosting_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  application_id uuid NOT NULL REFERENCES client_applications(id) ON DELETE CASCADE,
  action text NOT NULL DEFAULT 'handover_configured' CHECK (action IN ('handover_configured')),
  from_domain text,
  to_domain text NOT NULL,
  from_environment text,
  to_environment text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS application_hosting_events_app_idx
  ON application_hosting_events (application_id, created_at DESC);

-- Runtime-created conversations and files stay scoped to their application.
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS application_id uuid REFERENCES client_applications(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS conversations_application_idx
  ON conversations (application_id, last_message_at DESC) WHERE application_id IS NOT NULL;

ALTER TABLE knowledge_sources
  ADD COLUMN IF NOT EXISTS application_id uuid REFERENCES client_applications(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS knowledge_sources_application_idx
  ON knowledge_sources (application_id, created_at DESC) WHERE application_id IS NOT NULL;

-- One row per runtime API request. Used for request volume, failed requests,
-- authentication failures and rate-limit events in the owner console.
CREATE TABLE IF NOT EXISTS runtime_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  application_id uuid REFERENCES client_applications(id) ON DELETE SET NULL,
  credential_id uuid REFERENCES client_application_credentials(id) ON DELETE SET NULL,
  request_id text,
  method text NOT NULL,
  path text NOT NULL,
  status_code integer,
  error_code text,
  duration_ms integer,
  ip text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS runtime_requests_app_idx ON runtime_requests (application_id, created_at DESC);
CREATE INDEX IF NOT EXISTS runtime_requests_org_idx ON runtime_requests (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS runtime_requests_status_idx ON runtime_requests (status_code, created_at DESC);

-- Append-only usage ledger separated by tenant and application.
CREATE TABLE IF NOT EXISTS application_usage_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  application_id uuid NOT NULL REFERENCES client_applications(id) ON DELETE CASCADE,
  agent_id uuid REFERENCES agents(id) ON DELETE SET NULL,
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  request_id text,
  provider text,
  model text,
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  tool_executions integer NOT NULL DEFAULT 0,
  file_processing integer NOT NULL DEFAULT 0,
  api_requests integer NOT NULL DEFAULT 0,
  duration_ms integer NOT NULL DEFAULT 0,
  estimated_cost_usd numeric(16, 8) NOT NULL DEFAULT 0,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS application_usage_events_app_idx
  ON application_usage_events (application_id, created_at DESC);
CREATE INDEX IF NOT EXISTS application_usage_events_org_idx
  ON application_usage_events (org_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  client_applications, client_application_agents, client_application_credentials,
  application_hosting_events
TO nexus_app;

-- Client applications can never update or delete usage or request history.
GRANT SELECT, INSERT ON runtime_requests, application_usage_events TO nexus_app;
REVOKE UPDATE, DELETE ON runtime_requests, application_usage_events FROM nexus_app;

DO $runtime_rls$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'client_applications', 'client_application_agents', 'client_application_credentials',
    'application_hosting_events', 'runtime_requests', 'application_usage_events'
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
$runtime_rls$;
