-- Agent delivery: clients, deployments, versions, access channels, channel
-- identities, inbound/outbound message log, webhook replay protection,
-- onboarding sessions and channel-bound approvals.
-- One agent runtime. Many access channels. Every row stays tenant scoped.

CREATE TABLE IF NOT EXISTS clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  type text NOT NULL DEFAULT 'business'
    CHECK (type IN ('individual', 'business', 'organization', 'team')),
  contact_email text,
  contact_phone text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'archived')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS clients_org_idx ON clients (org_id, created_at DESC);

-- A client may be one person, a business or a team. Each client can hold
-- several verified identity records (people) without sharing memory.
CREATE TABLE IF NOT EXISTS client_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  display_name text,
  email text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS client_identities_org_idx ON client_identities (org_id, client_id);

-- Channel-specific identifiers. A channel identifier can belong to exactly one
-- identity platform-wide, so a WhatsApp number or Telegram user id can never be
-- inherited by a second tenant. Unverified rows carry no access.
CREATE TABLE IF NOT EXISTS channel_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  identity_id uuid NOT NULL REFERENCES client_identities(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('link', 'whatsapp', 'telegram', 'widget')),
  external_id text NOT NULL,
  verified boolean NOT NULL DEFAULT false,
  verification_method text,
  verified_at timestamptz,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel, external_id)
);
CREATE INDEX IF NOT EXISTS channel_identities_identity_idx ON channel_identities (identity_id);

CREATE TABLE IF NOT EXISTS agent_deployments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'active', 'paused', 'suspended', 'archived')),
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  published_version_id uuid,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, client_id, agent_id)
);
CREATE INDEX IF NOT EXISTS agent_deployments_org_idx ON agent_deployments (org_id, created_at DESC);

-- Published agent configuration snapshots. Rollback republishes a snapshot
-- without touching conversations, connected accounts or browser sessions.
CREATE TABLE IF NOT EXISTS agent_deployment_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  deployment_id uuid NOT NULL REFERENCES agent_deployments(id) ON DELETE CASCADE,
  version integer NOT NULL,
  snapshot jsonb NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'superseded')),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (deployment_id, version)
);

CREATE TABLE IF NOT EXISTS agent_access_channels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  deployment_id uuid NOT NULL REFERENCES agent_deployments(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('link', 'whatsapp', 'telegram', 'widget')),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'active', 'disabled', 'error')),
  public_key text NOT NULL UNIQUE,
  access_mode text NOT NULL DEFAULT 'invite'
    CHECK (access_mode IN ('public', 'password', 'otp', 'magic_link', 'account', 'invite')),
  password_hash text,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  secret_enc text,
  allowed_domains text[] NOT NULL DEFAULT ARRAY[]::text[],
  last_error text,
  last_activity_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (deployment_id, channel)
);
CREATE INDEX IF NOT EXISTS agent_access_channels_org_idx ON agent_access_channels (org_id, channel, status);

CREATE TABLE IF NOT EXISTS client_access_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  channel_id uuid NOT NULL REFERENCES agent_access_channels(id) ON DELETE CASCADE,
  identity_id uuid REFERENCES client_identities(id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS client_access_otps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  channel_id uuid NOT NULL REFERENCES agent_access_channels(id) ON DELETE CASCADE,
  email text NOT NULL,
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS channel_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  deployment_id uuid NOT NULL REFERENCES agent_deployments(id) ON DELETE CASCADE,
  channel_id uuid NOT NULL REFERENCES agent_access_channels(id) ON DELETE CASCADE,
  identity_id uuid REFERENCES client_identities(id) ON DELETE SET NULL,
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  direction text NOT NULL CHECK (direction IN ('in', 'out')),
  provider_message_id text,
  body text,
  status text NOT NULL DEFAULT 'received'
    CHECK (status IN ('received', 'queued', 'sent', 'delivered', 'failed')),
  error text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS channel_messages_org_idx ON channel_messages (org_id, created_at DESC);
-- Provider retries must not run a second agent turn.
CREATE UNIQUE INDEX IF NOT EXISTS channel_messages_provider_idx
  ON channel_messages (channel_id, provider_message_id)
  WHERE provider_message_id IS NOT NULL AND direction = 'in';

CREATE TABLE IF NOT EXISTS channel_webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  channel_id uuid NOT NULL REFERENCES agent_access_channels(id) ON DELETE CASCADE,
  event_id text NOT NULL,
  signature_valid boolean NOT NULL DEFAULT false,
  error text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (channel_id, event_id)
);

CREATE TABLE IF NOT EXISTS client_onboarding_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  deployment_id uuid NOT NULL REFERENCES agent_deployments(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  identity_id uuid REFERENCES client_identities(id) ON DELETE SET NULL,
  token_hash text NOT NULL UNIQUE,
  email text,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'verified', 'completed', 'expired', 'revoked')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS delivery_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  deployment_id uuid NOT NULL REFERENCES agent_deployments(id) ON DELETE CASCADE,
  channel_id uuid REFERENCES agent_access_channels(id) ON DELETE SET NULL,
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  identity_id uuid REFERENCES client_identities(id) ON DELETE SET NULL,
  execution_id uuid NOT NULL,
  action text NOT NULL,
  params jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  decided_via text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delivery_approvals_pending_idx ON delivery_approvals (deployment_id, status);

-- Conversations gain the WhatsApp and delivery channels.
DO $conv$
DECLARE
  conname text;
BEGIN
  SELECT c.conname INTO conname
  FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
  WHERE t.relname = 'conversations' AND c.contype = 'c' AND pg_get_constraintdef(c.oid) LIKE '%channel%';
  IF conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE conversations DROP CONSTRAINT %I', conname);
  END IF;
  ALTER TABLE conversations ADD CONSTRAINT conversations_channel_check
    CHECK (channel IN ('web', 'link', 'widget', 'api', 'telegram', 'whatsapp', 'delivery', 'workflow', 'embed'));
END
$conv$;

-- Usage records gain a channel message kind, so delivery is metered once.
DO $usage$
DECLARE
  conname text;
BEGIN
  SELECT c.conname INTO conname
  FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
  WHERE t.relname = 'usage_records' AND c.contype = 'c' AND pg_get_constraintdef(c.oid) LIKE '%kind%';
  IF conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE usage_records DROP CONSTRAINT %I', conname);
  END IF;
  ALTER TABLE usage_records ADD CONSTRAINT usage_records_kind_check
    CHECK (kind IN ('tokens_in', 'tokens_out', 'tool_execution', 'voice_chars',
                    'embedding_tokens', 'storage_bytes', 'channel_message'));
END
$usage$;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  clients, client_identities, channel_identities, agent_deployments,
  agent_deployment_versions, agent_access_channels, client_access_sessions,
  client_access_otps, channel_messages, channel_webhook_events,
  client_onboarding_sessions, delivery_approvals
TO nexus_app;

DO $rls$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'clients', 'client_identities', 'channel_identities', 'agent_deployments',
    'agent_deployment_versions', 'agent_access_channels', 'client_access_sessions',
    'client_access_otps', 'channel_messages', 'channel_webhook_events',
    'client_onboarding_sessions', 'delivery_approvals'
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
$rls$;
