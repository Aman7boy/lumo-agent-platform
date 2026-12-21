# Composio Test Report

Date: 2026-12-13.

## Suites run

| Suite | Command | Result |
|---|---|---|
| Existing API regression | `npx tsx tests/api.test.ts` | **163 passed, 0 failed** |
| New Composio suite | `npx tsx tests/composio.test.ts` | **31 passed, 0 failed**, 1 live item not run (see below) |
| Server typecheck | `npx tsc -p tsconfig.json --noEmit` | Pass |
| Client typecheck | `npx tsc -p tsconfig.client.json --noEmit` | Pass |
| Dev server | `node scripts/dev.mjs` (PGlite) | `/api/health` 200 on API and proxy after migration 029 |

## What the Composio suite covers (real API process, isolated PGlite, local mock Composio)

1. **Platform settings** — owner sees `not_configured` before a key exists;
   non-admin gets 403; a wrong key fails verification with 502 and never
   echoes the key; a correct key verifies against the configured backend and
   persists with a masked hint only; status is Connected/Operational only
   after a real probe.
2. **Webhooks** — subscription creation stores the signing secret encrypted;
   a correctly signed delivery is accepted; a wrong-secret delivery is
   rejected (401); a stale timestamp is rejected (401).
3. **Toolkit discovery** — the Gmail toolkit from the catalog is the one the
   (mock) Composio returned; connect-link creation sends the platform key
   server-side with the tenant-derived `user_id`.
4. **Customer connection + isolation** — OAuth callback verifies with
   Composio and marks the connection `connected`; a second tenant cannot see
   the connection nor read its actions (404).
5. **Agent assignment + permissions** — actions carry real risk classes;
   enabling a read action creates a tool that runs without approval; enabling
   a write action creates a tool that requires approval; unknown action
   slugs are rejected (400); tool payloads never contain the platform key.
6. **Revocation** — revoking removes the connection for the tenant and blocks
   further action access (404).
7. **Live probe (real key)** — with `COMPOSIO_API_KEY` present in the
   environment, `GET https://backend.composio.dev/api/v3.1/toolkits?limit=3`
   succeeded (200, toolkits returned). This ran for real in the sandbox.

Bugs found by the suite and fixed:

- Settings cache dropped database settings after 15 s and fell back to the
  environment, breaking console-saved keys (fixed in
  `composio-settings-store.ts`).
- `completeComposioConnection` bound the wrong SQL parameter, leaving
  connections stuck at `pending` (fixed in `integration-center.ts`).

## What could NOT be executed here (needs a human-authorized account)

These are implemented end to end but require a real Google account, which no
sandbox can provide. They are reported as **not run**, not as passed:

1. Customer OAuth authorization in a real browser (Composio hosted flow).
2. Live Gmail action execution ("Find my latest unread email") returning
   real email content.
3. AI model tool-calling against a real Gmail result end to end.
4. Webhook delivery from real Composio to a public HTTPS Lumo URL.
5. Second-tenant live denial against a real connected account (the isolation
   logic itself is covered by test 4 above against the mock).

## Exact remaining steps for the Phase 12 acceptance test

1. In the Composio dashboard, create/confirm a project API key with
   connected-account permission, and enable managed auth for Gmail.
2. Sign in to Lumo as Platform Owner → **System Settings → Integrations →
   Composio** → paste the key → **Test connection** (must say Connected) →
   **Save and verify**.
3. Set `APP_URL` to Lumo's public HTTPS URL and restart, so the OAuth
   callback resolves. Optionally set the Webhook URL to
   `https://<your-domain>/api/integrations/composio/webhook`, enable the
   subscription toggle, and save (status becomes Operational).
4. As a test customer: **Integration Center → Gmail → Connect** (Organization
   workspace), approve with your Google account in Composio's hosted flow.
5. Create an agent → **Tools & knowledge → Tools & Integrations** → select
   the Gmail connection → enable the real search/read actions → save → attach
   the tools to the agent → save the agent.
6. Ask the agent: "Find my latest unread email." It should execute the Gmail
   action on the customer's own connected account and answer with the real
   email subject/sender.
7. Repeat step 4–6 checks from a second workspace: its agent must not see or
   use the first workspace's Gmail connection.
8. Run `npx tsx tests/composio.test.ts` with `COMPOSIO_API_KEY` set to repeat
   the live probe, and keep the console output with this report.

Until steps 1–7 are done by a human with a real Google account, the live
Gmail acceptance test remains **pending**, and no claim of a completed live
customer execution is made.
