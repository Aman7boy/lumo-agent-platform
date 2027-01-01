# LUMO — MCP Account Resolution Report

Date: 2027-01-01

## 1. Current resolution path

The single entry point for agent integration calls is `executeViaGateway` in `server/services/integration-gateway.ts`.

```
Agent tool call (tool engine)
  -> executeIntegrationOperation (server/services/integrations.ts)
  -> executeViaGateway
       -> verify integration
       -> resolveWorkspaceConnection
       -> loadCredential (tenant-scoped)
       -> owner check for user-scoped connections
       -> permission check (agent_integration_permissions + legacy denies)
       -> provider adapter (composio / native / custom_api / mcp)
       -> audit record
```

`executeTool` in `server/services/tool-engine.ts` passes `ctx.orgId`, `ctx.agentId` and `ctx.userId` to `executeIntegrationOperation`. The tool config names only the integration, never a credential id or token.

## 2. Account resolution order

`resolveWorkspaceConnection(workspaceId, integrationId, agentId, userId)`:

1. The agent's preferred account (`agent_integration_permissions.preferred_credential_id`), if connected, in the same workspace and integration, and allowed for the caller.
2. The workspace preferred shared account (`workspace_preferred_connections`), if allowed for the caller.
3. Among connected accounts for the integration, only rows the caller may use:
   - shared `org_workspace` rows: any workspace user;
   - `personal` / `org_member` rows: only when `userId` is present and equals `created_by`.
4. If no row exists: `409 integration_not_connected`.
5. If several rows exist and no choice is stored: for Composio toolkits the call fails with `integration_account_not_selected`; other integrations use the most recently verified account (existing behavior).

After resolution, `loadCredential` checks the row belongs to the calling workspace. A user-scoped credential is accepted only for its owner (`connection_user_mismatch` otherwise), even when a credential id is passed explicitly. This blocks direct id access to another user's personal account.

## 3. What was fixed in this task

- `completeOAuth` binds a personal/member account row to its Lumo user (name suffix, `metadata.ownerUserId`), so two users in one workspace cannot overwrite each other's tokens for the same provider email.
- `server/services/google-workspace.ts` filters `listGoogleConnections`, status and agent lists by the calling user and refuses to assign another user's personal account to an agent. `runGoogleConnectionOperation` checks the personal owner.
- `server/routes/google-workspace.ts` uses `assertConnectionManageAllowed` for test, refresh, browse, sheets and disconnect, so a member can manage only their own personal accounts.
- `ensureFreshCredentials` marks failed refreshes with a reconnect reason; the gateway's `status = 'connected'` filter then skips the failed account.
- `revokeConnection` revokes both access and refresh tokens, deletes the row, removes the workspace preferred choice and removes tools when no account remains.

## 4. Real execution evidence (mocked Google API)

`tests/user-oauth-accounts.test.ts` calls `executeIntegrationOperation` for Gmail in Organization A and Organization B:

- Organization A used `Bearer at-gmail-a` and received `msg-at-gmail-a`.
- Organization B used `Bearer at-gmail-b` and received `msg-at-gmail-b`.
- The mock recorded no other bearer token.
- Organization C (no connection) failed with `integration_not_connected`.
- Organization A passing Organization B's credential id failed with 404.

The Google Workspace tests call the real gateway and tool engine with mocked Google endpoints.

## 5. MCP note

Lumo has no direct MCP server/client transport in this repository. MCP-labelled catalog entries are Composio toolkits with `DCR_OAUTH`. They resolve to `provider = 'composio'` connections and use the Composio connected-account id and Composio user id at execution. The reserved provider key `mcp` maps to `NativeProvider`; no MCP call is made by that branch.

The platform owner's personal Gmail is not a fallback. A workspace without its own connected account fails honestly.

## 6. Not verified live

No live Google API call was made in this task. Live two-account execution needs real Google accounts and user consent. No MCP client was added because none existed to extend.
