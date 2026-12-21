-- Agent memory retention and access tracking
-- Add columns only if they don't already exist

ALTER TABLE agent_memory ADD COLUMN IF NOT EXISTS ttls_at timestamptz;
ALTER TABLE agent_memory ADD COLUMN IF NOT EXISTS access_count integer NOT NULL DEFAULT 0;
ALTER TABLE agent_memory ADD COLUMN IF NOT EXISTS accessed_at timestamptz;

ALTER TABLE agents ADD COLUMN IF NOT EXISTS memory_retention_config jsonb NOT NULL DEFAULT '{"maxMessages": 20, "autoSummarize": false, "retentionDays": 90, "maxMemoryEntries": 100}'::jsonb;

-- Create indexes if they don't exist (best-effort; pglite may not enforce)
CREATE INDEX IF NOT EXISTS agent_memory_importance_idx ON agent_memory (importance DESC, last_used_at DESC);
CREATE INDEX IF NOT EXISTS agent_memory_ttls_idx ON agent_memory (ttls_at) WHERE ttls_at IS NOT NULL;