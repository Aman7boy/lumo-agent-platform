-- Conversation summarization for long-term memory

CREATE TABLE IF NOT EXISTS conversation_summaries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  agent_id uuid REFERENCES agents(id) ON DELETE SET NULL,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  summary text NOT NULL DEFAULT '',
  message_count integer NOT NULL DEFAULT 0,
  token_count integer NOT NULL DEFAULT 0,
  last_message_id uuid REFERENCES messages(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id)
);
CREATE INDEX IF NOT EXISTS conversation_summaries_org_idx ON conversation_summaries (org_id);
CREATE INDEX IF NOT EXISTS conversation_summaries_agent_idx ON conversation_summaries (agent_id);

-- Add missing columns if the table already existed from an earlier version
ALTER TABLE conversation_summaries ADD COLUMN IF NOT EXISTS agent_id uuid REFERENCES agents(id) ON DELETE SET NULL;
ALTER TABLE conversation_summaries ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE conversation_summaries ADD COLUMN IF NOT EXISTS last_message_id uuid REFERENCES messages(id) ON DELETE SET NULL;
ALTER TABLE conversation_summaries ADD COLUMN IF NOT EXISTS token_count integer NOT NULL DEFAULT 0;

-- Tenant isolation grants and RLS
GRANT SELECT, INSERT, UPDATE, DELETE ON conversation_summaries TO nexus_app;
ALTER TABLE conversation_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_summaries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON conversation_summaries;
CREATE POLICY tenant_isolation ON conversation_summaries FOR ALL TO nexus_app
  USING (org_id = app_current_org() OR app_is_platform_admin())
  WITH CHECK (org_id = app_current_org() OR app_is_platform_admin());