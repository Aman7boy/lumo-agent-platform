-- Platform owner console: organization quotas, organization deletion lifecycle,
-- individual agent administration, Telegram update dedupe.
-- Existing suspension logic stays in organizations.status; deletion is tracked
-- separately so it can be scheduled, cancelled and audited.

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS quotas jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS deletion_status text NOT NULL DEFAULT 'none'
  CHECK (deletion_status IN ('none', 'pending', 'purging', 'purged', 'failed'));
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS deletion_requested_at timestamptz;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS deletion_requested_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS deletion_purge_after timestamptz;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS deletion_reason text;

ALTER TABLE agents ADD COLUMN IF NOT EXISTS platform_disabled_at timestamptz;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS platform_disabled_reason text;

CREATE INDEX IF NOT EXISTS organizations_deletion_idx ON organizations (deletion_status)
  WHERE deletion_status IN ('pending', 'purging', 'failed');

-- Per communication channel / period usage is read from usage_records; this
-- table records deletion progress so an operator can see failures.
CREATE TABLE IF NOT EXISTS organization_deletion_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid,
  org_name text NOT NULL,
  action text NOT NULL CHECK (action IN ('requested', 'cancelled', 'purged', 'failed')),
  status text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS organization_deletion_events_org_idx ON organization_deletion_events (org_id, created_at DESC);

-- Telegram retries redeliver updates. A unique (deployment, update_id) row is
-- the dedupe record; the insert itself is the claim so concurrent retries lose.
CREATE TABLE IF NOT EXISTS telegram_update_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  deployment_id uuid NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
  update_id bigint NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (deployment_id, update_id)
);
CREATE INDEX IF NOT EXISTS telegram_update_receipts_org_idx ON telegram_update_receipts (org_id, received_at DESC);
