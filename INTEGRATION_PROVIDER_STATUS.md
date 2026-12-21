# Integration Provider Status — Lumo

Date: 2026-12-12 · Truth source: implemented connector operations in code,
not the seeded `capabilities` column.

Legend: **Real** = implemented connector exists. **Composio-only** = available
only through a customer Composio connected account. **Not configured** = code
exists but platform env credentials absent, so the UI must show
`configuration_required`. **Not implemented** = no connector; must never be
shown as connectable.

| Provider | Path | Implemented operations | Status |
|---|---|---|---|
| Telegram | native | `send_message` | Real |
| Slack (webhook) | native | `post_message` | Real |
| Slack (OAuth) | Lumo OAuth | `post_message`, `list_channels` | Real, not configured without `SLACK_CLIENT_ID/SECRET` |
| Discord | native | `post_message` | Real |
| Gmail | Lumo OAuth | `send_email`, `search_messages` | Real, not configured without Google client env |
| Google Calendar | Lumo OAuth | `list_events`, `create_event` | Real, not configured (same Google env) |
| Google Drive | Lumo OAuth | `list_files`, `get_file` | Real, not configured |
| Google Sheets | Lumo OAuth | `read_range`, `append_row` | Real, not configured |
| Outlook | Lumo OAuth | `send_email`, `list_files`, `list_events` | Real, not configured without Microsoft client env |
| Microsoft 365 | Lumo OAuth | `send_email`, `list_files`, `list_events` | Real, not configured |
| Notion (API key) | native | `search` | Real |
| Notion (OAuth) | Lumo OAuth | `search`, `retrieve_page` | Real, not configured without Notion client env |
| GitHub | Lumo OAuth | `list_repos`, `list_issues`, `create_issue` | Real, not configured without GitHub client env |
| HubSpot | Lumo OAuth | `list_contacts`, `create_contact` | Real, not configured without HubSpot client env |
| Stripe | native | `balance`, `list_customers` | Real |
| WhatsApp | native | `send_message` | Real |
| Shopify | native | `orders` | Real |
| Custom REST API | native | `request` (+ user-defined actions) | Real |
| Webhook | native | `post` | Real |
| Salesforce, Pipedrive, Zoho, Freshsales | — | — | Not implemented (Composio-only if customer connects them there) |
| WooCommerce, PayPal | — | — | Not implemented |
| Trello, Asana, ClickUp, Jira, Linear | — | — | Not implemented |
| GitLab, Bitbucket, Sentry | — | — | Not implemented |
| Mailchimp, Brevo, ActiveCampaign, Meta, Google Ads | — | — | Not implemented |
| PostgreSQL, MySQL, MongoDB, Supabase, Neon, GCS, S3 | — | — | Not implemented |
| Google Docs, Microsoft Teams, OneDrive, SharePoint, Airtable, Twilio | — | — | Not implemented as native connectors |
| n8n, Zapier, Make | — | — | Not implemented |
| MCP servers | — | — | Not implemented (no MCP client in agent engine) |
| Any Composio toolkit | Composio | Live-discovered tools per toolkit | Real when a permitted Composio key is configured; entries are generated from `GET /toolkits`, never a local list |

## Notes

- Seed capabilities that were removed as overclaims: Telegram
  `receive_message`, Gmail/Outlook `read_email`, Drive `download_file`,
  Sheets `read_rows`, Notion `read_page`, Shopify `products`, HubSpot
  companies/deals, Microsoft365 `files`/`calendar` labels.
- "Real" means the connector code path exists and is exercised by mocked
  provider tests where noted; it does not mean a live account was connected
  in this environment. Live verification requires the env setup in
  `INTEGRATION_SETUP_GUIDE.md`.
