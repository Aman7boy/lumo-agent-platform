-- Telegram platform upgrade.
--
-- Adds:
--  - platform-managed bot mode (a single Lumo bot that serves every workspace)
--  - per-agent Telegram menus and skill settings
--  - one-time approval decisions and notification preferences
--  - stored webhook payloads for retries, and retry scheduling
--  - language on account links
--
-- Every tenant-owned table keeps row level security scoped by org_id. Rows that
-- belong to the platform-managed bot have org_id = NULL and are invisible to the
-- tenant role; only the privileged webhook path reads them.

-- 1. Platform-managed bot support ------------------------------------------
ALTER TABLE telegram_bots ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'organization';
ALTER TABLE telegram_bots DROP CONSTRAINT IF EXISTS telegram_bots_mode_check;
ALTER TABLE telegram_bots ADD CONSTRAINT telegram_bots_mode_check
  CHECK (mode IN ('organization', 'platform'));
ALTER TABLE telegram_bots ALTER COLUMN org_id DROP NOT NULL;
ALTER TABLE telegram_bots ALTER COLUMN agent_id DROP NOT NULL;
CREATE INDEX IF NOT EXISTS telegram_bots_mode_idx ON telegram_bots (mode, status);

-- Link tokens and links can carry an agent for the platform bot. The token's
-- org_id decides which workspace the Telegram user is linked to.
ALTER TABLE telegram_account_link_tokens
  ADD COLUMN IF NOT EXISTS agent_id uuid REFERENCES agents(id) ON DELETE SET NULL;
ALTER TABLE telegram_user_links
  ADD COLUMN IF NOT EXISTS agent_id uuid REFERENCES agents(id) ON DELETE SET NULL;
ALTER TABLE telegram_user_links ADD COLUMN IF NOT EXISTS language text;
CREATE INDEX IF NOT EXISTS telegram_user_links_agent_idx ON telegram_user_links (agent_id);

-- 2. Per-agent menus and nullable org for platform bot ---------------------
ALTER TABLE telegram_menus ALTER COLUMN org_id DROP NOT NULL;
ALTER TABLE telegram_menus ADD COLUMN IF NOT EXISTS agent_id uuid REFERENCES agents(id) ON DELETE CASCADE;
ALTER TABLE telegram_menus DROP CONSTRAINT IF EXISTS telegram_menus_bot_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS telegram_menus_bot_agent_idx
  ON telegram_menus (bot_id, COALESCE(agent_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX IF NOT EXISTS telegram_menus_agent_idx ON telegram_menus (org_id, agent_id);

ALTER TABLE telegram_menu_versions ALTER COLUMN org_id DROP NOT NULL;

-- 3. Skill mappings / overrides --------------------------------------------
CREATE TABLE IF NOT EXISTS telegram_skill_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  bot_id uuid NOT NULL REFERENCES telegram_bots(id) ON DELETE CASCADE,
  agent_id uuid REFERENCES agents(id) ON DELETE CASCADE,
  skill_key text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  label text,
  role_visibility text[] NOT NULL DEFAULT '{}'::text[],
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS telegram_skill_settings_unique_idx
  ON telegram_skill_settings (bot_id, COALESCE(agent_id, '00000000-0000-0000-0000-000000000000'::uuid), skill_key);
CREATE INDEX IF NOT EXISTS telegram_skill_settings_org_idx ON telegram_skill_settings (org_id, bot_id, agent_id);

-- 4. Approval decisions: one decision per execution, enforced by the database
CREATE TABLE IF NOT EXISTS telegram_approval_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  bot_id uuid NOT NULL REFERENCES telegram_bots(id) ON DELETE CASCADE,
  execution_id uuid NOT NULL,
  telegram_user_id bigint NOT NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  decision text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (execution_id)
);
CREATE INDEX IF NOT EXISTS telegram_approval_decisions_org_idx ON telegram_approval_decisions (org_id, created_at DESC);

-- 5. Telegram notification preferences per linked user ---------------------
CREATE TABLE IF NOT EXISTS telegram_notification_preferences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  bot_id uuid NOT NULL REFERENCES telegram_bots(id) ON DELETE CASCADE,
  telegram_user_id bigint NOT NULL,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  approvals boolean NOT NULL DEFAULT true,
  workflow_updates boolean NOT NULL DEFAULT true,
  automation_failures boolean NOT NULL DEFAULT true,
  reminders boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bot_id, telegram_user_id)
);
CREATE INDEX IF NOT EXISTS telegram_notification_preferences_org_idx ON telegram_notification_preferences (org_id, bot_id);

-- 6. Webhook payload storage and retry schedule ----------------------------
ALTER TABLE telegram_webhook_events ALTER COLUMN org_id DROP NOT NULL;
ALTER TABLE telegram_webhook_events ADD COLUMN IF NOT EXISTS payload jsonb;
ALTER TABLE telegram_webhook_events ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz;
CREATE INDEX IF NOT EXISTS telegram_webhook_events_retry_idx
  ON telegram_webhook_events (status, next_attempt_at) WHERE status = 'failed';

-- Platform bot activity has no organisation before the user links an account.
ALTER TABLE telegram_activity_logs ALTER COLUMN org_id DROP NOT NULL;

-- 7. Grants and row level security for the new tables ---------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON
  telegram_skill_settings, telegram_approval_decisions, telegram_notification_preferences
TO nexus_app;

DO $policies$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'telegram_skill_settings', 'telegram_approval_decisions', 'telegram_notification_preferences'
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
