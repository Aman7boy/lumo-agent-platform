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
