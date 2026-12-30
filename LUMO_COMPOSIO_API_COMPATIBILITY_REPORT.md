# Lumo Composio API Compatibility Report

Date: 2026-12-28
Scope: Phase 2 verification of the official Composio REST API against the code
in this repository.

## 1. Official API version

The current official Composio REST API is **v3.1**, served at
`https://backend.composio.dev/api/v3.1`. `https://backend.composio.dev/api/v3`
is the previous version and remains supported for existing integrations.

Sources checked:

- https://docs.composio.dev/reference/api-reference/connected-accounts/postConnectedAccountsLink
- https://docs.composio.dev/reference/api-reference/auth-configs
- https://docs.composio.dev/reference/api-reference/auth-configs/postAuthConfigs
- https://docs.composio.dev/reference/api-reference/connected-accounts/getConnectedAccounts
- https://docs.composio.dev/reference/api-reference/connected-accounts/getConnectedAccountsByNanoid
- https://docs.composio.dev/reference/api-reference/tools/postToolsExecuteByToolSlug
- https://docs.composio.dev/openapi.json (info.version `3.1.0`, "Composio Platform API v3.1")
- https://docs.composio.dev/docs/authentication/manually-authenticating
- https://docs.composio.dev/docs/authentication/white-labeling-authentication

Lumo behaviour:

- Base URL default: `https://backend.composio.dev/api/v3.1` — correct.
- Base URL is configurable in Platform Owner Console and `COMPOSIO_BASE_URL` —
  compatible.
- Authentication header: `x-api-key` with the project API key — correct.
- Lumo does not read `COMPOSIO_API_VERSION`; the version is pinned in the base
  URL. This is acceptable while v3.1 is current and must be documented.

## 2. Endpoint usage check

| Lumo call | Official v3.1 endpoint | Compatibility |
|---|---|---|
| `request('/toolkits')` | `GET /api/v3.1/toolkits` | Correct |
| `getToolkit(slug)` | `GET /api/v3.1/toolkits/{toolkit_slug}` | Correct; live probe 200 |
| `listToolsForToolkit` | `GET /api/v3.1/tools?toolkit_slugs=…&toolkit_versions=latest` | Correct |
| `authConfigsForToolkit` | `GET /api/v3.1/auth_configs?toolkit_slug=…&limit=100` | Correct; live probe 200 |
| `createManagedAuthConfig` | `POST /api/v3.1/auth_configs` with `{ toolkit: { slug }, auth_config: { type: 'use_composio_managed_auth', name } }` | Matches documented request schema |
| `createCustomAuthConfig` | `POST /api/v3.1/auth_configs` with `{ toolkit: { slug }, auth_config: { type: 'use_custom_auth', name, authScheme } }` | Matches OpenAPI `CustomAuthConfigCreate`; `S2S_OAUTH2` is an allowed scheme; not yet live-tested |
| `createConnectionLink` | `POST /api/v3.1/connected_accounts/link` with `auth_config_id`, `user_id`, `callback_url`, `long_redirect_url`, optional `alias` | Mostly correct. See note 1 about `long_redirect_url`. |
| `getConnectedAccount(id)` | `GET /api/v3.1/connected_accounts/{nanoid}` | Correct path. See note 2 about `user_id`. |
| `listConnectedAccounts(userId)` | `GET /api/v3.1/connected_accounts?user_ids=…&account_type=PRIVATE` | `user_ids` is documented. `account_type` is not shown in the documented list query excerpt; verify or remove. |
| `revokeConnectedAccount(id)` | `POST /api/v3.1/connected_accounts/{nanoid}/revoke` | Correct |
| `deleteConnectedAccount(id)` | `DELETE /api/v3.1/connected_accounts/{nanoid}?revoke_on_delete=true` | Correct |
| `executeComposioTool` | `POST /api/v3.1/tools/execute/{tool_slug}` with `user_id`, `connected_account_id`, `arguments`, optional `version` | Correct; request fields match documented body |
| Webhook subscriptions | `GET/POST/PATCH /api/v3.1/webhook_subscriptions` | Correct; HMAC headers and `{webhook-id}.{webhook-timestamp}.{rawBody}` signing documented |
| Webhook receiver path | `POST /api/integrations/composio/webhook` | Correct as the publicly exposed URL registered with Composio |

## 3. Notes and required changes

1. **`long_redirect_url` in link creation.** The current code sends
   `long_redirect_url: true` at the top level of
   `POST /connected_accounts/link`. The v3.1 link request sample shows
   `connection_data` as the object that carries connection-specific fields,
   and `long_redirect_url` appears inside the connection-data property list.
   If Composio ignores the top-level field, behaviour is unaffected; it should
   be verified live or moved/removed. `callback_url` is documented and correct.

2. **`user_id` is deprecated in connected-account reads.** Official v3.1 docs
   state for `GET /connected_accounts` and
   `GET /connected_accounts/{nanoid}` that `user_id` is deprecated and will no
   longer be returned ("you will only be able to read via userId not get it
   back"). Lumo's `completeComposioConnection()` ownership check
   (`account.userId && account.userId !== expected`) is therefore skipped when
   the field is absent. The server-side pending row still binds the returned
   `connected_account_id` to one workspace, but the check must not be treated
   as a strong ownership proof. Verify ownership through a documented read
   that filters by `user_ids` (and `auth_config_ids`) instead.

3. **Connect Link callback parameters.** Composio returns the browser with
   `connected_account_id` and `status=success|failed` (docs: treat these as
   navigation hints and verify server-side). Lumo reads only
   `connected_account_id`; it ignores `status=failed`. The callback should
   surface failure, use a one-time state bound to the pending connection, and
   still verify the account with `GET /connected_accounts/{nanoid}`.

4. **Connected-account statuses.** Documented statuses include `INITIALIZING`,
   `INITIATED`, `ACTIVE`, `EXPIRED`, `FAILED`, `INACTIVE`, `REVOKED`.
   `status_reason` explains a change. Lumo maps only `ACTIVE` to connected and
   collapses every other value to `pending`; it does not store `status_reason`.
   The UI and database status mapping need to represent these states.

5. **`GET /connected_accounts` query parameters.** The documented list filters
   include `toolkit_slugs`, `statuses`, `cursor`, `limit`, `user_ids`,
   `auth_config_ids`. `account_type` is not in that excerpt. Confirm it is
   accepted in v3.1 or remove it from `listConnectedAccounts()`.

6. **Webhook event names.** Lumo subscribes to
   `composio.connected_account.activated`, `composio.connected_account.expired`
   and `composio.trigger.disabled`. `composio.connected_account.expired` is
   documented; the other two names must be verified in the project webhook
   subscription response (the subscription call is covered by the local test
   and live reads where available).

7. **Execute tool response.** Documented response fields include
   `data`, `error`, `successful`, `session_info`, `log_id`; HTTP-level errors
   use the `{ error: { message, code, slug, status, request_id, suggested_fix } }`
   shape. Lumo's error parser should read `error.slug` and `error.message`
   accordingly (it currently also accepts the older `error.slug`/`message`
   naming; verify against live errors). HTTP 400/401/403/404/408/410/413/422/429/500–503
   are documented; transient 408/429/5xx are candidates for read-only retries.

## 4. Live read-only verification (2026-12-28)

All calls used the project key from the server environment; no secret was
printed or stored.

| Check | Result |
|---|---|
| `GET /api/v3.1/toolkits/amelia` | 200; managed schemes `[]`; one `auth_config_details` mode `S2S_OAUTH2`; create fields `[]`; init fields `full`, `client_id`, `client_secret` |
| `GET /api/v3.1/auth_configs?toolkit_slug=amelia&limit=100` | 200; 0 items |
| `GET /api/v3.1/auth_configs?toolkit_slug=gmail&limit=100` | 200; 1 item, `OAUTH2`, `ENABLED`, managed |
| `GET /api/v3.1/connected_accounts?limit=1` | 200 |
| `GET /api/v3.1/webhook_subscriptions?limit=5` | 200 |

## 5. Compatibility verdict

- API version and base URL: **compatible** (v3.1 is current).
- Discovery, auth-config creation, link creation, revocation and tool
  execution paths: **compatible on paper and read-only live probes**; write
  paths for auth-config creation and link creation were not exercised live from
  this workspace.
- OAuth completion handling needs revision for callback state, failure status,
  deprecated `user_id`, and full connection statuses before the full lifecycle
  can be called verified.
