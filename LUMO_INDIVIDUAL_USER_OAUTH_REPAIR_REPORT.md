# LUMO — Individual User Account Authorization Repair Report

Date: 2026-12-30
Scope: Integration Center OAuth authorization for individual Lumo users.

## 1. Original root cause

An ordinary Lumo user could not independently connect a third-party account.
The audit found these concrete causes:

1. **Role gate blocked normal users.** `integration.connect` and
   `integration.disconnect` were granted only to `owner` and `admin`
   (`server/lib/rbac.ts`). The Connect button was also hidden for
   `member` and `agent_manager`. `POST /api/integrations/composio/:toolkit/start`
   therefore returned 403 for an ordinary user.
2. **Default scope was shared workspace.** The frontend defaulted to
   `org_workspace`. Its Composio external user id is
   `org_<orgId>:integration_<toolkit>` and is shared by everybody in the
   workspace. A normal user had no usable personal flow, and the personal
   scope was never the default.
3. **Personal scope had ownership leaks.**
   - `beginComposioConnect` could reuse any pending/failed/expired row for the
     integration in the org, including another user's row.
   - `ensureWorkspacePreferred` could mark a personal account as the shared
     workspace preferred account.
   - `resolveWorkspaceConnection` did not check personal ownership, so an
     agent run could pick another user's personal account.
   - Connection test/disconnect routes checked only the workspace role, not
     the connection owner.
4. **No reconnect target and weak UI refresh.** Reconnect started a new
   connection instead of updating the expired row. The connections list had
   no owner-scoped management actions for normal users.

## 2. Files changed

| File | Change |
| --- | --- |
| `server/lib/rbac.ts` | Added `integration.self_connect` (granted to member, agent_manager, admin, owner). Added `assertConnectScopeAllowed` and `assertConnectionManageAllowed`. |
| `server/services/integration-center.ts` | Per-user identity and ownership rules, user-scoped visibility, scope-aware row reuse, explicit reconnect target, workspace preferred guard, session-mismatch check in callback, `getConnectionAccess`, `toolkitSlug` in connection list. |
| `server/services/integration-gateway.ts` | User-scoped account resolution with optional caller `userId`; excludes personal accounts when no user is given; blocks cross-user agent preference; blocks personal accounts as workspace preferred account; blocks explicit credential id from another user. |
| `server/services/integrations.ts` | `executeIntegrationOperation` accepts and forwards `userId`; `loadCredential` selects `created_by` for the owner check. |
| `server/services/tool-engine.ts` | Passes the run's `ctx.userId` to integration execution. |
| `server/routes/integrations.ts` | Personal scope allowed through `integration.self_connect`; shared scope stays admin-only; owner checks on test/disconnect; callback receives session user id; new `PUT /api/integrations/agents/:agentId/preferred-account`. |
| `src/pages/integrations.tsx` | Personal scope default; scope picker only for shared-connection roles; Connect/Disconnect for members; Reconnect and Add another account; refresh after callback; scope and status display. |
| `src/pages/agent-builder.tsx` | "Use this account for this agent" action for a connected account. |
| `server/db/migrations/041_individual_user_oauth.sql` | Index on `integration_credentials (org_id, integration_id, created_by, status)`. |
| `tests/individual-user-oauth.test.ts` | New 49-check lifecycle and security suite. |
| `package.json` | Added `test:individual-oauth` script. |

## 3. Database tables

The existing schema was reused. No duplicate authorization table was created.

- `integration_credentials` — owner (`created_by`), scope in `metadata`,
  Composio connected-account id (`external_account_id`), `status`,
  `status_reason`, `account_label`, `last_verified_at`, `last_used_at`,
  `revoked_at`, `auth_config_id`.
- `integration_oauth_states` — one-time hashed OAuth state, `user_id`,
  `org_id`, `connection_scope`, expiry, `consumed_at`.
- `workspace_preferred_connections` — shared workspace preferred account
  (now rejected for personal and org-member accounts).
- `agent_integration_permissions` — existing agent permission and preferred
  credential column.
- `platform_composio_settings` — platform Composio key and base URL
  (unchanged, encrypted, database value wins over env).

Only one index migration was added: `041_individual_user_oauth.sql`.

## 4. OAuth architecture after the repair

1. User signs in. `attachAuth` resolves the Lumo user, workspace and role
   from the session. The frontend never sends the user id or org id as
   authority.
2. User clicks Connect. The frontend calls
   `POST /api/integrations/composio/:toolkit/start` with `connectionScope`.
   Normal users always get `personal`; only owner/admin may choose
   `org_workspace` or `org_member`.
3. Backend verifies the role with `assertConnectScopeAllowed`, resolves the
   organization member row (for `org_member`), then calls
   `beginComposioConnect`.
4. Backend ensures a Composio auth config (managed or custom, never
   invented), creates a one-time callback state (32 random bytes, only its
   SHA-256 hash is stored), stores it in `integration_oauth_states` bound to
   org, user, integration, scope and redirect URL, with a 15-minute expiry.
   It calls the documented `POST /connected_accounts/link` with the derived
   Composio `user_id` and the callback URL. The pending row stores the linked
   Composio connected-account id and the callback-state hash.
5. The browser goes to the Composio hosted Connect Link / provider consent
   page.
6. Composio redirects to `GET /api/integrations/composio/callback` with
   `state` and `connected_account_id` (and `status` / `error`).
7. Backend consumes the state atomically (`consumed_at IS NULL AND
   expires_at > now()`), rejects replay/expiry/missing state and rejects a
   callback whose signed-in session user does not match the state user.
   It finds the pending credential by callback-state hash, rejects an account
   id mismatch, and handles provider cancellation/denial as `failed`.
8. Backend verifies the account through Composio: polls
   `GET /connected_accounts/{id}` until it is not `INITIALIZING/INITIATED`,
   lists `GET /connected_accounts?user_ids=<derived-id>` and requires the
   account to be in that user's list, and checks the auth config id matches.
   Only then does it set `status = 'connected'`, store the account label
   (email / username / alias) and `last_verified_at`.
9. Redirect to `/app/integrations?connected=composio`. The page refreshes the
   connection list, shows the verified account identity, and enables Manage.

## 5. Composio API version and documentation

- API version: **v3.1**, base URL `https://backend.composio.dev/api/v3.1`
  (already pinned in `server/lib/composio.ts`).
- Official reference used: Composio API reference v3.1
  (`docs.composio.dev/reference`). Endpoints in use:
  `GET /toolkits`, `GET /toolkits/{slug}`, `GET /auth_configs`,
  `POST /auth_configs`, `POST /connected_accounts/link`,
  `GET /connected_accounts`, `GET /connected_accounts/{id}`,
  `POST /connected_accounts/{id}/revoke`, `DELETE /connected_accounts/{id}`,
  `POST /tools/execute/{tool_slug}`.
- No endpoint or request field was invented. The ownership proof uses the
  documented `user_ids` filter, not the deprecated per-account `user_id`
  field.

## 6. User and organization identity mapping

- Lumo user id: stable `users.id` (UUID).
- Lumo organization id: stable `organizations.id` (UUID).
- Composio external user id, derived by `composioUserId()`:
  - `personal`: `user_<lumo-user-id>` — one per user.
  - `org_member`: `org_<org-id>:member_<organization_members.id>` — one per
    member.
  - `org_workspace`: `org_<org-id>:integration_<toolkit-slug>` — shared by
    the workspace (owner/admin only).
- No global external user id is used for all customers. The platform owner's
  identity is never used as a fallback. `created_by` stores the Lumo owner of
  every connection row. Personal/org-member rows are visible only to that
  user, usable only by that user's runs, and can be managed (test, reconnect,
  disconnect) only by that user.

## 7. Completion mechanism

Composio hosted Connect Link with a server-side one-time callback state.
State hash lookup + atomic consume + expiry + session-user check + pending
row binding + Composio account ownership check. The connection is marked
`connected` only after Composio confirms it.

## 8. Tests executed and actual results

All commands were run locally against an isolated PGlite database and a local
mock Composio v3.1 HTTP server. No external OAuth consent was performed by
these tests.

| Command | Result |
| --- | --- |
| `npx tsc -p tsconfig.json --noEmit` | exit 0 |
| `npx tsc -p tsconfig.client.json --noEmit` | exit 0 |
| `npx tsx tests/individual-user-oauth.test.ts` | **49 passed, 0 failed** |
| `npx tsx tests/composio-multi-account.test.ts` | exit 0 (all passed) |
| `npx tsx tests/composio-personal-visibility.test.ts` | exit 0 (9 passed) |
| `npx tsx tests/composio.test.ts` | **49 passed, 0 failed**; 1 live customer-OAuth item not run |

## 9. Real external OAuth evidence

No new real provider OAuth authorization was performed for this change,
because it requires interactive consent from a real third-party account and
the changed code is not deployed yet. The existing Composio probe did reach
the live API in this environment (toolkit listing succeeded). Earlier live
evidence still stands for the Integration Center path: the active Gmail
connection `ca_w_N5P884IMoF` in the owner workspace was created and verified
through Composio. It was not re-run here. See `LUMO_REAL_OAUTH_TEST_REPORT.md`.

## 10. Remaining limitations and required environment variables

- The change must be deployed (build source ZIP, upload in Hostinger
  Deployments) and migration `041` must run before users see the new flow.
- Real provider consent still needs a test user with an account for the
  chosen toolkit. Some toolkits need custom auth config credentials entered
  on the Composio hosted page.
- Environment variables: `APP_URL` (public origin for callback URL),
  `MASTER_KEY` or `ENCRYPTION_KEY` (credential encryption), and either the
  database-stored Composio key (`platform_composio_settings`) or
  `COMPOSIO_API_KEY` fallback; optional `COMPOSIO_BASE_URL`.
- Existing approval and tools permissions are preserved. Read actions run
  without approval; write actions require approval. Connecting an account
  does not grant an agent every action.

## 11. Follow-up repair — 2027-01-01 (preview verification)

Running the repaired code in the preview against the live Composio project
found three more real defects. All three are fixed.

1. **Catalog stopped at 300 toolkits.** `composioToolkits()` requested
   `limit: 300`, and `listToolkits()` treated `limit` as the total and
   stopped at the first page. The live project has 2627 toolkits, so about
   2300 apps (including Notion and Slack) never appeared in the Integration
   Center. `listToolkits()` now follows every `next_cursor` (page size up to
   1000, hard safety cap 20,000, duplicate slugs skipped) and the catalog
   asks for all toolkits. The live catalog grew from 319 to 2645 entries
   (2627 Composio toolkits).
2. **Scope picker was ignored.** Each catalog row carries
   `connectionScope: 'org_workspace'` for legacy reasons. The frontend used
   that value before the picker, so a new Composio connect always used the
   shared workspace scope even when the picker showed "My personal account".
   Now a new connect uses the picker value (`personal` by default; owner and
   admin may pick other scopes) and a reconnect keeps the scope of that
   existing connection.
3. **Pending links counted as connected.** The catalog count included
   pending/failed rows, so a card showed "1 connected" before verification.
   The catalog count and the card badge now count only
   `status = 'connected'` accounts.

Files changed in this follow-up: `server/lib/composio.ts`,
`server/services/integration-center.ts`, `src/pages/integrations.tsx`.

Preview result: the live Composio project now lists Notion. Clicking
Connect on Composio Notion created the managed Notion auth config
(`ac_1UL1LmdaEgAl`) and opened the real Notion login page. The pending row
is `personal` with Composio user id
`user_bc4d4eb0-828d-4874-895d-341168f4b4a3`, and the callback state points to
the preview origin at `/api/integrations/composio/callback`. Provider consent
completion is recorded in `LUMO_REAL_OAUTH_TEST_REPORT.md`.

### More defects found and fixed after consent completed

4. **Wrong `/tools` query parameter.** Lumo sent `toolkit_slugs` (plural) to
   `GET /tools`. Composio v3.1 expects `toolkit_slug` (singular, comma list)
   as shown in the v3.1 OpenAPI document. Composio ignored the filter and
   returned 0CodeKit tools for Notion, so the action picker showed wrong
   actions. Fixed in `listToolsForToolkit()`; the live Notion call now
   returns `NOTION_*` tools (62 for Notion).
5. **Account identity not displayed.** Composio returns the identity inside
   the connected-account object (`data.displayName`, owner email/name, etc.),
   not in the old `account_identity` field. `mapAccount()` now reads safe
   identity fields in a fixed order and ignores the literal `REDACTED`
   placeholder. Notion now shows "Aman Fikadu’s Workspace". Only identity
   fields are read; tokens are never stored, logged or shown.
6. **Read actions defaulted to approval.** The action picker always sent
   `requiresApproval: true`. It now uses the stored value or the risk default
   (read = no approval, write/unknown = approval), and the picker shows the
   real stored value. `GET /connections/:id/actions` also returns
   `requiresApproval` now.
7. **"Set preferred" shown on personal accounts.** The button was shown for
   any connected account but the backend rejects personal accounts as the
   shared workspace preferred account. The button is now shown only for
   shared workspace accounts.

Live check: the Notion connection completed consent, is `connected`, shows
"Aman Fikadu’s Workspace", passed the Connection Test, and lists the real
Notion actions. Real tool execution of `NOTION_FETCH_DATA` through
`executeComposioAction` with the saved Composio project key returned success
(one result page). The saved "Lumo Agent Platform" key is Full access in the
Composio dashboard. An earlier 403 came from a diagnostic script that used
the read-only `COMPOSIO_API_KEY` environment key, not from the saved key.
See `LUMO_REAL_OAUTH_TEST_REPORT.md`.
