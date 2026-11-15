-- Conversations, deployments, public API keys, usage metering, integrations.

CREATE TABLE IF NOT EXISTS conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  channel text NOT NULL DEFAULT 'web'
    CHECK (channel IN ('web', 'link', 'widget', 'api', 'telegram', 'workflow', 'embed')),
  external_ref text,
  title text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'awaiting_approval')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_message_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversations_org_idx ON conversations (org_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS conversations_agent_idx ON conversations (agent_id, last_message_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS conversations_external_idx
  ON conversations (agent_id, external_ref) WHERE external_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
  content text NOT NULL DEFAULT '',
  tool_calls jsonb,
  tool_call_id text,
  tool_name text,
  tokens_in integer NOT NULL DEFAULT 0,
  tokens_out integer NOT NULL DEFAULT 0,
  model text,
  provider text,
  latency_ms integer,
  status text NOT NULL DEFAULT 'complete' CHECK (status IN ('complete', 'error', 'awaiting_approval')),
  error text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_conversation_idx ON messages (conversation_id, created_at);
CREATE INDEX IF NOT EXISTS messages_org_idx ON messages (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS deployments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('link', 'widget', 'telegram', 'api', 'webhook')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'error')),
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  public_key text NOT NULL UNIQUE,
  secret_enc text,
  last_error text,
  last_activity_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_id, channel)
);
CREATE INDEX IF NOT EXISTS deployments_org_idx ON deployments (org_id);

CREATE TABLE IF NOT EXISTS api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  prefix text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  scopes text[] NOT NULL DEFAULT ARRAY['agents:run']::text[],
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS api_keys_org_idx ON api_keys (org_id);

CREATE TABLE IF NOT EXISTS usage_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id uuid REFERENCES agents(id) ON DELETE SET NULL,
  kind text NOT NULL
    CHECK (kind IN ('tokens_in', 'tokens_out', 'tool_execution', 'voice_chars', 'embedding_tokens', 'storage_bytes')),
  quantity numeric(18, 4) NOT NULL DEFAULT 0,
  cost_usd numeric(12, 6) NOT NULL DEFAULT 0,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_records_org_idx ON usage_records (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS usage_records_kind_idx ON usage_records (org_id, kind, created_at DESC);

CREATE TABLE IF NOT EXISTS integrations (
  id text PRIMARY KEY,
  name text NOT NULL,
  category text NOT NULL,
  description text NOT NULL,
  auth_type text NOT NULL CHECK (auth_type IN ('api_key', 'webhook', 'bot_token', 'oauth2', 'custom')),
  config_schema jsonb NOT NULL DEFAULT '[]'::jsonb,
  docs_url text,
  capabilities text[] NOT NULL DEFAULT ARRAY[]::text[],
  is_available boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS integration_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  integration_id text NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  name text NOT NULL DEFAULT 'default',
  credentials_enc text NOT NULL,
  status text NOT NULL DEFAULT 'unconfigured' CHECK (status IN ('unconfigured', 'connected', 'error')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_verified_at timestamptz,
  last_error text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, integration_id, name)
);
CREATE INDEX IF NOT EXISTS integration_credentials_org_idx ON integration_credentials (org_id);
