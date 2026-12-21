# Lumo Google Workspace Integration Report

Date: 2026-12-17 (live verification added 2026-12-20)
Scope: Google Sheets + Google Drive production integration for the existing Lumo AI Agent Builder SaaS (Node.js, Express, TypeScript, React 19, Neon PostgreSQL).

## Current status (honest summary)

| Area | Status |
| --- | --- |
| Platform Google OAuth configuration (backend + UI) | Implemented and smoke-tested against the running API |
| Environment Configuration Manager integration | Implemented (`Google Workspace` category, `google_oauth` adapter) |
| Per-organization Google OAuth connect / callback / refresh / disconnect | Implemented; mocked end-to-end tests pass |
| Google Sheets API connector (24 operations) | Implemented with official Google Sheets API calls; verified against mocked HTTP endpoints |
| Google Drive API connector (15 operations) | Implemented with official Google Drive API calls; verified against mocked HTTP endpoints |
| Agent tool registry + permissions + approvals | Implemented (39 tools); registration, approval defaults, preferred account and tenant isolation verified in tests |
| Database migration 035 | Applied to the configured Neon database |
| Focused automated tests | `tests/google-workspace.test.ts`: **90 passed, 0 failed** (real code + PGlite database + mocked Google endpoints) |
| Live Google API tests (real OAuth login, real Sheets/Drive calls) | **Passed on 2026-12-20** — 23 live checks, 0 failed, against Google APIs with a real connected Google account |

**Live verification completed on 2026-12-20.** Real Google credentials were saved by the platform owner, Google Drive API and Google Sheets API were enabled, `amanfikadu7@gmail.com` was added as a test user on the OAuth consent screen, and the Google account was connected successfully. Real Sheets and Drive calls all passed (see the live results section below).

Production is now live. On 2026-12-20, `https://agents.creovatehq.com` was fixed and redeployed with the current build: its `DATABASE_URL` was changed from a MySQL URL to the Neon PostgreSQL pooler URL, `MASTER_KEY` was aligned with the key that encrypted the Google configuration and tokens, and `APP_URL` was added. Health endpoints now return 200, the Google configuration reports `ready`, the existing Google connection reports `connected`, and OAuth start returns a Google authorization URL whose redirect URI is `https://agents.creovatehq.com/api/integrations/oauth/callback`. On 2026-12-20, a full consent flow was completed from the live site in a browser: Google redirected to the production callback, the browser returned to `https://agents.creovatehq.com/app/integrations/google-workspace` logged in as the owner, and the page showed `Connected` with one connected account. The connection `026ffa05-fd20-452e-9421-a60254c0c9d6` (`amanfikadu7@gmail.com`) was refreshed with `lastVerifiedAt`/`lastSyncedAt` at `2026-12-20T08:17:53.557Z`; a connection test immediately after OAuth passed.

Existing legacy catalog entries `google_sheets` and `google_drive` were preserved. The full feature set lives in the unified `google_workspace` integration.

---

## Architecture implemented

### Reused existing systems (no duplicate auth/encryption/tooling)
- **`integration_credentials`** — tenant Google OAuth connections. Access and refresh tokens are stored in `credentials_enc` using the existing AES-256-GCM `encryptJson`/`decryptJson` system; no encryption code was changed.
- **`integration_oauth_states`** — OAuth state (hashed), PKCE verifier, expiry and single-use consumption, reusing the existing OAuth state protection.
- **`tools`, `agent_tools`, `agent_integration_permissions`** — Google operations are registered as normal Lumo integration tools in category **Google Workspace** and assigned to agents through the existing Agent Builder tools flow.
- **`service_providers`** (`org_id IS NULL`, `category = 'google_workspace'`) — platform Google OAuth application configuration. Secrets are encrypted with the existing secret-vault format and masked in all frontend responses.
- **Existing approval workflow** — `tools.requires_approval` with per-agent override in `agent_tools.requires_approval`; agent runtime uses existing pending approval approve/reject endpoints.
- **Existing integration gateway / permissions** — operations run through `executeIntegrationOperation` → `executeViaGateway` → `verifyToolPermission`, with tenant-scoped credential resolution.

### New / changed components
- `server/services/google-workspace-config.ts` — platform config runtime (DB row with read-only env fallback), validation, public view without secrets, save/replace/enable/disable, endpoint reachability test, derived scopes, runtime cache with refresh, startup priming.
- `server/lib/oauth.ts` — Google OAuth URLs/client resolved dynamically from the platform config; `google_workspace` provider entry; scope derivation; configured redirect URI support.
- `server/services/google-connectors.ts` — real Sheets + Drive connector (39 operations) with per-operation description, input schema, output schema, risk, approval default and error mapping.
- `server/services/google-workspace.ts` — workspace status derivation (all seven required statuses), connection list, connect, test account, explicit refresh, disconnect/revoke, Drive/Sheets browser proxy for UI, agent access and preferred account selection.
- `server/routes/google-workspace.ts` — tenant routes and platform-admin Google configuration routes.
- `server/services/integration-center.ts` — Google runtime priming, dynamic redirect/scopes, OAuth callback token exchange and revocation, Google tool sync, test connection, `last_synced_at` updates, token refresh failure → `connection_error`, keeps shared integration tools while another Google account remains connected.
- `server/services/integration-gateway.ts` — per-agent preferred Google account resolution (`agent_integration_permissions.preferred_credential_id`) with fallback to the most recently verified connected account in the same workspace.
- `server/lib/permissions.ts` — accepts an expired access token when a refresh token exists so the gateway can refresh; otherwise reports `integration_expired`.
- `server/services/integrations.ts` — native operation execution updates `last_used_at` and `last_synced_at`.
- `server/services/tools.ts` — integration tool listing now exposes the stored `outputSchema` alongside the input `schema`.
- `server/app.ts`, `server/index.ts` — mount Google routers; prime Google runtime on startup.
- `shared/configuration-catalog.ts`, `server/services/configuration-adapters.ts` — Google Workspace category in the Environment Configuration Manager with test adapter.
- `src/pages/google-workspace.tsx`, `src/App.tsx`, `src/components/layout.tsx`, `src/pages/integrations.tsx` — UI page at `/app/integrations/google-workspace` with navigation from Integrations.
- `server/db/migrations/035_google_workspace.sql` — migration (below).
- `tests/google-workspace.test.ts` — focused mocked integration tests; npm script `test:google-workspace`.

---

## Google Cloud setup requirements

One Google Cloud project is owned by the Lumo platform. Customers do not create their own Google Cloud project.

1. Create or choose a Google Cloud project, e.g. `Lumo Workspace Integration`.
2. Enable **Google Sheets API** and **Google Drive API** in *APIs & Services → Library*.
3. Configure the **OAuth consent screen**:
   - User type: External (or Internal for Workspace-only use).
   - Add scopes: `openid`, `email`, `https://www.googleapis.com/auth/spreadsheets`, `https://www.googleapis.com/auth/drive` (or narrow to `drive.file` if you only need app-created/selected files; note that `drive.file` will not list existing Drive files the app did not create).
   - While the app is in *Testing*, add the Google accounts that will test it as test users; publish the app for general customer use.
4. Create an **OAuth 2.0 Client ID** of type **Web application** in *APIs & Services → Credentials*.
5. Add an **Authorized redirect URI** that exactly matches the Lumo value:
   - Default: `https://<your-lumo-domain>/api/integrations/oauth/callback`
   - Or the custom value set in Lumo's `OAuth Redirect URI` field.
6. Copy the Client ID and Client secret into Lumo:
   - Platform Owner → **Integrations → Google Workspace → Configuration**, or
   - **Configuration Manager → Google Workspace**.
7. Click **Test Configuration** (validates fields and probes Google OAuth/discovery reachability), then ensure the integration is enabled.
8. Each organization then opens **Integrations → Google Workspace** and clicks **Connect Google Account**.

### OAuth configuration instructions
- Authorization URL: default `https://accounts.google.com/o/oauth2/v2/auth` (override only for a proxy).
- Token URL: default `https://oauth2.googleapis.com/token`.
- API base URL: default `https://www.googleapis.com` (Drive base); Sheets uses `https://sheets.googleapis.com`.
- Redirect URI is stored with the configuration and used for both the authorization request and token exchange.
- Authorization uses offline access (`access_type=offline`), a consent prompt to obtain a refresh token, `state` validation (hashed, single-use, expiring) and PKCE (`S256`). The callback is handled by the existing `/api/integrations/oauth/callback` route.
- Multiple Google accounts per workspace are supported. Each connection stores organization ID, user ID, Google account identifier/email, encrypted access + refresh tokens, granted scopes, token expiry, status, created date, last successful use/sync. Disconnecting revokes the token at Google and removes the connection; shared Google tools stay available while another account remains connected.

---

## Environment variables

Environment variables are a **read-only fallback** when no saved platform configuration exists. Saving configuration in the dashboard writes only to the platform `service_providers` row and never overwrites environment variables or source code. Secrets are never exposed to the frontend.

| Variable | Purpose |
| --- | --- |
| `GOOGLE_CLIENT_ID` | Google OAuth Client ID |
| `GOOGLE_CLIENT_SECRET` | Google OAuth Client Secret (secret) |
| `GOOGLE_REDIRECT_URI` | Authorized redirect URI |
| `GOOGLE_AUTHORIZE_URL` | Optional override for authorization URL |
| `GOOGLE_TOKEN_URL` | Optional override for token URL |
| `GOOGLE_API_BASE_URL` | Optional override for Drive/API base URL |
| `GOOGLE_SHEETS_API_ENABLED` | `true`/`false`, default `true` |
| `GOOGLE_DRIVE_API_ENABLED` | `true`/`false`, default `true` |
| `GOOGLE_OAUTH_SCOPES` | Optional explicit space/comma-separated scopes (empty = derive from enabled APIs) |

Platform OAuth credentials are kept separate from tenant Google account connections (tenant tokens live only in `integration_credentials` per organization).

---

## Database migration

`server/db/migrations/035_google_workspace.sql` (applied successfully to Neon; also applied in PGlite tests):
- Inserts the `google_workspace` integration catalog row (`provider='native'`, `auth_scheme='oauth2'`).
- Adds `integration_credentials.last_synced_at` — last successful synchronisation/API use per tenant connection.
- Adds `agent_integration_permissions.preferred_credential_id` (FK → `integration_credentials(id)` ON DELETE SET NULL) — chooses which connected Google account an agent uses.
- Adds partial indexes on active Google connections and preferred-credential rows.
- Reuses existing unique constraint for platform-scoped `service_providers` rows.

Existing tenant isolation (organization-scoped queries and RLS) is preserved; Google tools and credentials are created only for the tenant that syncs them or connects an account.

---

## Google Sheets actions implemented (24)

All operations call official Google Sheets API methods through `https://sheets.googleapis.com/v4` (or a custom Sheets base) unless noted.

| Tool key | Operation | API method | Default approval |
| --- | --- | --- | --- |
| `google_sheets_create` | Create spreadsheet (optionally write header row) | `POST /spreadsheets` + `PUT …/values/{range}` | No |
| `google_sheets_list` | List authorized spreadsheets | Drive `files.list` filtered to spreadsheet MIME type | No |
| `google_sheets_search` | Search spreadsheets by name/content | Drive `files.list` query | No |
| `google_sheets_get` | Spreadsheet metadata, worksheets, URL | `GET /spreadsheets/{id}` | No |
| `google_sheets_rename` | Rename spreadsheet (title, Drive metadata) | `PATCH /files/{id}` + metadata refresh | Yes |
| `google_sheets_copy` | Copy spreadsheet | Drive `POST /files/{id}/copy` | No |
| `google_sheets_delete` | Delete spreadsheet (trash or permanent) | Drive `DELETE /files/{id}` or trash `PATCH` | Yes |
| `google_sheets_list_worksheets` | List worksheets | Spreadsheet metadata `sheets` | No |
| `google_sheets_create_worksheet` | Create worksheet | `POST /spreadsheets/{id}:batchUpdate` `addSheet` | No |
| `google_sheets_rename_worksheet` | Rename worksheet | `batchUpdate` `updateSheetProperties` | Yes |
| `google_sheets_delete_worksheet` | Delete worksheet | `batchUpdate` `deleteSheet` | Yes |
| `google_sheets_get_worksheet` | Worksheet metadata | Spreadsheet metadata | No |
| `google_sheets_read` | Read cells / ranges (A1 notation) | `GET /spreadsheets/{id}/values/{range}` | No |
| `google_sheets_update` | Update cell range | `PUT /spreadsheets/{id}/values/{range}` | Yes |
| `google_sheets_append` | Append row(s) (1D or 2D values) | `POST …/values/{range}:append` | No |
| `google_sheets_search_records` | Search records using first row as headers | Read + in-service matching | No |
| `google_sheets_clear` | Clear range values (keeps formatting) | `POST …/values/{range}:clear` | Yes |
| `google_sheets_insert_rows` | Insert rows | `batchUpdate` `insertDimension` | Yes |
| `google_sheets_delete_rows` | Delete rows | `batchUpdate` `deleteDimension` | Yes |
| `google_sheets_sort` | Sort a range by column | `batchUpdate` `sortRange` | Yes |
| `google_sheets_format` | Formatting: bold, italic, font size, font family, background color, text color, borders, number/date formats | `batchUpdate` `repeatCell` | Yes |
| `google_sheets_set_column_width` | Set column width | `batchUpdate` `updateDimensionProperties` | Yes |
| `google_sheets_set_row_height` | Set row height | `batchUpdate` `updateDimensionProperties` | Yes |
| `google_sheets_freeze` | Freeze rows and columns | `batchUpdate` `updateSheetProperties` | Yes |

A1 ranges are validated locally before calling Google; invalid ranges and unsupported operations return clear 400 errors.

---

## Google Drive actions implemented (15)

Drive operations call `https://www.googleapis.com/drive/v3` (or the configured API base URL). Upload uses the resumable-less multipart endpoint `https://www.googleapis.com/upload/drive/v3/files`.

| Tool key | Operation | API method | Default approval |
| --- | --- | --- | --- |
| `google_drive_list` | List authorized files | `GET /files` | No |
| `google_drive_search` | Search files / spreadsheets | `GET /files?q=…` | No |
| `google_drive_browse` | Browse a folder (folders + files) | `GET /files?q='folder' in parents` | No |
| `google_drive_create_folder` | Create folder | `POST /files` (`application/vnd.google-apps.folder`) | No |
| `google_drive_upload` | Upload file (text/base64, multipart binary) | `POST /upload/drive/v3/files?uploadType=multipart` | No |
| `google_drive_download` | Download file content (text or base64) | `GET /files/{id}?alt=media` | No |
| `google_drive_rename` | Rename file/folder | `PATCH /files/{id}` | Yes |
| `google_drive_move` | Move file/folder | `PATCH /files/{id}?addParents=…&removeParents=…` | Yes |
| `google_drive_copy` | Copy file | `POST /files/{id}/copy` | No |
| `google_drive_delete` | Delete file (default moves to trash; `permanent: true` deletes) | `PATCH trashed=true` / `DELETE` | Yes |
| `google_drive_get` | File metadata | `GET /files/{id}` | No |
| `google_drive_list_permissions` | List sharing permissions | `GET /files/{id}/permissions` | No |
| `google_drive_share` | Share with a user/group/domain/anyone (scoped permission, never auto-public) | `POST /files/{id}/permissions` | Yes |
| `google_drive_update_permission` | Change permission role | `PATCH /files/{id}/permissions/{permissionId}` | Yes |
| `google_drive_remove_permission` | Remove permission | `DELETE /files/{id}/permissions/{permissionId}` | Yes |

Users can browse Drive and open Google Sheets documents directly from the Google Workspace page (`Open Google Sheets` and `Browse Google Drive`); browsing respects the connected account's own Drive permissions. No public sharing is granted automatically.

---

## Agent runtime integration

- Tools appear in **Agent Builder → Tools → Google Workspace** (39 tools, one per operation, category `Google Workspace`).
- Each tool stores: key, name, description, input JSON Schema (with required parameters), output schema, risk level, default approval requirement, integration ID and operation name; the listing API exposes both `schema` and `outputSchema`.
- Enabling Google Workspace for an agent (`Integrations → Google Workspace → Agent access`, or the existing agent tooling APIs) attaches the Google tools to that agent and sets `agent_integration_permissions.enabled = true`; per-agent tool selection and approval overrides use the existing agent tool endpoints.
- When a workspace has multiple Google accounts, the agent-level preferred account (`preferred_credential_id`) is used by the gateway; otherwise the most recently verified connected account in the same workspace is used. There is no fallback to any platform-owner or personal Google account.
- Executions go through the existing gateway: verify agent/tool permission → resolve tenant credential → refresh access token if expired → execute connector operation → record execution and `last_used_at`/`last_synced_at` → return the real Google result. Failures surface as errors (including 401 → "reconnect Google account", code `integration_expired`), never simulated success.
- The tool descriptions and schemas tell the agent when to call each operation (e.g. "Create a spreadsheet named December Sales and add columns…" → `google_sheets_create` with `title` and `headers`; "Add this transaction to my sales spreadsheet" → locate spreadsheet/worksheet, then `google_sheets_append`).
- Approvals: reads run without approval; creates/appends/uploads/folder creation/copies run according to configured agent permissions; range updates, renames, moves, formatting, row inserts/deletes, sorts, clears, deletes, and all sharing/permission changes require explicit approval by default. All are overridable per agent with the existing approval settings.

---

## Security and tenant isolation tests

Verified by `tests/google-workspace.test.ts` (90 checks passed) using real service code and a real PGlite database, with Google HTTP endpoints mocked:

- Configuration validation reports missing/invalid fields; incomplete config cannot be ready; client secret never appears in responses; secret is encrypted at rest and only a masked hint is returned.
- OAuth authorization URL uses Google's endpoint with `state`, PKCE `S256`, offline access, and sheets/drive scopes.
- OAuth callback exchanges the code, stores encrypted access + refresh tokens (ciphertext does not contain plaintext tokens), stores account email/status/expiry, and rejects state replay.
- Token refresh updates the access token while preserving the refresh token; `ensureFreshCredentials` refreshes an expired token.
- 39 Google tools are registered for the connecting workspace, in `Google Workspace` category, with schemas and approval defaults; tool config contains no tokens or connection IDs.
- Multiple Google accounts per workspace work; agent access enables the integration, assigns tools, and the gateway resolves the agent's preferred account.
- Cross-tenant attempts all fail: other workspace sees no connections/tools, cannot load a credential by ID, cannot resolve/execute a Google connection, and cannot attach another workspace's agent or credential.
- Disconnecting one of two accounts retains shared tools; disconnecting the last account removes them; revocation endpoint is called.
- Connector validation rejects invalid A1 ranges, unknown operations, and disabled APIs; a Google 401 maps to a reconnect-required error.
- Sheets and Drive operation request shapes were checked against mocked Google responses (create + headers, read, update, append, search, worksheet create, formatting, freeze, column width, sort, clear, copy; Drive list/browse/folder/upload/download/rename/move/share/delete).
- Existing RLS/tenant-scoped queries and `withTenant` patterns are used for all tenant reads/writes; audit logging uses the existing `recordAudit`.

Live smoke checks against the running API (real Node/Express + Neon):
- `GET /api/google-workspace/status` returned `not_configured` with zero connections and derived scopes.
- Admin config save with invalid fields returned validation issues; complete temporary fake config returned `ready` with secret masked (`••••••••…`) and never echoed.
- `POST /api/admin/google-workspace/config/test` reached real Google endpoints (authorize 302, token 404, Sheets discovery 400, Drive discovery 200) and honestly reported that live access is verified only per connected account.
- Enable/disable changed overall status to `disabled` and back; replace credentials rotated the encrypted secret with masking.
- OAuth start returned a valid Google authorization URL with PKCE and state.
- Temporary fake configuration and OAuth state rows were then removed; status is back to `not_configured`.

---

## Actual Google API test results

Live verification on 2026-12-20 used the real Google OAuth client saved by the platform owner (project `lumo-514515`, client ID `310146954341-…apps.googleusercontent.com`), the real Google account `amanfikadu7@gmail.com`, real Neon PostgreSQL, and the running local API. The Google Cloud project was updated during verification: `amanfikadu7@gmail.com` was added as an OAuth test user, and **Google Drive API** and **Google Sheets API** were enabled.

| Test | Result |
| --- | --- |
| Platform config (`GET /api/admin/google-workspace/config`) | `ready`, source `database`, client secret set and masked (`••••••••qSdl`), redirect URI `https://agents.creovatehq.com/api/integrations/oauth/callback` |
| Unit / mocked integration (`tests/google-workspace.test.ts`) | 90 passed, 0 failed (re-run after live changes) |
| Typechecks (`tsc` server + client) | Passed |
| Running server API smoke tests (config/status/OAuth start) | Passed |
| Real Google OAuth authorization + callback | **Passed** — consent granted for Sheets + Drive; connection `026ffa05-fd20-452e-9421-a60254c0c9d6` created with status `connected`. Production callback host returned 503, so the same callback was sent to the local API. |
| Real connection test | **Passed** — `Connected as amanfikadu7@gmail.com. Drive API: ok. Sheets API: enabled (verified on each Sheets call).` |
| Real token refresh | **Passed** — new access token expiry returned and stored |
| Real Sheets operations | **Passed** — `sheets_create` (title + headers), `sheets_get`, `sheets_create_worksheet` (`LiveCheck`), `sheets_list_worksheets`, `sheets_update` (`Sheet1!A2:C2`), `sheets_append` (2 rows), `sheets_read` (verified Alpha/Beta/Gamma), `sheets_search_records` (found Beta), `sheets_list`, `sheets_rename_worksheet` |
| Real Drive operations | **Passed** — `drive_list`, `drive_search` (found created spreadsheet), `drive_browse`, `drive_create_folder`, `drive_upload` (text file), `drive_get`, `drive_download` (text and spreadsheet CSV export verified) |
| Real cleanup operations | **Passed** — `drive_delete` (test file), `sheets_delete` (test spreadsheet), `drive_delete` (test folder) |
| Real disconnect / token revocation | Not run live — connection was left connected for use. Covered by mocked tests. |
| Real agent runtime tool execution and approval flow against Google | Not run live — tools, permissions, approvals and gateway resolution were verified in mocked tests; live calls used the same connector operations through the workspace service. |
| Production live check (2026-12-20) | **Passed** — `/health`, `/api/health/ready`, `/api/health/detail` and `/` return 200; owner login works; Google config is `ready`; existing connection `026ffa05-fd20-452e-9421-a60254c0c9d6` is `connected` with a valid token; production connection test returned `Connected as amanfikadu7@gmail.com. Drive API: ok. Sheets API: enabled`; production Sheets list and Drive browse returned real files. |
| Production OAuth callback path | **Passed end to end (2026-12-20)** — OAuth start from production returned a Google URL with redirect URI `https://agents.creovatehq.com/api/integrations/oauth/callback`; the browser flow passed Google's unverified-app warning, sign-in confirmation and consent screen, redirected through the production callback, and landed on `https://agents.creovatehq.com/app/integrations/google-workspace` showing `Connected` and `1 connected account(s)`. The connection's `lastVerifiedAt`/`lastSyncedAt` updated to `2026-12-20T08:17:53.557Z` and the connection test passed. |

**Live summary: 23 checks passed, 0 failed.** The test spreadsheet, uploaded file and test folder were deleted after verification. The Google connection remains connected and valid.

A small bug found during live verification was fixed: the Google OAuth identity lookup used `openidconnect.googleapis.com` with a `fields` query and returned only the fallback label `Google account`. It now uses `https://www.googleapis.com/oauth2/v3/userinfo`, and the existing connection label was backfilled to `amanfikadu7@gmail.com`. Typecheck and all 90 mocked tests still pass after this change.

---

## Remaining configuration requirements

1. Publish the Google OAuth app (currently in **Testing**) or add every Google account that will connect as a test user. Test users are limited, and the consent screen shows the app as unverified in Testing mode.
2. Optionally run a live disconnect/revoke and a real agent-runtime tool execution with approval to complete those two remaining checks.
