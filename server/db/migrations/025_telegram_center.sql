-- Telegram Integration Center: multi-tenant bots, verified account links,
-- versioned menus, access policies, groups, webhook receipts and activity.
-- Existing deployments-based Telegram bots stay untouched and keep working.

CREATE TABLE IF NOT EXISTS telegram_bots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id uuid REFERENCES agents(id) ON DELETE SET NULL,
  telegram_bot_id bigint NOT NULL,
  username citext NOT NULL,
  display_name text,
  token_enc text NOT NULL,
  token_hint text,
  token_updated_at timestamptz NOT NULL DEFAULT now(),
  webhook_secret_enc text NOT NULL,
  webhook_url text,
  webhook_status text NOT NULL DEFAULT 'pending'
    CHECK (webhook_status IN ('pending', 'registered', 'failed')),
  webhook_checked_at timestamptz,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'paused', 'error', 'disconnected')),
  default_language text NOT NULL DEFAULT 'en',
  welcome_message text,
  last_error text,
  last_activity_at timestamptz,
  disconnected_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- One tenant bot per Telegram bot identity, globally. A deleted bot frees the
-- identity only after an explicit disconnect, so a token cannot silently move
-- between workspaces.
CREATE UNIQUE INDEX IF NOT EXISTS telegram_bots_identity_idx
  ON telegram_bots (telegram_bot_id) WHERE status <> 'disconnected';
CREATE INDEX IF NOT EXISTS telegram_bots_org_idx ON telegram_bots (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS telegram_bots_agent_idx ON telegram_bots (agent_id);

CREATE TABLE IF NOT EXISTS telegram_account_link_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  bot_id uuid NOT NULL REFERENCES telegram_bots(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  consumed_by_telegram_id bigint,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS telegram_link_tokens_org_idx ON telegram_account_link_tokens (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS telegram_link_tokens_user_idx ON telegram_account_link_tokens (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS telegram_user_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  bot_id uuid NOT NULL REFERENCES telegram_bots(id) ON DELETE CASCADE,
  telegram_user_id bigint NOT NULL,
  telegram_username text,
  telegram_display_name text,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'revoked')),
  linked_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (bot_id, telegram_user_id)
);
CREATE INDEX IF NOT EXISTS telegram_user_links_org_idx ON telegram_user_links (org_id, status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS telegram_user_links_user_idx ON telegram_user_links (user_id);

CREATE TABLE IF NOT EXISTS telegram_menus (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  bot_id uuid NOT NULL UNIQUE REFERENCES telegram_bots(id) ON DELETE CASCADE,
  template text NOT NULL DEFAULT 'general',
  draft_config jsonb NOT NULL,
  published_config jsonb,
  published_version integer NOT NULL DEFAULT 0,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  published_by uuid REFERENCES users(id) ON DELETE SET NULL,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS telegram_menus_org_idx ON telegram_menus (org_id);

CREATE TABLE IF NOT EXISTS telegram_menu_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  menu_id uuid NOT NULL REFERENCES telegram_menus(id) ON DELETE CASCADE,
  version integer NOT NULL,
  config jsonb NOT NULL,
  published_by uuid REFERENCES users(id) ON DELETE SET NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (menu_id, version)
);
CREATE INDEX IF NOT EXISTS telegram_menu_versions_org_idx ON telegram_menu_versions (org_id, published_at DESC);

CREATE TABLE IF NOT EXISTS telegram_access_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  bot_id uuid NOT NULL UNIQUE REFERENCES telegram_bots(id) ON DELETE CASCADE,
  public_access_enabled boolean NOT NULL DEFAULT false,
  public_rate_limit integer NOT NULL DEFAULT 20 CHECK (public_rate_limit BETWEEN 1 AND 600),
  allow_groups boolean NOT NULL DEFAULT false,
  public_agent_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS telegram_access_policies_org_idx ON telegram_access_policies (org_id);

CREATE TABLE IF NOT EXISTS telegram_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  bot_id uuid NOT NULL REFERENCES telegram_bots(id) ON DELETE CASCADE,
  chat_id bigint NOT NULL,
  title text,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'allowed', 'blocked')),
  agent_id uuid REFERENCES agents(id) ON DELETE SET NULL,
  approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bot_id, chat_id)
);
CREATE INDEX IF NOT EXISTS telegram_groups_org_idx ON telegram_groups (org_id, status);

CREATE TABLE IF NOT EXISTS telegram_webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  bot_id uuid NOT NULL REFERENCES telegram_bots(id) ON DELETE CASCADE,
  update_id bigint,
  kind text NOT NULL DEFAULT 'unknown',
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processed', 'failed', 'dead')),
  attempts integer NOT NULL DEFAULT 0,
  error text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS telegram_webhook_events_dedupe_idx
  ON telegram_webhook_events (bot_id, update_id);
CREATE INDEX IF NOT EXISTS telegram_webhook_events_status_idx ON telegram_webhook_events (org_id, status, received_at DESC);

CREATE TABLE IF NOT EXISTS telegram_activity_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  bot_id uuid NOT NULL REFERENCES telegram_bots(id) ON DELETE CASCADE,
  telegram_user_id bigint,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  action text NOT NULL,
  status text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'denied', 'error')),
  detail text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS telegram_activity_logs_org_idx ON telegram_activity_logs (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS telegram_activity_logs_bot_idx ON telegram_activity_logs (bot_id, created_at DESC);

-- Row level security for every tenant table. The webhook path reads the bot by
-- its globally unique id on the privileged connection, then scopes every other
-- query to that bot's organization.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  telegram_bots, telegram_account_link_tokens, telegram_user_links, telegram_menus,
  telegram_menu_versions, telegram_access_policies, telegram_groups,
  telegram_webhook_events, telegram_activity_logs
TO nexus_app;

DO $policies$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'telegram_bots', 'telegram_account_link_tokens', 'telegram_user_links', 'telegram_menus',
    'telegram_menu_versions', 'telegram_access_policies', 'telegram_groups',
    'telegram_webhook_events', 'telegram_activity_logs'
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
