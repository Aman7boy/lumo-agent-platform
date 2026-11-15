-- AI providers, models, agents, agent tooling.

CREATE TABLE IF NOT EXISTS ai_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('openai', 'openai_compatible', 'anthropic', 'gemini', 'ollama')),
  base_url text,
  api_key_enc text,
  api_key_hint text,
  extra_headers jsonb NOT NULL DEFAULT '{}'::jsonb,
  timeout_ms integer NOT NULL DEFAULT 60000,
  capabilities text[] NOT NULL DEFAULT ARRAY['chat']::text[],
  is_enabled boolean NOT NULL DEFAULT true,
  is_system boolean NOT NULL DEFAULT false,
  last_test_status text CHECK (last_test_status IN ('ok', 'error')),
  last_test_error text,
  last_tested_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_providers_org_idx ON ai_providers (org_id);

CREATE TABLE IF NOT EXISTS ai_models (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  provider_id uuid NOT NULL REFERENCES ai_providers(id) ON DELETE CASCADE,
  model_id text NOT NULL,
  display_name text NOT NULL,
  context_window integer,
  capabilities text[] NOT NULL DEFAULT ARRAY['chat']::text[],
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'discovered')),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_id, model_id)
);
CREATE INDEX IF NOT EXISTS ai_models_provider_idx ON ai_models (provider_id);

CREATE TABLE IF NOT EXISTS voice_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('elevenlabs', 'openai', 'google', 'deepgram', 'cartesia', 'custom')),
  base_url text,
  api_key_enc text,
  api_key_hint text,
  extra_headers jsonb NOT NULL DEFAULT '{}'::jsonb,
  capabilities text[] NOT NULL DEFAULT ARRAY['tts']::text[],
  is_enabled boolean NOT NULL DEFAULT true,
  is_system boolean NOT NULL DEFAULT false,
  last_test_status text CHECK (last_test_status IN ('ok', 'error')),
  last_test_error text,
  last_tested_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voice_providers_org_idx ON voice_providers (org_id);

CREATE TABLE IF NOT EXISTS voice_models (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  provider_id uuid NOT NULL REFERENCES voice_providers(id) ON DELETE CASCADE,
  voice_id text NOT NULL,
  display_name text NOT NULL,
  language text NOT NULL DEFAULT 'en',
  gender text,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_id, voice_id)
);
CREATE INDEX IF NOT EXISTS voice_models_provider_idx ON voice_models (provider_id);

CREATE TABLE IF NOT EXISTS agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text,
  category text NOT NULL DEFAULT 'custom',
  purpose text,
  instructions text NOT NULL DEFAULT '',
  ai_provider_id uuid REFERENCES ai_providers(id) ON DELETE SET NULL,
  ai_model text,
  temperature numeric(3, 2) NOT NULL DEFAULT 0.70 CHECK (temperature >= 0 AND temperature <= 2),
  max_tokens integer NOT NULL DEFAULT 1024 CHECK (max_tokens > 0 AND max_tokens <= 32000),
  top_p numeric(3, 2) NOT NULL DEFAULT 1.00 CHECK (top_p > 0 AND top_p <= 1),
  fallback_model text,
  voice_provider_id uuid REFERENCES voice_providers(id) ON DELETE SET NULL,
  voice_model_id uuid REFERENCES voice_models(id) ON DELETE SET NULL,
  voice_settings jsonb NOT NULL DEFAULT '{"speed": 1, "language": "en"}'::jsonb,
  memory_mode text NOT NULL DEFAULT 'conversation'
    CHECK (memory_mode IN ('disabled', 'conversation', 'long_term', 'organization')),
  memory_config jsonb NOT NULL DEFAULT '{"maxMessages": 20, "autoSummarize": false}'::jsonb,
  permissions jsonb NOT NULL DEFAULT '{"allowTools": true, "requireApprovalForSensitive": true}'::jsonb,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  template text,
  avatar_color text NOT NULL DEFAULT '#39FF14',
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS agents_org_idx ON agents (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS agents_status_idx ON agents (org_id, status) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS agent_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  version integer NOT NULL,
  snapshot jsonb NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_id, version)
);

CREATE TABLE IF NOT EXISTS agent_instructions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('system', 'personality', 'guardrails', 'format')),
  content text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_instructions_agent_idx ON agent_instructions (agent_id, position);

CREATE TABLE IF NOT EXISTS tools (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  key text NOT NULL,
  name text NOT NULL,
  description text NOT NULL,
  category text NOT NULL DEFAULT 'custom',
  kind text NOT NULL CHECK (kind IN ('builtin', 'http', 'integration')),
  schema jsonb NOT NULL DEFAULT '{"type":"object","properties":{}}'::jsonb,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  requires_approval boolean NOT NULL DEFAULT false,
  is_system boolean NOT NULL DEFAULT false,
  is_enabled boolean NOT NULL DEFAULT true,
  integration_id text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS tools_key_unique_idx
  ON tools (COALESCE(org_id, '00000000-0000-0000-0000-000000000000'::uuid), key);
CREATE INDEX IF NOT EXISTS tools_org_idx ON tools (org_id);

CREATE TABLE IF NOT EXISTS agent_tools (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  tool_id uuid NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  requires_approval boolean,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_id, tool_id)
);

CREATE TABLE IF NOT EXISTS tool_executions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  agent_id uuid REFERENCES agents(id) ON DELETE SET NULL,
  tool_id uuid REFERENCES tools(id) ON DELETE SET NULL,
  tool_key text NOT NULL,
  conversation_id uuid,
  message_id uuid,
  arguments jsonb NOT NULL DEFAULT '{}'::jsonb,
  result jsonb,
  status text NOT NULL DEFAULT 'running'
    CHECK (status IN ('pending_approval', 'approved', 'rejected', 'running', 'success', 'error', 'timeout', 'denied')),
  error text,
  duration_ms integer,
  requires_approval boolean NOT NULL DEFAULT false,
  approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  continuation jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS tool_executions_org_idx ON tool_executions (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS tool_executions_agent_idx ON tool_executions (agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS tool_executions_pending_idx ON tool_executions (org_id, status)
  WHERE status = 'pending_approval';
