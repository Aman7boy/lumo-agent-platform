-- Telegram configuration settings for the Integrations -> Telegram -> Configuration
-- tab. Existing encrypted columns (token_enc, webhook_secret_enc) stay the source
-- of truth; this migration only adds the mask hint, an optional webhook URL
-- override and the last successful webhook timestamp.

ALTER TABLE telegram_bots ADD COLUMN IF NOT EXISTS webhook_secret_hint text;
ALTER TABLE telegram_bots ADD COLUMN IF NOT EXISTS webhook_url_override text;
ALTER TABLE telegram_bots ADD COLUMN IF NOT EXISTS last_success_at timestamptz;
