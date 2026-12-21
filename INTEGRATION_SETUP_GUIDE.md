# Integration Setup Guide — Lumo

Date: 2026-12-12 · Secrets belong in server environment / project secrets
only. Never commit them, never paste them into chat or frontend code.

## 1. Base requirements

- `MASTER_KEY` or `ENCRYPTION_KEY` set (AES-256-GCM credential encryption).
- Run migrations: the server migrator applies numbered files in order;
  `026_integration_scopes.sql` is included in the current set.
- App URLs must use HTTPS in production so OAuth callbacks work.

## 2. Composio (optional, enables live toolkit discovery)

1. Create a Composio project API key with permissions to read toolkits/tools
   **and** create connected accounts (`connected_accounts` write). A read-only
   key will list catalogues at best and cannot connect accounts — the
   Diagnostics tab reports `APIKey_InsufficientPermissions` honestly.
2. Set server env: `COMPOSIO_API_KEY=...`
3. Restart the API. Open Integration Center → Diagnostics: the probe should
   report OK and toolkits should list. If not, fix the key permissions first;
   do not expect connections to work.

## 3. Lumo-managed OAuth providers (optional, per provider)

Register an OAuth app with each provider and add its redirect URI pointing to
your deployment's `/api/integrations/oauth/callback` (check the route in
`server/routes/integrations.ts`):

| Provider | Env vars |
|---|---|
| Google (Gmail/Drive/Sheets/Calendar) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` |
| Microsoft (Outlook/365) | `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET` |
| Slack | `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` |
| Notion | `NOTION_CLIENT_ID`, `NOTION_CLIENT_SECRET` |
| GitHub | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` |
| HubSpot | `HUBSPOT_CLIENT_ID`, `HUBSPOT_CLIENT_SECRET` |

Until both values are set, the marketplace shows these as
`configuration_required` and Connect is disabled — that is correct behaviour,
not a bug.

## 4. API-key / webhook providers (no platform env needed)

Telegram, Discord, Slack webhook, Notion API key, Stripe, WhatsApp, Shopify,
and Custom REST connect with the customer's own credentials entered in the
Connect dialog. Choose a connection scope: Organization workspace (shared by
assigned agents), My organization member account, or Personal account.

## 5. Verify

1. Integration Center → Diagnostics: confirm Composio probe and per-provider
   missing-env list match what you configured.
2. Connect one low-risk integration (e.g. a test Telegram bot or a Custom
   REST echo endpoint).
3. Run "Test connection" — it must pass against the real provider before the
   connection shows as Connected.
4. Assign the connection to one agent, select specific tools, and run a chat
   turn that uses a read-only action. Check Activity for the execution log
   (argument values are never shown).
5. Disconnect and confirm the entry disappears and agents lose the tools.

## 6. What is not available

Providers marked "Not implemented" in `INTEGRATION_PROVIDER_STATUS.md`
(Salesforce, Jira, GitLab, databases, MCP, etc.) have no native connector.
Do not present them as connectable; they can only be reached if the customer
connects them through their own Composio account.
