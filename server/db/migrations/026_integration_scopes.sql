-- Connection scopes for OAuth state, and truthful capability correction.
-- Connections already record scope in metadata; OAuth state now persists it
-- explicitly so completion does not need to guess.

ALTER TABLE integration_oauth_states
  ADD COLUMN IF NOT EXISTS connection_scope text NOT NULL DEFAULT 'org_workspace'
  CHECK (connection_scope IN ('personal', 'org_member', 'org_workspace'));

-- Seed capabilities historically overclaimed operations that no connector
-- implements. The API now derives capability labels from implemented
-- operations; keep the stored column honest for other readers.
UPDATE integrations SET capabilities = ARRAY['send_message']
  WHERE id = 'telegram' AND capabilities @> ARRAY['receive_message'];
UPDATE integrations SET capabilities = ARRAY['send_email', 'search_messages']
  WHERE id = 'gmail';
UPDATE integrations SET capabilities = ARRAY['send_email', 'list_files', 'list_events']
  WHERE id = 'outlook';
UPDATE integrations SET capabilities = ARRAY['list_files', 'get_file']
  WHERE id = 'google_drive';
UPDATE integrations SET capabilities = ARRAY['read_range', 'append_row']
  WHERE id = 'google_sheets';
UPDATE integrations SET capabilities = ARRAY['search']
  WHERE id = 'notion';
UPDATE integrations SET capabilities = ARRAY['send_email', 'list_files', 'list_events']
  WHERE id = 'microsoft365';
UPDATE integrations SET capabilities = ARRAY['orders']
  WHERE id = 'shopify' AND capabilities @> ARRAY['products'];
UPDATE integrations SET capabilities = ARRAY['list_contacts', 'create_contact']
  WHERE id = 'hubspot';
