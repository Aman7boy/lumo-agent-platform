# LUMO — Real OAuth Test Report

Date: 2026-12-30
Scope: Honest record of which real external checks were performed and which
were not.

## Performed in this environment

1. **Local typecheck** — both server and client TypeScript checks passed
   (`npx tsc -p tsconfig.json --noEmit`, `npx tsc -p tsconfig.client.json --noEmit`).
2. **Mocked Composio lifecycle suite** — `npx tsx tests/individual-user-oauth.test.ts`
   → **49 passed, 0 failed**. Uses real Lumo service/RBAC code, an isolated
   PGlite database and a local mock Composio v3.1 HTTP server. This is
   mocked OAuth, not real provider authorization.
3. **Existing Composio suites** —
   - `tests/composio.test.ts` → **49 passed, 0 failed**, 1 live
     customer-OAuth item not run.
   - `tests/composio-multi-account.test.ts` → exit 0.
   - `tests/composio-personal-visibility.test.ts` → exit 0 (9 passed).
4. **Composio reachability** — during `tests/composio.test.ts` a live
   `GET https://backend.composio.dev/api/v3.1/toolkits?limit=3` using the
   environment key succeeded. This proves the live API accepts the key. It
   does not prove a new user consent flow.

## Not performed

- **A new real end-to-end OAuth consent in a browser with the repaired code**
  was not performed. Two blockers:
  1. The repaired code is not deployed to `https://agents.creovatehq.com`.
  2. Real consent needs an interactive third-party account (for example
     Gmail/Slack/Notion) and a real Composio hosted Connect Link session.
     The environment has no safe automated way to approve that consent.
- **Live post-change disconnect/revoke from the UI** was not performed for
  the same reason.

## Existing real evidence (unchanged)

- Earlier in this project the Integration Center created and verified a real
  Gmail Composio connection (`ca_w_N5P884IMoF`, status connected) for the
  owner workspace. That evidence is historical; it was not re-run here.
- The live site's Google Workspace integration was already verified earlier.
  This change does not alter it.

## Required to complete a real test

1. Deploy the changed source (Hostinger Deployments → upload a source ZIP) so
   migration `041_individual_user_oauth.sql` runs.
2. Sign in as an ordinary workspace member on the live site.
3. Open Integration Center → choose a Composio toolkit (for example Gmail) →
   Connect → approve on the provider page.
4. Confirm: redirect back, verified account identity shown, Status Connected,
   Disconnect/Reconnect works, and no other user in the workspace sees the
   account.
5. Optionally assign the account to an agent and run an allowed read action.

Environment variables needed for that live test: `APP_URL`, `MASTER_KEY` or
`ENCRYPTION_KEY`, and the Composio key either saved in Platform Owner Console
(database) or set as `COMPOSIO_API_KEY`; optional `COMPOSIO_BASE_URL`.

## Update — 2027-01-01: real start flow tested in the preview

The repaired code ran in the Freebuff preview browser (port 3000) against
the live Lumo database and the live Composio project. `APP_URL` was set to
the preview origin so the callback returns to the preview server.

Performed and observed:

1. Migration `041_individual_user_oauth.sql` applied on server start.
2. The database-saved Composio key (not the read-only environment key)
   passed the permission probe: toolkit listing, auth-config setup and
   connection creation are allowed.
3. Signed in as the workspace owner. Integration Center listed 2645
   integrations including Notion and Slack after the catalog pagination fix.
4. Clicked Connect on Composio Notion with scope "My personal account".
   Lumo created the Composio managed auth config `ac_1UL1LmdaEgAl`, created
   the pending connected-account link `ca_7gSP_FUC3bkV`, stored a pending
   personal row, and redirected the browser to the real Notion login page
   (`https://app.notion.com/login`).
5. Checked the database: the pending row is `personal` with Composio user id
   `user_bc4d4eb0-828d-4874-895d-341168f4b4a3`; the one-time state is unused,
   unexpired and its callback URL is
   `https://<preview-host>/api/integrations/composio/callback`.

Not performed yet:

- Notion consent approval, callback completion, Connected status and the
  account identity display. This needs the user to sign in to their own
  Notion account on the opened page. No third-party password was entered by
  the assistant.
- Member-role test: the live database has no ordinary member account yet.
  Only `demo@example.com` and `amanfikadu7@gmail.com` exist; both are owners.
  Creating a test member needs the user's permission because it changes the
  live database.
- Reconnect, disconnect, preferred account and agent use with a verified real
  Notion account: blocked until consent completes.
