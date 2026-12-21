-- Browser automation platform upgrade:
-- websites registry, richer browser accounts, workflow schedule next-run,
-- execution monitoring columns/states, approval records and per-org limits.

CREATE TABLE IF NOT EXISTS browser_websites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  url text NOT NULL,
  category text NOT NULL DEFAULT 'general'
    CHECK (category IN ('general', 'business', 'dashboard', 'portal', 'ecommerce', 'booking', 'crm', 'other')),
  login_required boolean NOT NULL DEFAULT false,
  default_timeout_ms integer NOT NULL DEFAULT 30000 CHECK (default_timeout_ms >= 1000 AND default_timeout_ms <= 120000),
  allowed_domains text[] NOT NULL DEFAULT '{}',
  instructions text,
  default_account_id uuid,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS browser_websites_org_idx ON browser_websites (org_id, created_at DESC);

-- Browser accounts: multiple accounts per website, pending login state,
-- labels and error reporting. Secrets stay in storage_state_enc only.
ALTER TABLE browser_sessions ADD COLUMN IF NOT EXISTS website_id uuid REFERENCES browser_websites(id) ON DELETE SET NULL;
ALTER TABLE browser_sessions ADD COLUMN IF NOT EXISTS account_label text;
ALTER TABLE browser_sessions ADD COLUMN IF NOT EXISTS login_url text;
ALTER TABLE browser_sessions ADD COLUMN IF NOT EXISTS last_error text;
ALTER TABLE browser_sessions ADD COLUMN IF NOT EXISTS login_started_at timestamptz;

ALTER TABLE browser_sessions DROP CONSTRAINT IF EXISTS browser_sessions_status_check;
ALTER TABLE browser_sessions ADD CONSTRAINT browser_sessions_status_check
  CHECK (status IN ('pending', 'active', 'expired', 'revoked'));

DO $fk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'browser_websites_default_account_fk'
  ) THEN
    ALTER TABLE browser_websites
      ADD CONSTRAINT browser_websites_default_account_fk
      FOREIGN KEY (default_account_id) REFERENCES browser_sessions(id) ON DELETE SET NULL;
  END IF;
END
$fk$;

CREATE INDEX IF NOT EXISTS browser_sessions_website_idx ON browser_sessions (org_id, website_id);

-- Scheduling: persistent next execution time (timezone aware).
ALTER TABLE workflows ADD COLUMN IF NOT EXISTS next_run_at timestamptz;
CREATE INDEX IF NOT EXISTS workflows_next_run_idx ON workflows (next_run_at) WHERE is_enabled AND trigger_type = 'schedule';

-- Execution monitoring: link actor + browser account, store resume state for
-- approvals, and allow the full execution state set.
ALTER TABLE workflow_executions ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE workflow_executions ADD COLUMN IF NOT EXISTS agent_id uuid REFERENCES agents(id) ON DELETE SET NULL;
ALTER TABLE workflow_executions ADD COLUMN IF NOT EXISTS browser_account_id uuid REFERENCES browser_sessions(id) ON DELETE SET NULL;
ALTER TABLE workflow_executions ADD COLUMN IF NOT EXISTS resume_state jsonb;

ALTER TABLE workflow_executions DROP CONSTRAINT IF EXISTS workflow_executions_status_check;
ALTER TABLE workflow_executions ADD CONSTRAINT workflow_executions_status_check
  CHECK (status IN ('pending', 'queued', 'running', 'waiting_for_approval', 'waiting_for_user', 'success', 'failed', 'skipped', 'cancelled', 'timed_out'));

-- Browser approvals for sensitive automation actions.
CREATE TABLE IF NOT EXISTS browser_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  workflow_id uuid REFERENCES workflows(id) ON DELETE CASCADE,
  execution_id uuid REFERENCES workflow_executions(id) ON DELETE CASCADE,
  step_id uuid,
  step_name text NOT NULL,
  action text NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS browser_approvals_org_idx ON browser_approvals (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS browser_approvals_pending_idx ON browser_approvals (org_id, status) WHERE status = 'pending';

-- Per-organization browser limits and quotas. NULL values fall back to the
-- server environment defaults.
CREATE TABLE IF NOT EXISTS browser_org_limits (
  org_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  max_concurrent integer CHECK (max_concurrent IS NULL OR (max_concurrent >= 1 AND max_concurrent <= 20)),
  daily_run_limit integer CHECK (daily_run_limit IS NULL OR (daily_run_limit >= 0 AND daily_run_limit <= 100000)),
  max_duration_ms integer CHECK (max_duration_ms IS NULL OR (max_duration_ms >= 1000 AND max_duration_ms <= 3600000)),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Browser agent tools can target a registered website and an authorized
-- browser account. Add the optional fields to the existing tool schemas.
UPDATE tools
SET schema = jsonb_set(
  jsonb_set(
    COALESCE(schema, '{"type":"object","properties":{}}'::jsonb),
    '{properties,websiteId}',
    '{"type":"string","description":"Registered website id. Applies its allowed domains, timeout and default account."}'::jsonb,
    true),
  '{properties,accountId}',
  '{"type":"string","description":"Authorized browser account id that belongs to this workspace."}'::jsonb,
  true)
WHERE org_id IS NULL AND key LIKE 'browser_%'
  AND key NOT IN ('browser_scrape_url', 'browser_execute_workflow', 'browser_get_execution_status', 'browser_get_execution_result', 'browser_cancel_execution')
  AND jsonb_typeof(schema->'properties') = 'object';

GRANT SELECT, INSERT, UPDATE, DELETE ON browser_websites, browser_approvals, browser_org_limits TO nexus_app;

DO $policies$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['browser_websites', 'browser_approvals', 'browser_org_limits'] LOOP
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
