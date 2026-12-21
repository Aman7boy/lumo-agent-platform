# Integration Infrastructure Audit

Date: 2026-12-12. Scope: source inspection of the Integration Center
(marketplace frontend, catalog, Composio client, OAuth/PKCE, native + OAuth
connectors, credential storage, tool engine, agent assignment, custom API,
webhooks, admin controls, schema/migrations, tests). No code was changed for
this audit; findings below were verified against the source, not against
marketing copy.

## Executive summary

This is **not** a fake page. A substantial real backend exists: an encrypted
credential store (AES-256-GCM), a documented Composio REST v3.1 client
(`x-api-key`), OAuth 2.0 + PKCE for Google/Microsoft/Slack/Notion/GitHub/
HubSpot, 9 native API-key/webhook connectors, 10 OAuth connectors, custom
REST actions executed through the tool engine, SSRF-safe outbound fetch,
tenant RLS, agent assignment checks at execution time, approval flow, and
execution/usage logging.

The marketplace **looks fake and fails in real use** because of specific,
fixable defects — not because the backend is imaginary:

1. **Composio connections crash.** `completeComposioConnection` does
   `JSON.parse(credential.metadata?.ownership || 'null')`. `metadata` is a
   jsonb column, so the driver returns an object; `.ownership` is an object,
   and `JSON.parse(object)` throws. The same class of bug exists in
   `executeComposioAction` (`JSON.parse(credential.metadata || '{}')`).
   Net effect: the OAuth callback and every Composio tool execution fail
   with a server error after the user has already authorised.
2. **Custom API actions never send their auth headers.** `buildActionRequest`
   builds `headers` including `authorization`/`x-api-key`, then filters them
   into `safeHeaders` for display **and reuses that filtered object for the
   real request**. Authenticated APIs reject every call; the connection test
   (generic `customRestConnector`) also only sends `auth_header`, not the
   `bearer`/`api_key`/`basic` modes the action builder supports.
3. **The marketplace overclaims.** `capabilities` in the seed catalogue list
   operations no connector implements (Drive `download_file`, Gmail/Outlook
   `read_email`, Sheets `read_rows`, Shopify `products`, Telegram
   `receive_message`, HubSpot `companies/deals`). The frontend renders these
   as feature badges, so cards promise actions that do not exist.
4. **Catalog rows for OAuth providers still carry credential form schemas**
   (`client_id`/`client_secret` fields). `listCatalog` in
   `server/services/integrations.ts` drops `configSchema` (`configSchema: []`),
   and the Tools page derives fields from it, falling back to a single
   generic "API key" field — so Gmail/Outlook/etc. show a nonsense credential
   form instead of "configuration required".
5. **Status is not truthful.** Every catalogued row gets a connect/count
   badge; `configured` is only computed for OAuth rows. A Composio toolkit
   whose project has no enabled auth config (or whose key lacks
   `connected_accounts` permission) is shown as fully "Available" until the
   user clicks Connect and hits late failures. Composio catalog errors are
   silently swallowed (`catch {}` in `getCatalog`), so a broken/insufficient
   key looks identical to a healthy one.
6. **Composio tool discovery is truncated and untyped.** `listToolsForToolkit`
   fetches one page of 100 with no cursor following, drops tools without
   `input_parameters`, and carries no risk/read-write/scopes metadata.
   `executeComposioTool` defaults `successful` to `true` when the field is
   absent — a provider failure without the flag becomes a fake success.
   Disconnection only calls `POST .../revoke` (best effort, swallowed);
   the documented `DELETE /connected_accounts/{id}?revoke_on_delete=true`
   is not used, so the Composio-side record survives.
7. **Connection ownership is hardcoded.** The Composio start route always
   passes `ownership: 'org_workspace'`. `personal`/`org_member` scopes exist
   in the service but are unreachable from the UI/API. Native/OAuth
   connections record `created_by` but expose no scope, so "multiple
   accounts per provider" works only via distinct connection names.
8. **Errors leak arguments and hide causes.** `listIntegrationExecutions`
   returns raw `tool_executions.arguments` to the browser (can contain
   emails, message bodies). Composio permission failures (403
   `APIKey_InsufficientPermissions`) surface as generic upstream text with
   no diagnostic state.
9. **Duplicate/dead surfaces.** `server/routes/tools.ts` exports a second,
   unmounted `integrationsRouter` (catalog + credentials) that shadows the
   real one in the file; `listCatalog`/`saveCredentials` in
   `services/integrations.ts` are thin re-exports kept alive by it. The
   Tools page still has its own integrations section with a stale
   `/integrations/credentials/:id/test` call shape and generic "API key"
   fallback fields.
10. **No live credentials in this environment.** `.env.local` contains no
    `COMPOSIO_API_KEY` and no OAuth client id/secret pairs, so no real
    OAuth flow, Composio link, or live provider execution can be verified
    here. Prior test failures (403 `APIKey_InsufficientPermissions` on
    `POST /connected_accounts/link`) are environment permission failures,
    not code failures — but they were also indistinguishable in the UI.

## Per-integration classification

"Real" = connector code calls the provider's documented API. "Verified" =
a live call succeeded here (none — no provider credentials are configured).

| Integration | Path | Classification | Notes |
| --- | --- | --- | --- |
| Telegram | native bot token | Real, unverified live | `getMe` test, `sendMessage`. `receive_message` capability claimed, not implemented as a tool (inbound handled by Telegram Center). |
| Slack (webhook) | native webhook | Real, unverified live | Posts to incoming webhook. |
| Slack (OAuth) | OAuth + connector | Real, unverified live | `chat.postMessage`, `conversations.list`. Shares the `slack` catalog id with the webhook connector — one id, two connectors; OAuth takes precedence in execution when mode is oauth2. |
| Discord | native webhook | Real, unverified live | Posts to channel webhook. |
| Gmail | OAuth (Google) | Real, incomplete claims | `send_email`, `search_messages` implemented; catalogue claims `read_email` (not implemented). |
| Google Calendar | OAuth (Google) | Real, unverified live | `list_events`, `create_event`. |
| Google Drive | OAuth (Google) | Real, incomplete claims | `list_files`, `get_file`; catalogue claims `download_file` (not implemented). |
| Google Sheets | OAuth (Google) | Real, incomplete claims | `read_range`, `append_row`; catalogue claims `read_rows` (not implemented). |
| Google Docs | — | Not implemented | No catalog row, no connector. Only reachable via Composio toolkits. |
| Outlook / Microsoft 365 | OAuth (Microsoft) | Real, incomplete claims | Graph `sendMail`, OneDrive list, calendar list; catalogue claims `read_email` (not implemented). `outlook` and `microsoft365` share one connector. |
| Microsoft Teams / SharePoint | — | Not implemented | No connector. Composio-only. |
| Notion | API key + OAuth | Real, unverified live | API-key connector (`search`) and OAuth connector (`search`, `retrieve_page`). Catalogue says `read_page`; implemented key is `retrieve_page`. |
| WhatsApp Business | native API key | Real, unverified live | Cloud API `messages`. |
| Stripe | native API key | Real, unverified live | `balance`, `list_customers` (read-only; description says "payments"). |
| Shopify | native API key | Real, incomplete claims | `orders` only; catalogue claims `products` (not implemented). |
| Custom REST | native + actions | Real but broken | Auth headers stripped before the real request (finding 2). SSRF-safe fetch, templating, approval and logging are real. |
| Outbound webhook | native webhook | Real, unverified live | POSTs JSON payload to user endpoint. |
| GitHub | OAuth | Real, unverified live | `list_repos`, `list_issues`, `create_issue`. |
| HubSpot | OAuth | Real, incomplete claims | `list_contacts`, `create_contact`; catalogue/description claim companies & deals (not implemented). |
| Composio toolkits | Composio v3.1 | Real client, broken paths | Findings 1, 5, 6. Toolkit list, auth-config lookup, link creation, execution are genuinely implemented against documented endpoints. |
| All other target providers (Salesforce, Pipedrive, Zoho, WooCommerce, PayPal, Trello, Asana, ClickUp, Jira, Linear, GitLab, Bitbucket, Sentry, Mailchimp, Brevo, ActiveCampaign, Meta, Google Ads, PostgreSQL/MySQL/MongoDB/Supabase/Neon/GCS/S3, n8n, Zapier, Make, Twilio, Airtable) | — | Not implemented | Correctly absent from the catalogue except via live Composio toolkits. Must remain absent until a connection path exists. |
| MCP servers | — | Not implemented | No MCP client exists in the agent engine. Not genuinely supported; no MCP page is created. |

## Capability overclaim detail (seed `capabilities` vs implemented operations)

- telegram: claims `receive_message` — not a tool operation.
- gmail: claims `read_email` — implemented: `search_messages`.
- outlook: claims `read_email` — no read-mail operation.
- google_drive: claims `download_file` — implemented: `list_files`, `get_file`.
- google_sheets: claims `read_rows` — implemented: `read_range`.
- notion: claims `read_page` — implemented: `search` (API key), `search`/`retrieve_page` (OAuth).
- microsoft365: claims `files`, `calendar` — implemented keys: `list_files`, `list_events`, `send_email`.
- shopify: claims `products` — implemented: `orders`.
- hubspot: description claims companies/deals — implemented: contacts only.

## Architecture notes

- Credentials: AES-256-GCM via `MASTER_KEY`/`ENCRYPTION_KEY`
  (`server/lib/crypto.ts`, `encryptJson`); never returned by list/detail
  APIs (verified in tests). OAuth PKCE verifiers are encrypted at rest;
  state is stored as a SHA-256 hash with 10-minute expiry and single use.
- Tenant isolation: `withTenant` + Postgres RLS (`app_current_org()`),
  cross-tenant tests exist and pass for connections/actions/activity.
- Execution: tool engine validates args against stored schema, checks
  agent permission `allowTools`, approval flag (tool default or per-agent
  override), then dispatches by provider; `tool_executions` + usage ledger
  written for success and failure. Integration execution additionally
  re-checks that the agent is assigned to the connection's credential.
- Agent ⇄ connection assignment: `PUT /integrations/connections/:id/agents`
  assigns **all** tools of a connection to selected agents. Per-tool
  selection exists only for Composio actions and custom REST actions.
  The agent builder already has a per-tool checkbox + approval override
  list (Tools & knowledge tab) — integration tools appear there because they
  are `tools` rows with `kind='integration'`.
- SSRF: `assertSafeUrl`/`safeFetch` block private/metadata/link-local
  addresses, re-validate every redirect hop, `SSRF_ALLOW_PRIVATE` is an
  explicit opt-in. Custom REST `path` templates reject absolute URLs.
- Webhooks (outbound, platform): `server/services/webhooks.ts` emits
  `integration.disconnected` etc. to tenant-configured endpoints. Inbound
  provider webhooks are not part of the Integration Center (Telegram has
  its own center).
- Platform owner: `admin-integrations` service exposes aggregates only
  (counts, success/failure, last error text) and enable/disable toggles,
  all audited. No tokens are exposed. There is no per-provider diagnostic
  (config present? reachable? key permissions?) — only a boolean
  `composio.configured`.

## Root cause statement

The marketplace failed because (a) two JSON-shape bugs crash every Composio
completion/execution, (b) custom API auth headers are filtered out before
sending, (c) catalogue capability claims and credential-form fallbacks
present operations and auth flows that do not exist, and (d) availability
status is derived from catalogue presence instead of verified configuration
(per-provider/config/permission checks). Fixing those — not redesigning —
is the correct scope. No provider can be marked "verified" until real
credentials exist in the deployment environment.
