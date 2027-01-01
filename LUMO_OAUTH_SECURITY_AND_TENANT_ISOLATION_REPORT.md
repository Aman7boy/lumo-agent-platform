# LUMO — OAuth Security and Tenant Isolation Report

Date: 2026-12-30
Scope: OAuth state, ownership, session binding, tenant isolation and secret
handling for individual user connections.

## 1. Root cause of the security gaps found

The original flow trusted workspace role only and did not bind connection
rows to a specific user in every path. Personal rows could be reused or
selected by another user in the same workspace, a personal account could
become the shared preferred account, and callback handling did not compare
the callback session user with the state user.

## 2. Controls now enforced

| Threat | Control | Test coverage |
| --- | --- | --- |
| CSRF / forged callback | 32-byte random state; only SHA-256 stored; callback must present the raw state; state bound to org, user, integration, scope; 15-minute expiry; one-time consume with atomic `UPDATE ... RETURNING` | invalid state, expired state, replay tests |
| Cross-user callback / account substitution | State records `user_id`; callback rejects a different signed-in session user; pending row found by callback-state hash; provided account id must equal pending row id; account must appear in `GET /connected_accounts?user_ids=<bound-id>`; auth config must match | session mismatch, account substitution tests |
| Cross-tenant access | All rows/queries run under `withTenant` with PostgreSQL RLS; another org gets `null`/404 and cannot list or resolve | another org sees nothing; foreign access null |
| Cross-user access inside one workspace | `listConnections` hides personal/org-member rows not created by the caller; test/disconnect use `assertConnectionManageAllowed`; gateway requires caller `userId = created_by` for user-scoped credentials; explicit credential id is also checked | owner vs other user, viewer, cross-user execute tests |
| Silent fallback to another or platform account | Composio user id is derived per user/scope, never platform owner; gateway excludes personal rows when no caller `userId` exists; no random pick when several shared accounts exist | no-user resolution, user-without-account resolution |
| Personal account promoted to shared | `ensureWorkspacePreferred` skips user-scoped scopes; `setWorkspacePreferredConnection` rejects personal/org-member rows | preferred personal rejected |
| Agent pointed at another user's personal account | `setAgentPreferredConnection` checks scope owner before saving | cross-user agent preference rejected |
| Replay / abandoned link overwrite | Callback consumes state once; reconnect reuse requires same owner and scope; explicit reconnect checks owner | replay, other-user reconnect tests |
| Secret exposure | Tokens are not stored for Composio accounts (only connected-account id and references). Native OAuth tokens remain in encrypted `credentials_enc`. No token in API responses, logs or reports. Browser never receives state value or Composio account secrets. | code audit + existing tests |
| Revoked/expired account use | Execution checks `status = 'connected'`; resolution filters connected rows; clear reconnect-required error | revoked resolution/execution tests |

## 3. Authorization rules

- `integration.self_connect`: member, agent_manager, admin, owner. Required
  for personal/org-member connections.
- `integration.connect`: owner/admin only. Required for shared workspace
  connections.
- `integration.disconnect`: owner/admin for shared accounts; own user-scoped
  account uses `integration.self_connect` and owner check.
- `integration.write` / `agent.integration_permissions`: owner, admin,
  agent_manager (actions, agent access, preferred account).
- Viewer: read-only; cannot connect, test, disconnect or run management.

## 4. Callback/session mismatch rule

`GET /api/integrations/composio/callback` passes `req.auth.user.id` (from the
session cookie resolved by `attachAuth`) to `completeComposioCallback`. If
both the state user and the session user exist and differ, the request is
rejected with 403 `connection_user_mismatch`. If there is no session cookie,
the one-time state itself remains the proof, as before. The state is consumed
even on rejection, so it cannot be retried.

## 5. Tests

`tests/individual-user-oauth.test.ts` → 49 passed, 0 failed (mocked Composio,
isolated PGlite). Covers permission matrix, unique per-user Composio ids,
pending-row reuse, invalid/expired/replayed state, session mismatch, denied
authorization, account substitution, per-user visibility, manager guards,
personal preferred rejection, in-place reconnect, agent resolution isolation,
cross-user execute block, revoked account error and tenant isolation.

## 6. Remaining considerations

- Live provider revocation timing depends on Composio; Lumo also removes its
  row and blocks agent access immediately.
- Real OAuth consent was not performed in this change. See
  `LUMO_REAL_OAUTH_TEST_REPORT.md`.

## 7. Follow-up — 2027-01-01

- **Fixed wrong-scope authorization start.** The frontend used the catalog
  row value `connectionScope` (`org_workspace`) before the scope picker. An
  owner who picked "My personal account" still created a shared workspace
  authorization. A new connect now uses the picker value (`personal` by
  default; shared only for owner/admin). Reconnect keeps the scope of the
  existing row. The backend RBAC check and ownership checks are unchanged;
  the personal and shared Composio user ids stay separate.
- **Truthful connection state.** Pending rows are no longer counted as
  connected in the catalog or on cards. Status "connected" still appears
  only after Composio verification.
- Preview evidence: the personal Notion start row has
  `ownership: personal` and `composioUserId: user_<lumo-user-id>`. The
  callback state is bound to the signed-in user, expires in 15 minutes and is
  one-time.
