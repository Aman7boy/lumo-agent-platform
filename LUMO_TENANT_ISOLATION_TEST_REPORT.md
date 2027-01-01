# LUMO — Tenant Isolation Test Report

Date: 2027-01-01
Scope: mocked automated tests plus live database inspection. No live Google OAuth test was run.

## 1. Automated results

| Test | Result |
| --- | --- |
| `tests/user-oauth-accounts.test.ts` | 63 passed, 0 failed |
| `tests/google-workspace.test.ts` | 90 passed, 0 failed |
| `tests/individual-user-oauth.test.ts` | 49 passed, 0 failed |

All three use a real PGlite database with migrations and mocked external HTTP. They are not live provider tests.

## 2. Isolation checks that passed

From `tests/user-oauth-accounts.test.ts`:

- Organization A and Organization B each connected their own Google account. Rows are in separate organizations and owned by different users.
- Customer A lists only its own account; Customer B lists only its own account.
- Customer B cannot load Customer A's credential by id (404).
- Customer B cannot run a Google Drive operation on Customer A's credential (404).
- Customer B cannot assign Customer A's credential to an agent (404/403).
- Customer C, with no connection, fails with `integration_not_connected` for Google Workspace and Gmail. No platform-owner fallback is used.
- Two members in Organization A connected the same Google email as personal accounts. They have different credential ids, different names and separate encrypted tokens.
- The workspace owner does not see member personal accounts.
- Member A sees their own personal account and shared accounts, but not Member A2's personal account.
- Member A cannot run an operation on Member A2's personal account (403).
- The owner cannot assign another user's personal account to an agent (403).
- Another member cannot manage Member A's personal account (403).
- Customer A cannot execute a Gmail action with Customer B's connection id (404).
- Customer A's Gmail execution used only Customer A's token; Customer B's used only Customer B's token.
- Disconnecting in Customer A did not touch Customer B.

From `tests/google-workspace.test.ts`:

- Another workspace sees no Google connections and no Google tools.
- Another workspace cannot load a credential by id, resolve it, run an operation or attach another workspace's agent.

## 3. Live database read-only inspection

The live Neon database was inspected without changing customer data:

- YKM workspace `d1820ea9-2315-40b2-96d4-ea3cf45e4b28` holds native `google_workspace`, `google_drive` and `google_calendar` connections, each `connectionScope = org_workspace`, created by the owner.
- YKM holds `composio_gmail` with metadata `ownership = personal`, owner `bc4d4eb0-828d-4874-895d-341168f4b4a3`, status `connected`.
- No other workspace had a Google connection at inspection time.
- No hardcoded Gmail address was found in server or client source.

## 4. Cleanup of the earlier temporary test workspace

The temporary workspace "Lumo OAuth Test mycua6ln" (`9a3a4a17-24e4-4c74-b0be-9e13b0f792cd`) and its temporary member (`dc390947-22ac-451b-a640-56d95bc61769`) from the earlier two-user Notion check were deleted. Before deletion: 1 organization, 1 user, 1 pending credential and 2 memberships. After deletion: all 0. The owner's Notion connection `486422c3-8967-430a-a5e4-3c3481aed7d6` is still `connected`.

## 5. Not covered

- Live isolation with two real Google accounts was not tested. Mocked tests prove the code path; the user must approve real Google consent for live proof.
- Microsoft, Slack, Notion, GitHub and HubSpot direct OAuth providers keep their provider definitions, but only Google was exercised here.
- Migration `042_user_oauth_accounts.sql` was applied only to the test database.
