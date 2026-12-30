# Lumo Composio OAuth Root Cause Report

Date: 2026-12-28
Scope: Phase 1 investigation of the existing Composio OAuth implementation in Lumo.
Method: source inspection, live read-only Composio API probes, live read-only
Neon PostgreSQL checks, and read-only checks of the published site. No secret
values are printed in this report.

## 1. Reported failure

Integration Center → Connect on an OAuth application failed with:

```
Could not start authorization
No enabled auth configuration exists for amelia in this Composio project. Create one in the Composio dashboard first.
```

## 2. Primary root cause

**Exact broken component**

- `beginComposioConnect()` in `server/services/integration-center.ts`
- `findAuthConfig()` in `server/lib/composio.ts`

Before the repair, `findAuthConfig(toolkitSlug)` asked Composio only for an
existing **Composio-managed** auth config (`GET /auth_configs?toolkit_slug=…
&is_composio_managed=true`). When nothing came back, `beginComposioConnect`
threw the quoted error immediately. It never created an auth configuration.

**Live evidence (read-only probes, 2026-12-28)**

| Probe | Result |
|---|---|
| `GET /api/v3.1/auth_configs?toolkit_slug=amelia&limit=100` | 200, **0 items** |
| `GET /api/v3.1/toolkits/amelia` → `composio_managed_auth_schemes` | `[]` |
| `GET /api/v3.1/toolkits/amelia` → `auth_config_details` | one mode: `S2S_OAUTH2` |
| Amelia `auth_config_creation.required` | `[]` (no fields needed to create the config) |
| Amelia `connected_account_initiation.required` | `full`, `client_id`, `client_secret` (asked on the hosted Connect Link page) |
| `GET /api/v3.1/auth_configs?toolkit_slug=gmail&limit=100` | 200, 1 managed `OAUTH2` config, status `ENABLED` |

**Why it broke**

Amelia has no Composio-managed login. It only supports a custom
`S2S_OAUTH2` configuration. Lumo assumed every toolkit already had an enabled
managed auth config, so any toolkit without one (Amelia and many others in the
catalog) could not start OAuth. The error message told the user to create the
config manually in the Composio dashboard.

The same limitation applied to OAuth2 toolkits with managed auth enabled in
Composio but not yet configured in this project: Lumo did not create the
managed config itself.

## 3. Second root cause: saved `composio_*` rows shadowed live toolkits

**Exact broken component**

- `mapCatalogRow()` and `getCatalog()` in `server/services/integration-center.ts`

**Live evidence**

The live `integrations` table contains 16 rows with `provider = 'composio'`:
`composio_0codekit`, `composio_0xarchive`, `composio_0xarchive_mcp`,
`composio_3gppscout_mcp`, `composio__1password`, `composio__21risk`,
`composio_active_campaign`, `composio_addresszen`, `composio_adgence_mcp`,
`composio_aeviamodeler_mcp`, `composio_agencyhandy_mcp`, `composio_agentphone`,
`composio_ai_ark`, `composio_airtable`, `composio_alion`, `composio_amelia`.

All are `enabled_globally = true`. These rows are created by
`ensureComposioCatalogEntry()` when a toolkit is first connected.

**Why it broke**

1. `mapCatalogRow()` marked every row without a local native/OAuth connector as
   `supported: false`, `availability: 'unavailable'`. It did not recognise a
   `provider = 'composio'` row as a working Composio connector.
2. `getCatalog()` merged live Composio toolkits only when their id was not
   already in the database rows. A saved `composio_*` row therefore hid the
   live toolkit entry with the same id.

Result: those cards (Amelia, Airtable, and the other saved rows) showed
"unavailable" and the Connect button was disabled. After any new toolkit was
connected once, its saved row would shadow its own live entry on the next
catalog load, including Gmail after the first Gmail connection.

**Repair in workspace (uncommitted)**

- A saved `provider = 'composio'` row with a `toolkit_slug` is treated as a
  supported connector; when Composio is not configured it is `not_configured`
  with an honest message.
- Live Composio toolkit data now wins over the saved row for display, while the
  app stays in the list. A platform-owner disable (`enabled_globally = false`)
  still wins.
- `lastComposioCatalogError` is cleared after a successful load (it was never
  cleared before, so one transient failure showed forever).
- Test added: after a connect creates saved rows, Airtable and Amelia remain
  `available` and `supported`.

## 4. Earlier catalog regression (already reverted)

A previous repair attempt filtered apps out of `getCatalog()` and deleted stale
`composio_*` rows. That changed the app list, which the user rejected. That
filter and the row deletion are reverted; the app list is unchanged and all
apps remain visible. The shadow fix above keeps the same app list.

## 5. Deployment gap

- Published site `https://agents.creovatehq.com` returned `200` from
  `/api/health` with `"composio":"configured"`.
- The live page loads `assets/index-BAG138Ci.js`.
- The workspace artifact rebuilt after this investigation contains
  `index-ymqcxbAr.js` (sha256
  `3d066804901eda2e94edbb8a9d73404590fa6954db78882049007e0b2e54178e`, 5,751,699
  bytes).

Therefore production still runs older code. Neither the auth-config
auto-setup nor the catalog shadow fix is live until the new artifact is
uploaded/extracted and the app restarted.

## 6. Other defects found (not yet repaired)

These do not cause the exact quoted error, but they break the full OAuth
lifecycle required by the task.

| # | Defect | Evidence in code / docs | Impact |
|---|---|---|---|
| 1 | Composio callback has no server-side state/CSRF binding | `GET /api/integrations/composio/callback` (`server/routes/integrations.ts`) looks up the credential by `connected_account_id` across all orgs, then completes for the row's org. No one-time state, expiry, or user check. `beginComposioConnect` creates a pending row but no callback state token. | Callback acceptance relies only on the connected-account id; no replay/ownership binding to the initiating user. |
| 2 | Callback ignores failure status | Composio redirects with `status=success` or `status=failed` plus `connected_account_id` (official docs). The route reads only `connected_account_id`. | A cancelled or rejected authorization lands as `pending` with no error message. |
| 3 | Ownership guard depends on a deprecated field | `completeComposioConnection()` checks `account.userId` against the expected Composio user id. Official v3.1 docs mark `user_id` deprecated and say it is no longer returned by `GET /connected_accounts/{id}` / list. The check is skipped when the field is absent. | The ownership check is weaker than it looks; server-side pending-row binding is the only remaining link. |
| 4 | Non-ACTIVE states are collapsed to `pending` | `syncComposioConnection()` maps every non-`ACTIVE` status to `pending`; `completeComposioConnection()` returns `ready: false` with no reason; `testConnection()` returns early for non-`ACTIVE` without saving the error. DB status check only allows `unconfigured, pending, connected, error, revoked`. | `FAILED`, `EXPIRED`, `REVOKED` and `INITIALIZING` look the same. `status_reason` is not stored or shown. |
| 5 | Abandoned links and reconnect rows | Each Connect creates a new `integration_credentials` row named after the new `connected_account_id`. Nothing expires or removes abandoned pending rows. Reconnect adds another row instead of updating the previous connection. | Pending rows can accumulate; connection list shows stale entries. |
| 6 | Multiple accounts are resolved arbitrarily | `resolveWorkspaceConnection()` falls back to the most recently verified `connected` row when the agent has no preferred account (`server/services/integration-gateway.ts`). Preferred account exists only per agent, not per workspace. | With two accounts for one toolkit, an agent can use an account the admin did not choose. |
| 7 | No retry for transient Composio errors | `request()` / `executeComposioTool()` make one attempt. Rate limits (429) and network timeouts surface as errors. | Transient failures require a manual retry. Irreversible actions must not be retried blindly; read calls can be. |
| 8 | No whole-platform Composio enable/disable switch | Platform card has save/verify/clear and webhooks; per-integration `enabled_globally` switches exist in the providers table. | The explicit "Enable/disable integration" item in Phase 3 is only covered per toolkit. |
| 9 | Environment Configuration Manager overlap | Composio uses encrypted `platform_composio_settings` with `COMPOSIO_API_KEY` env fallback (DB wins). The universal `service_providers` catalog has an `integrations` category explicitly described as custom REST only. `COMPOSIO_API_VERSION` is not read; v3.1 is pinned in the base URL. | There is one effective source, but the split must be documented and kept non-overlapping (Phase 10). |
| 10 | Multi-account identity needs live verification | `org_workspace` sends the same Composio `user_id` (`org_<org>:integration_<slug>`) for every connection of a toolkit and no alias. Docs say `alias` must be unique per entity and toolkit. | Adding a second account for the same toolkit may reuse or conflict with the first. Needs a live test. |
| 11 | Custom S2S_OAUTH2 config creation not live-tested | `createCustomAuthConfig()` body matches the official v3.1 schema (`type: use_custom_auth`, `authScheme`, `name`), but only a mocked POST was exercised. | Amelia's hosted sign-in form must be opened live to confirm. |

## 7. Existing architecture inspected (what already works)

| Area | Location | State |
|---|---|---|
| Composio REST client v3.1, `x-api-key`, errors, timeouts | `server/lib/composio.ts` | Working; extended with auth-config creation and toolkit scheme details |
| Platform key storage (AES-256-GCM), masked hint, DB-over-env | `server/lib/composio-settings-store.ts`, `platform_composio_settings` (migration 029), `server/services/composio-platform.ts` | Working; probed live; audited |
| Toolkit and action discovery from real Composio API | `listToolkits`, `listToolsForToolkit`, `getCatalog`, `getCatalogDetail` | Working; live probes 200 |
| Connect flow and callback | `beginComposioConnect`, `completeComposioConnection`, `GET /api/integrations/composio/callback` | Partly working; gaps in section 6 |
| Tenant ownership ids and RLS | `composioUserId()`, `withTenant()`, migrations 031/032 | Working; test tenant B gets 404 |
| Agent tool selection and approvals | `setComposioActions`, `tool-engine.ts`, `integration-gateway.ts` | Working; read auto, write/unknown require approval |
| Tool execution | `executeComposioTool` → `POST /tools/execute/{tool_slug}` | Code present; success requires explicit or payload-confirmed success |
| Revocation | `revokeConnection` → delete/revoke connected account, remove tools | Working; covered by test |
| Webhooks | HMAC-SHA256 `{id}.{timestamp}.{rawBody}`, 10-minute window, expiry/activation handling | Working; covered by test |

## 8. Repairs made in the workspace so far (uncommitted)

1. `beginComposioConnect()`:
   - finds any enabled auth config for the toolkit (managed or custom);
   - if none exists and the toolkit has a Composio-managed OAuth scheme, creates
     a managed auth config (`use_composio_managed_auth`);
   - else if the toolkit has an OAuth scheme whose creation needs no fields
     (Amelia `S2S_OAUTH2`), creates a custom auth config (`use_custom_auth`,
     `authScheme`) and opens the hosted Connect Link, where the user enters the
     sign-in details;
   - else returns a clear 400 naming the app.
2. `getCatalog()` / `mapCatalogRow()`: saved `composio_*` rows no longer shadow
   live toolkits as `unavailable`; app list unchanged.
3. Catalog health error is cleared after a successful load.
4. Error from Composio network failures is wrapped in a clear 502 message.
5. Tests updated: 38 passed, 0 failed (1 live execution item not run);
   typecheck passes.

## 9. Proposed next repairs (Phases 4–14)

1. **OAuth state and callback security (Phase 4):** add a one-time random state
   bound to the pending credential row and the initiating org/user, include it
   in the server-controlled `callback_url`, verify it on return with expiry and
   single use, and reject missing/replayed state. Validate the account
   server-side, verify owner via `GET /connected_accounts?user_ids=<expected>`
   or equivalent (do not rely on the deprecated `user_id` field), and handle
   `status=failed` and provider errors.
2. **Connection lifecycle (Phases 5–6):** store and show `INITIALIZED`,
   `INITIATED`, `ACTIVE`, `EXPIRED`, `FAILED`, `REVOKED` with `status_reason`;
   expire abandoned pending rows; make reconnect update the existing row;
   support multiple accounts with an explicit workspace preferred account and
   fail with a clear choice error instead of picking an arbitrary account.
3. **Tool execution (Phases 8–9, 12):** safe retry/backoff for transient read
   errors only; maintain approval binding through the existing engine; verify
   agent execution through a real account.
4. **Platform configuration and Environment Configuration Manager (Phases 3, 10):**
   add the whole-Composio enable/disable control if needed; document that
   Composio has one platform source (encrypted DB, env fallback) and keep it
   out of the generic `service_providers` category, or wire it explicitly
   without a second override path.
5. **Database (Phase 11):** add missing status values / indexes if the schema
   change is needed; keep existing customer rows intact.
6. **Live tests and browser checks (Phases 13–14):** after deployment, verify
   real Gmail / Google Drive / Google Calendar connect with a test account,
   Amelia hosted form, Airtable managed config, tool execution through an agent,
   two-workspace isolation, and the published UI.
7. **Final reports (Phase 15):** produce the repair, API compatibility, tenant
   isolation and live test reports with real results.

## 10. Verification status of this report

- Live read-only Composio probes: **ran and passed** (status 200; counts above).
- Live read-only Neon query: **ran** (16 saved `composio_*` rows; no Composio
  credentials; no DB platform key; no webhook subscription).
- Published site check: **ran** (`index-BAG138Ci.js`; `/api/health` 200).
- Local typecheck: **passed**.
- Local Composio suite: **38 passed, 0 failed**, 1 live item not run.
- Live customer OAuth, live tool execution, browser UI: **not run**.
