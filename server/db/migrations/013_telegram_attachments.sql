-- Telegram attachments: media/file storage metadata for the Telegram inbox.
-- One row per attachment per message, scoped to organization.

CREATE TABLE IF NOT EXISTS telegram_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id uuid NOT NULL,
  telegram_file_id bigint NOT NULL,           -- Telegram Update message_id or file unique identifier
  telegram_unique_id text NOT NULL,          -- Telegram file_unique_id (global, stable)
  original_filename text,                    -- Original filename if available
  mime_type text,                            -- MIME type (validated, not trusted from Telegram alone)
  file_size_bytes bigint,                    -- File size in bytes
  file_category text,                        -- e.g. 'image', 'video', 'audio', 'document', 'sticker'
  storage_object_key text,                   -- Internal private storage key
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  downloaded_at timestamptz,
  processing_status text NOT NULL DEFAULT 'pending'
    CHECK (processing_status IN ('pending', 'downloading', 'processed', 'failed')),
  processing_error text,                     -- Error message if processing failed
  download_url_expires_at timestamptz,       -- When the short-lived download link expires
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS telegram_attachments_org_idx ON telegram_attachments (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS telegram_attachments_conv_idx ON telegram_attachments (conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS telegram_attachments_msg_idx ON telegram_attachments (message_id);
CREATE INDEX IF NOT EXISTS telegram_attachments_status_idx ON telegram_attachments (processing_status);