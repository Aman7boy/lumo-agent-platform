-- Provider failover and health check support
-- Adds failover configuration, health status tracking to ai_providers

ALTER TABLE ai_providers ADD COLUMN IF NOT EXISTS failover_to uuid REFERENCES ai_providers(id) ON DELETE SET NULL;
ALTER TABLE ai_providers ADD COLUMN IF NOT EXISTS health_status text NOT NULL DEFAULT 'unknown' CHECK (health_status IN ('ok', 'error', 'unknown', 'checking'));
ALTER TABLE ai_providers ADD COLUMN IF NOT EXISTS health_last_checked timestamptz;
ALTER TABLE ai_providers ADD COLUMN IF NOT EXISTS health_check_interval integer NOT NULL DEFAULT 300;
ALTER TABLE ai_providers ADD COLUMN IF NOT EXISTS failure_count integer NOT NULL DEFAULT 0;
ALTER TABLE ai_providers ADD COLUMN IF NOT EXISTS last_failure_at timestamptz;
ALTER TABLE ai_providers ADD COLUMN IF NOT EXISTS last_success_at timestamptz;

-- Retry/error logging table for provider and job failures
CREATE TABLE IF NOT EXISTS retry_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  resource_type text NOT NULL CHECK (resource_type IN ('provider', 'job', 'workflow', 'tool', 'agent')),
  resource_id text NOT NULL,
  action text NOT NULL,
  error text,
  attempt_number integer NOT NULL DEFAULT 1,
  duration_ms integer,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS retry_logs_org_idx ON retry_logs (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS retry_logs_resource_idx ON retry_logs (resource_type, resource_id, created_at DESC);