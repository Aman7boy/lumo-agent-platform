-- Composio connection lifecycle states.
--
-- The Integration Center needs to show the difference between a connection
-- that is still authorizing, one that failed, one that expired and one that
-- was revoked upstream. `status_reason` stores the provider's explanation.
ALTER TABLE integration_credentials
  ADD COLUMN IF NOT EXISTS status_reason text;

ALTER TABLE integration_credentials DROP CONSTRAINT IF EXISTS integration_credentials_status_check;
ALTER TABLE integration_credentials
  ADD CONSTRAINT integration_credentials_status_check
  CHECK (status IN ('unconfigured', 'pending', 'connected', 'error', 'failed', 'expired', 'revoked'));
