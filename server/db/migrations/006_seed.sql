-- Reference data: plans, integration catalog, built-in tools, platform settings.

INSERT INTO plans (id, name, description, price_cents, agent_limit, member_limit, monthly_token_limit,
                   monthly_tool_limit, monthly_voice_chars, storage_mb, features, is_public, sort_order)
VALUES
  ('free', 'Free', 'Explore the platform with one agent.', 0, 1, 2, 50000, 200, 0, 100,
   '{"support":"community","customProviders":true,"knowledge":true}'::jsonb, true, 1),
  ('starter', 'Starter', 'For solo builders shipping their first agents.', 2900, 3, 5, 500000, 2000, 50000, 1024,
   '{"support":"email","customProviders":true,"knowledge":true,"workflows":true}'::jsonb, true, 2),
  ('professional', 'Professional', 'For teams running agents in production.', 9900, 10, 15, 2000000, 10000, 250000, 10240,
   '{"support":"priority","customProviders":true,"knowledge":true,"workflows":true,"api":true}'::jsonb, true, 3),
  ('business', 'Business', 'Scale across departments and channels.', 29900, 50, 50, 10000000, 50000, 1000000, 102400,
   '{"support":"priority","customProviders":true,"knowledge":true,"workflows":true,"api":true,"audit":true}'::jsonb, true, 4),
  ('enterprise', 'Enterprise', 'Custom limits, SSO and dedicated support.', 0, NULL, NULL, NULL, NULL, NULL, NULL,
   '{"support":"dedicated","customProviders":true,"knowledge":true,"workflows":true,"api":true,"audit":true,"sso":true}'::jsonb, true, 5)
ON CONFLICT (id) DO NOTHING;

INSERT INTO integrations (id, name, category, description, auth_type, config_schema, docs_url, capabilities, sort_order)
VALUES
  ('telegram', 'Telegram', 'Communication', 'Deploy agents as Telegram bots and receive messages through webhooks.', 'bot_token',
   $cfg$[{"key":"bot_token","label":"Bot token","type":"password","required":true,"placeholder":"123456:ABC-DEF...","help":"Create a bot with @BotFather and paste the HTTP API token."},{"key":"bot_username","label":"Bot username","type":"text","required":false,"placeholder":"@my_agent_bot"}]$cfg$::jsonb,
   'https://core.telegram.org/bots/api', ARRAY['send_message', 'receive_message'], 1),
  ('slack', 'Slack', 'Communication', 'Post agent output into Slack channels using incoming webhooks.', 'webhook',
   $cfg$[{"key":"webhook_url","label":"Incoming webhook URL","type":"password","required":true,"placeholder":"https://hooks.slack.com/services/..."}]$cfg$::jsonb,
   'https://api.slack.com/messaging/webhooks', ARRAY['post_message'], 2),
  ('discord', 'Discord', 'Communication', 'Send agent messages to a Discord channel webhook.', 'webhook',
   $cfg$[{"key":"webhook_url","label":"Channel webhook URL","type":"password","required":true,"placeholder":"https://discord.com/api/webhooks/..."}]$cfg$::jsonb,
   'https://discord.com/developers/docs/resources/webhook', ARRAY['post_message'], 3),
  ('gmail', 'Gmail', 'Communication', 'Read and send Gmail messages with OAuth 2.0.', 'oauth2',
   $cfg$[{"key":"client_id","label":"OAuth client ID","type":"text","required":true},{"key":"client_secret","label":"OAuth client secret","type":"password","required":true}]$cfg$::jsonb,
   'https://developers.google.com/gmail/api', ARRAY['send_email', 'read_email'], 4),
  ('outlook', 'Microsoft Outlook', 'Communication', 'Email through Microsoft Graph with OAuth 2.0.', 'oauth2',
   $cfg$[{"key":"tenant_id","label":"Tenant ID","type":"text","required":true},{"key":"client_id","label":"Client ID","type":"text","required":true},{"key":"client_secret","label":"Client secret","type":"password","required":true}]$cfg$::jsonb,
   'https://learn.microsoft.com/graph/api/resources/mail-api-overview', ARRAY['send_email', 'read_email'], 5),
  ('whatsapp', 'WhatsApp Business', 'Communication', 'Send WhatsApp messages through the Cloud API.', 'api_key',
   $cfg$[{"key":"phone_number_id","label":"Phone number ID","type":"text","required":true},{"key":"access_token","label":"Access token","type":"password","required":true}]$cfg$::jsonb,
   'https://developers.facebook.com/docs/whatsapp/cloud-api', ARRAY['send_message'], 6),
  ('google_calendar', 'Google Calendar', 'Productivity', 'Read and create calendar events.', 'oauth2',
   $cfg$[{"key":"client_id","label":"OAuth client ID","type":"text","required":true},{"key":"client_secret","label":"OAuth client secret","type":"password","required":true}]$cfg$::jsonb,
   'https://developers.google.com/calendar/api', ARRAY['list_events', 'create_event'], 7),
  ('google_drive', 'Google Drive', 'Productivity', 'Import files from Drive into agent knowledge.', 'oauth2',
   $cfg$[{"key":"client_id","label":"OAuth client ID","type":"text","required":true},{"key":"client_secret","label":"OAuth client secret","type":"password","required":true}]$cfg$::jsonb,
   'https://developers.google.com/drive/api', ARRAY['list_files', 'download_file'], 8),
  ('google_sheets', 'Google Sheets', 'Productivity', 'Read and append rows in spreadsheets.', 'oauth2',
   $cfg$[{"key":"client_id","label":"OAuth client ID","type":"text","required":true},{"key":"client_secret","label":"OAuth client secret","type":"password","required":true}]$cfg$::jsonb,
   'https://developers.google.com/sheets/api', ARRAY['read_rows', 'append_row'], 9),
  ('notion', 'Notion', 'Productivity', 'Search and read Notion pages as knowledge.', 'api_key',
   $cfg$[{"key":"integration_token","label":"Internal integration token","type":"password","required":true,"placeholder":"secret_..."}]$cfg$::jsonb,
   'https://developers.notion.com/reference/intro', ARRAY['search', 'read_page'], 10),
  ('microsoft365', 'Microsoft 365', 'Productivity', 'Files and calendars through Microsoft Graph.', 'oauth2',
   $cfg$[{"key":"tenant_id","label":"Tenant ID","type":"text","required":true},{"key":"client_id","label":"Client ID","type":"text","required":true},{"key":"client_secret","label":"Client secret","type":"password","required":true}]$cfg$::jsonb,
   'https://learn.microsoft.com/graph/overview', ARRAY['files', 'calendar'], 11),
  ('stripe', 'Stripe', 'Business', 'Read payments and customers for finance agents.', 'api_key',
   $cfg$[{"key":"secret_key","label":"Secret key","type":"password","required":true,"placeholder":"sk_live_..."}]$cfg$::jsonb,
   'https://docs.stripe.com/api', ARRAY['balance', 'list_customers'], 12),
  ('shopify', 'Shopify', 'Business', 'Orders, products and inventory through the Admin API.', 'api_key',
   $cfg$[{"key":"shop_domain","label":"Shop domain","type":"text","required":true,"placeholder":"my-store.myshopify.com"},{"key":"access_token","label":"Admin API access token","type":"password","required":true}]$cfg$::jsonb,
   'https://shopify.dev/docs/api/admin-rest', ARRAY['orders', 'products'], 13),
  ('custom_rest', 'Custom REST API', 'Developer', 'Connect any REST API with custom headers and authentication.', 'custom',
   $cfg$[{"key":"base_url","label":"Base URL","type":"url","required":true,"placeholder":"https://api.example.com"},{"key":"auth_header","label":"Auth header name","type":"text","required":false,"placeholder":"Authorization"},{"key":"auth_value","label":"Auth header value","type":"password","required":false,"placeholder":"Bearer ..."}]$cfg$::jsonb,
   null, ARRAY['request'], 14),
  ('webhook', 'Outbound webhook', 'Developer', 'POST agent results to an HTTPS endpoint you control.', 'webhook',
   $cfg$[{"key":"webhook_url","label":"Endpoint URL","type":"url","required":true,"placeholder":"https://example.com/hooks/agent"},{"key":"signing_secret","label":"Signing secret","type":"password","required":false}]$cfg$::jsonb,
   null, ARRAY['post'], 15)
ON CONFLICT (id) DO NOTHING;

INSERT INTO tools (org_id, key, name, description, category, kind, schema, config, is_system, is_enabled)
VALUES
  (NULL, 'knowledge_search', 'Search knowledge base', 'Search the agent knowledge base for relevant passages before answering.',
   'Information', 'builtin',
   $cfg${"type":"object","properties":{"query":{"type":"string","description":"Natural language search query"},"limit":{"type":"integer","description":"Max passages (1-10)","minimum":1,"maximum":10}},"required":["query"]}$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'memory_save', 'Save to memory', 'Persist an important fact about the user or organization for future conversations.',
   'Memory', 'builtin',
   $cfg${"type":"object","properties":{"key":{"type":"string","description":"Short label for the fact"},"value":{"type":"string","description":"The fact to remember"},"scope":{"type":"string","enum":["user","organization"],"description":"Who the fact belongs to"},"importance":{"type":"integer","minimum":1,"maximum":5}},"required":["key","value"]}$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'memory_search', 'Search memory', 'Look up previously stored facts about the user or organization.',
   'Memory', 'builtin',
   $cfg${"type":"object","properties":{"query":{"type":"string"},"scope":{"type":"string","enum":["user","organization","all"]}},"required":["query"]}$cfg$::jsonb,
   '{}'::jsonb, true, true),
  (NULL, 'current_time', 'Current date and time', 'Return the current UTC date and time for time-sensitive answers.',
   'Utility', 'builtin',
   $cfg${"type":"object","properties":{"timezone":{"type":"string","description":"IANA timezone, defaults to UTC"}}}$cfg$::jsonb,
   '{}'::jsonb, true, true)
ON CONFLICT DO NOTHING;

INSERT INTO platform_settings (key, value) VALUES
  ('general', $cfg${"signupEnabled":true,"defaultPlan":"free","supportEmail":"support@nexus.local","platformName":"Lumo"}$cfg$::jsonb),
  ('billing', $cfg${"paymentProvider":"none","currency":"usd","configured":false}$cfg$::jsonb)
ON CONFLICT (key) DO NOTHING;
