# LUMO — MCP User OAuth Implementation Report

Date: 2027-01-01
Status: code implemented, mocked checks passed, live OAuth not run, not deployed.

## 1. What already existed

Before this change, the repository had no direct MCP client or MCP server transport. The word "MCP" appears in three places:

1. Composio toolkits whose auth scheme is `DCR_OAUTH`. Examples in the live catalog: `0xArchive MCP`, `1ClickWebsite MCP`, `2Slides MCP`. These use the Composio Connect Link and Composio connected accounts. This flow was repaired in earlier work (commits `5313a75` to `a83d2c0`).
2. A reserved provider key `mcp` in `server/services/integration-gateway.ts`. It maps to the shared `NativeProvider` adapter.
3. Comments and tests that describe Composio MCP auth configs (`server/lib/composio.ts`, `tests/composio.test.ts`).

The gateway, provider adapters, tool engine and native OAuth connectors were already in place. This change extends them and does not replace them.

## 2. What was changed

- `server/lib/oauth.ts`: Google OAuth now sends `prompt=consent select_account`. Microsoft sends `prompt=select_account consent`. Google Calendar uses the narrow scopes `calendar.readonly` and `calendar.events` instead of the full `calendar` scope.
- `server/services/integration-center.ts`: OAuth callback consumes state atomically, checks the signed-in Lumo user when a session is present, rejects missing granted scopes, keeps the previous refresh token on reconnect, keys personal accounts by account plus Lumo user, and revokes both access and refresh tokens on disconnect.
- `server/services/google-workspace.ts`: connection list and status now hide other users' personal accounts. Agent account assignment rejects another user's personal account. Operations on a personal account require the owner.
- `server/routes/google-workspace.ts`: members can start personal and member OAuth with `integration.self_connect`. Shared workspace OAuth still needs `integration.connect`. Test, refresh, browse, sheets and disconnect checks use the connection owner/scope guard.
- `server/routes/integrations.ts`: the direct OAuth callback passes the signed-in user id to `completeOAuth`.
- `src/pages/google-workspace.tsx` and `src/pages/integrations.tsx`: member self-connect and owner-only management actions are shown correctly. The integration connections tab is titled "My Connected Accounts".
- `server/db/migrations/042_user_oauth_accounts.sql`: two additive indexes (owner/scope lookup and pending state expiry). No table was added or replaced.
- `tests/user-oauth-accounts.test.ts`: new mocked test (63 checks).

Agent Builder already had a per-agent account selector in Tools & Integrations (`PUT /api/integrations/agents/:agentId/preferred-account`). That code was inspected and kept.

## 3. No owner Gmail fallback

No hardcoded Gmail address was found in `server/` or `src/`. The gateway resolves connections only inside the calling organization and filters user-scoped rows by `created_by`. A workspace with no connection fails with `integration_not_connected`. The live database has the owner's own shared native Google Workspace, Calendar and Drive connections in the YKM workspace, and a personal Composio Gmail row owned by the owner. Those rows belong to that workspace or user only. They are not visible to, or used by, another workspace.

## 4. Database

Existing tables are reused:
- `integration_credentials`: encrypted tokens, provider, owner, scope in metadata, status, scopes, timestamps.
- `integration_oauth_states`: state hash, encrypted PKCE verifier, redirect URI, scope, user, organization, expiry, consumed timestamp.
- `agent_integration_permissions.preferred_credential_id`: chosen account per agent and integration.
- `workspace_preferred_connections`: chosen shared account per workspace and integration.

Migration `042_user_oauth_accounts.sql` is additive. It was applied in the PGlite test database. It was not applied to the live Neon database in this task because no production change or deploy was authorized.

## 5. Checks

| Check | Result |
| --- | --- |
| `npx tsc -p tsconfig.json --noEmit` | 0 errors |
| `npx tsc -p tsconfig.client.json --noEmit` | 0 errors |
| `npm run build` | passed |
| `tests/user-oauth-accounts.test.ts` | 63 passed, 0 failed (mocked) |
| `tests/google-workspace.test.ts` | 90 passed, 0 failed (mocked) |
| `tests/individual-user-oauth.test.ts` | 49 passed, 0 failed (mocked) |

## 6. Limitations

- There is no direct MCP client in Lumo to add per-user MCP OAuth to. MCP-labelled apps in the catalog are Composio `DCR_OAUTH` toolkits; their per-user authorization is the Composio connected-account flow.
- Real Google OAuth with two different Gmail accounts was not run in this task. It needs two real Google accounts and the user's consent.
- Do not deploy or change live data without the owner's approval.
