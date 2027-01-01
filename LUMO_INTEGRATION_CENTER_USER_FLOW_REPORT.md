# LUMO — Integration Center User Flow Report

Date: 2026-12-30
Scope: End-to-end user flow in Lumo Dashboard → Integration Center and
Agent Builder.

## Flow after the repair

### 1. Open Integration Center

The user opens `/app/integrations`. The page reads
`GET /api/integrations`, which returns the catalog and the connections the
caller is allowed to see. Personal and org-member connections are filtered to
the signed-in user on the server.

### 2. Select an integration

Each card shows service name and logo, description, real implemented
capabilities, provider, connection status count and the real availability
state. `Connect` / `Add connection` is shown to owner, admin, agent_manager
and member (not to a read-only viewer).

### 3. Start authorization

- A normal user connects their own account. The scope is `personal`.
- Owner/admin can pick "My personal account", "My member account in this
  workspace" or "Shared workspace account".
- The backend re-checks the role: `integration.self_connect` for
  personal/org-member, `integration.connect` for shared workspace.
- A one-time state is created and bound to the Lumo user, org, integration
  and scope. The browser is redirected to the real Composio hosted Connect
  Link.

### 4. Complete and verify

Composio returns to `/api/integrations/composio/callback`. Lumo consumes the
state, rejects invalid/expired/replayed/mismatched requests, checks the
account belongs to the initiated Composio user, and verifies its status
through the API. Cancellation and denial are recorded as `failed` with a
readable reason. Success is shown only after verification.

### 5. Refresh

The callback redirects to `/app/integrations?connected=composio`. The page
invalidates the integration list and agent connection list, opens the
Connections tab and shows the verified account identity (email / username /
alias). No logout is needed.

### 6. Account management

Connections show integration, provider, owner name, account identity, scope,
status badge, last verified time and error text.

- **Test** — re-verifies the account and updates status.
- **Manage / View** — status, last verified, status reason, enabled actions,
  agent access.
- **Reconnect this account** — shown when the account is failed/expired/
  revoked; updates that exact connection row.
- **Add another account** — starts a separate authorization; multiple
  accounts per integration are allowed.
- **Set preferred** — owner/admin only; only a shared workspace account can
  be the workspace preferred account. Personal accounts stay private.
- **Disconnect** — owner can disconnect their own personal account;
  owner/admin can disconnect shared workspace accounts. The provider grant is
  revoked/deleted and the row is removed.

### 7. Agent access

In Agent Builder → Tools & Integrations, the user sees connected accounts
visible to them. They can enable actions and attach tools. A manager can
press **Use this account for this agent** to store the agent's preferred
credential. The backend rejects another user's personal account. At run time
the gateway resolves: agent preferred → workspace preferred → single
connected account, always scoped to the caller's user for personal accounts.
No random fallback. Revoked or missing accounts produce a clear
connection-required error and the user is sent back to Integration Center to
reconnect.

## UI error messages

- Authorization could not start — server error message is shown in a toast.
- `This sign-in link expired. Start the connection again.`
- `This sign-in link was already used. Start the connection again.`
- `This sign-in link belongs to a different Lumo user.`
- Cancelled/denied: `Composio authorization failed: <provider detail>`.
- `You do not have permission ...` from RBAC.
- `This account belongs to another user.`
- `This workspace has no connected account for that integration...`
- Provisional state: `Authorization still in progress` (never says connected
  before verification).

## Honest status

Code, typecheck and mocked tests pass. The live UI was not viewed in a
browser after this change (the code is not deployed). Real provider consent
was not performed. See `LUMO_REAL_OAUTH_TEST_REPORT.md`.

## Preview verification — 2027-01-01

Checked in the Freebuff preview browser against the live Lumo database and
the live Composio project (dev server with the preview origin as `APP_URL`):

- Integration Center shows the full catalog: 2645 integrations
  (2627 Composio toolkits, 12 per page). Before the pagination fix it showed
  319 and did not include Notion or Slack.
- Default connection scope is "My personal account".
- Search "Notion" returns the native Notion entry (configuration required,
  Connect disabled) and the Composio entries (Notion available, Notion MCP
  available). No app was hidden.
- Clicking Connect on Composio Notion started a real Composio Connect Link
  and opened `https://app.notion.com/login`. The pending record is personal
  and bound to the signed-in user.
- After the user approved Notion consent, the callback verified the account
  and the Connections tab showed: Notion, "Composio · owned by Aman Fikadu",
  "Aman Fikadu’s Workspace", connected, last verified just now, with Test,
  Manage and Disconnect. No page reload was needed.
- Test returned 200 and refreshed the verification time. Manage showed the
  real Notion actions (62) and enabling "Fetch Notion Data" saved the tool
  `composio_notion_notion_fetch_data` with read risk and no approval default.
- A card with only a pending authorization no longer shows "1 connected".
- The full page snapshot with 2645 cards was not reviewed; only the Notion
  search results were inspected.
- Real Notion tool execution was verified directly through
  `executeComposioAction` (`NOTION_FETCH_DATA`, `fetch_type: "all"`): success,
  one result page. The saved Composio key is Full access.
- Not tested live: member role (no member exists in the live workspace),
  agent run (no agents exist in this workspace), reconnect/disconnect on the
  real Notion account.
