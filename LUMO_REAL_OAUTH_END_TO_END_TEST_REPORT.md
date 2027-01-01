# LUMO — Real OAuth End-to-End Test Report

Date: 2027-01-01
Status: mocked end-to-end tests passed. Real Google OAuth end-to-end test was NOT run in this task.

## 1. What was run

Commands:

```
npx tsx tests/user-oauth-accounts.test.ts   -> 63 passed, 0 failed
npx tsx tests/google-workspace.test.ts      -> 90 passed, 0 failed
npx tsx tests/individual-user-oauth.test.ts -> 49 passed, 0 failed
npx tsc -p tsconfig.json --noEmit           -> 0 errors
npx tsc -p tsconfig.client.json --noEmit    -> 0 errors
npm run build                              -> passed
```

These runs use PGlite, real service code, a mocked global `fetch` and a mocked Google token/userinfo/API server. They are not live provider runs.

## 2. Required test matrix

| Test | Status | Evidence |
| --- | --- | --- |
| A — Independent Google accounts (two organizations, two accounts) | Mocked PASS; LIVE PENDING | Separate rows in Organization A and B, separate owners, separate tokens, separate emails. Live proof needs two real Google accounts and consent. |
| B — MCP/Gmail execution with the right account | Mocked PASS; LIVE PENDING | Organization A Gmail executed with `Bearer at-gmail-a` and returned `msg-at-gmail-a`; Organization B with `Bearer at-gmail-b` returned `msg-at-gmail-b`. Google Workspace gateway and agent preferred account passed. |
| C — Tenant isolation and no owner fallback | Mocked PASS; live database inspected read-only | Cross-org load/operation/assignment denied; Organization C failed with `integration_not_connected`; personal rows visible only to owner; owner Gmail not in source. |
| D — Account management | Mocked PASS; LIVE PENDING | Connect multiple accounts, select preferred per workspace and per agent, reconnect same row and keep refresh token, fail refresh marks reconnect, disconnect revokes access and refresh tokens and removes tools. |
| E — OAuth security | Mocked PASS; LIVE PENDING | Invalid state, expired state, replay, wrong signed-in user, denied consent, missing granted scopes, bad code, revoked refresh token. |

## 3. Why live Google OAuth was not run

The live test requires:

1. Two real Google accounts owned by the user (for example two test Gmail accounts).
2. Interactive approval on Google's consent screen for both organizations.
3. A decision on whether to create temporary organizations in the live Neon database and then clean them up.

Only the owner's Google account is available in the preview browser. Creating real Google test accounts or asking for their passwords is outside this environment. So no live consent was attempted and no live Google connection was created or changed.

## 4. Deployment and live database

- No deploy or restart was done.
- Migration `042_user_oauth_accounts.sql` is additive (two indexes). It has not been applied to live Neon. It applies on the next server start with the new code, or the owner can run migrations explicitly.
- The preview server still runs the previous code until restarted.

## 5. Previous live Notion check

From the earlier task: the owner's Notion connection is still `connected` in YKM school. The temporary member and test workspace were deleted in this task and no test artifacts remain. The member's Notion reconnect was not completed before the workspace was cleaned up.

## 6. Next steps for live proof

1. Deploy or restart the app on the preview or production with this commit, so migration 042 applies.
2. In the browser, connect Google account A in Organization A and Google account B in Organization B through Integration Center → Google Workspace → Connect Google Account.
3. Confirm Google shows the account chooser (`select_account`).
4. Run one read action (for example list Drive files or search Gmail) from each organization and confirm the returned account identity.
5. Try to reach the other organization's connection and confirm the error.
6. Reconnect, set preferred account, disconnect, and confirm the account can no longer execute.
