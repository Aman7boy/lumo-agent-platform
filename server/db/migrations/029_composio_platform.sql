-- Platform-level Composio configuration (Platform Owner console) and
-- approval expiry for tool executions.
--
-- The platform row stores the Composio project API key encrypted at rest
-- (AES-256-GCM via encryptSecret) plus the subscription id so the service
-- can PATCH the single webhook subscription per project. A server
-- environment variable (COMPOSIO_API_KEY) still works as a fallback for
-- deployments that prefer env-only configuration; the console value wins
-- when set. Customer connected-account references stay in
-- integration_credentials; nothing here can leak a customer account.

CREATE TABLE IF NOT EXISTS platform_composio_settings (
  id boolean PRIMARY KEY DEFAULT true,
  api_key_enc text,
  base_url text NOT NULL DEFAULT 'https://backend.composio.dev/api/v3.1',
  webhook_subscription_id text,
  webhook_url text,
  webhook_secret_enc text,
  webhook_public_url text,
  last_verified_at timestamptz,
  last_verification_error text,
  last_verification_status text,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT platform_composio_settings_singleton CHECK (id = true)
);

INSERT INTO platform_composio_settings (id) VALUES (true)
ON CONFLICT (id) DO NOTHING;

-- Approvals expire. An approval is bound to the exact execution (tenant,
-- agent, tool, arguments, continuation) and dies after this timestamp
-- even if nobody acts on it.
ALTER TABLE tool_executions
  ADD COLUMN IF NOT EXISTS approval_expires_at timestamptz;
