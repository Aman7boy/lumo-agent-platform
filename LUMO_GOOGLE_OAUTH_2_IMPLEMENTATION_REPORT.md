# LUMO — Google OAuth 2.0 Implementation Report

Date: 2027-01-01
Status: implemented with existing Lumo OAuth framework; mocked checks passed; live consent not run.

## 1. Provider endpoints and documentation

The code uses Google's official OAuth 2.0 web-server endpoints already configured in `server/services/google-workspace-config.ts` and `server/lib/oauth.ts`:

- Authorization: `https://accounts.google.com/o/oauth2/v2/auth`
- Token: `https://oauth2.googleapis.com/token`
- Revocation: `https://oauth2.googleapis.com/revoke`
- Identity: `https://www.googleapis.com/oauth2/v3/userinfo`
- Sheets API: `https://sheets.googleapis.com`
- Drive API: `https://www.googleapis.com/drive/v3`

Google's official web-server OAuth 2.0 documentation and Google's OAuth scope list were the reference. No endpoint or scope was made up.

## 2. Authorization Code Flow

1. A signed-in user calls `POST /api/google-workspace/oauth/start` or `POST /api/integrations/:id/oauth/start`.
2. The route checks the user's role. Personal and member scope need `integration.self_connect`; shared `org_workspace` needs `integration.connect`.
3. `beginOAuth` creates a 32-byte random `state` (base64url), stores only its SHA-256 hash, stores the encrypted PKCE verifier, redirect URI, scope, return path, organization and user in `integration_oauth_states`, with a 10-minute expiry.
4. The authorization URL uses the configured client id, the exact configured redirect URI, `response_type=code`, `scope`, `state`, `code_challenge` (S256), `access_type=offline`, `include_granted_scopes=true`, and `prompt=consent select_account`.
5. The callback at `/api/integrations/oauth/callback` reads the state, checks it exists, is not used, is not expired, and (when the browser has a session) belongs to the same Lumo user.
6. The state is consumed with one atomic `UPDATE ... WHERE consumed_at IS NULL RETURNING id`. Only one callback can win.
7. The code is exchanged on the server with the PKCE verifier and the stored redirect URI.
8. The backend loads the account identity from Google userinfo (`sub`, `email`).
9. If Google reports granted scopes, every requested scope must be present. Otherwise the callback fails with `oauth_missing_scopes` and stores nothing.
10. Tokens are encrypted with AES-256-GCM (`MASTER_KEY`) before storage. The browser never receives a token.
11. On conflict with an existing row, the access token is updated and the previous refresh token is kept if Google omits a new one.
12. The user returns to Integration Center and sees the connected account, status and scopes.

## 3. Scopes

| Integration | Scopes requested |
| --- | --- |
| Gmail | `openid`, `email`, `gmail.send`, `gmail.readonly` |
| Google Drive | `openid`, `email`, `drive.readonly` |
| Google Sheets | `openid`, `email`, `spreadsheets` |
| Google Calendar | `openid`, `email`, `calendar.readonly`, `calendar.events` (full `calendar` removed) |
| Google Workspace | `openid`, `email`, plus `spreadsheets` when Sheets is enabled and `drive` when Drive is enabled (Drive tools include write, move, share and delete, so the full Drive scope is required) |

## 4. Multi-account management

- A workspace can connect several Google accounts. Each account has its own only-if-absent key: shared accounts use the account email; personal/member accounts use `email [first 8 chars of user id]`, so two users who connect the same Google email keep separate encrypted rows.
- `listGoogleConnections(orgId, userId)` hides personal and member accounts of other users.
- The Google Workspace page shows the connected email, status, token health, scopes, owner, last sync and actions: Test connection, Refresh token, Reconnect, Disconnect, Browse Drive. "Add another Google account" is available.
- Reconnect starts a fresh OAuth flow with `select_account`; the same account email maps to the same row.
- Disconnect revokes both access and refresh tokens at Google, deletes the row, deletes a workspace preferred choice and removes integration tools when no account remains.
- Refresh happens automatically before use when the access token is near expiry. A failed refresh sets `status = 'error'` with a reconnect reason and the gateway skips that account.
- A disconnected or failed account cannot execute tools.

## 5. Error handling

Clear errors exist for invalid state, expired state, replayed state/code, callback from another signed-in user (`oauth_user_mismatch`), cancelled/denied consent, missing granted scopes (`oauth_missing_scopes`), provider rejection, failed token refresh (`integration_expired`), and a connection that belongs to another user or workspace.

## 6. Roles

- Any active member can connect and manage their own personal Google account.
- Only owner/admin can start or manage a shared workspace Google account.
- Personal accounts are visible only to their owner (and a shared account is visible to workspace users).
- An agent can be assigned only an account the acting manager may use. A personal account of another user is rejected.

## 7. What was tested

New mocked test `tests/user-oauth-accounts.test.ts` (63 passed) verifies:
- `prompt` includes `select_account` and `consent`, PKCE S256, state, exact redirect URI, offline access.
- Least-privilege Gmail and Calendar scopes.
- Two organizations each connecting their own Google account, encrypted at rest.
- Cross-organization load, operation and assignment denied; no fallback for a third organization.
- Two members connecting the same Google email get separate credentials; private visibility.
- Reconnect keeps the row and refresh token when Google omits a new refresh token.
- OAuth failures: invalid, expired, replayed, wrong signed-in user, denied, missing scopes, bad code, revoked refresh token.
- Disconnect revokes tokens and blocks use.

Existing `tests/google-workspace.test.ts` (90 passed) and `tests/individual-user-oauth.test.ts` (49 passed) still pass. Both TypeScript checks and `npm run build` pass.

## 8. Not done in this task

- No live Google OAuth consent was performed. It needs the user to sign in with real Google accounts and approve the consent screens.
- Migration `042_user_oauth_accounts.sql` (two indexes) is not applied to the live Neon database yet; it applies when the server next starts with the new code.
- No deploy or restart was done.
