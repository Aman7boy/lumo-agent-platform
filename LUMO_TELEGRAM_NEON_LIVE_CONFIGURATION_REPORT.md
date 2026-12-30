# Lumo Telegram + Neon Live Configuration Report

Date: 2026-12-21
Production URL: `https://agents.creovatehq.com`
Branch: `freebuff/015a5b790c2d6b2550c48f66`
Latest commit: `ce6ec01` (Add secure Telegram configuration for token and webhook secret)

**Status: configuration path is deployed and ready. The bot is NOT yet operational.**
No active bot row exists in `telegram_bots`. The Bot Token and Webhook Secret were
saved in the old **Service configuration -> Telegram** page (`service_providers`),
not in **Integrations -> Telegram -> Configuration**. That old page does not verify
the bot and does not register a webhook. No Telegram update has passed through the
live webhook, reached Neon and received an agent reply yet. All Telegram Bot API
checks in this report are **mocked tests** unless a line says "live".

## 0. Credential save check (live, 2026-12-21 22:54 UTC)

Checked directly against production Neon and the live site:

| Check | Result |
|---|---|
| `telegram_bots` rows (all statuses) | **0 rows** — no bot row exists |
| `telegram_webhook_events` rows | **0 rows** — no update received |
| `telegram_activity_logs` rows | **0 rows** |
| `telegram_user_links` / link tokens / menus | 0 rows |
| Where the credentials were saved | `service_providers` row `f717b954-8353-4d15-a8ea-9877819ec6ef`, category `telegram`, name "lumo telegram bot", `org_id = NULL`, `is_active = false`, updated 22:54:18 UTC. Hints only: `botToken = ••••••••DWco`, `webhookSecret = ••••••••62ee`. No plaintext value was read or logged. |
| Audit trail | `configuration.provider_created` for that service provider at 22:54:18 UTC |
| Legacy Telegram deployments (`deployments.channel = 'telegram'`) | 0 rows |
| Live `/api/health` | HTTP 200, `status: ok`, `database: ok` |
| Live webhook route without secret | `POST /api/public/telegram-center/<id>` -> HTTP 403 (correct) |
| Hostinger process console log | Not reachable from the sandbox; database runtime logs (`telegram_webhook_events`, `telegram_activity_logs`) are empty |

Why the flow cannot start yet:

1. The old Service configuration page stores credentials only in `service_providers`. It does not call `getMe`, does not create a `telegram_bots` row and does not call `setWebhook`.
2. In the active workspace (`YKM school`, `ykm-school-jsy8`, org `d1820ea9-2315-40b2-96d4-ea3cf45e4b28`) there are **0 agents**. The only agent belongs to the old suspended workspace. **Integrations -> Telegram -> Connect a bot** requires an agent, so it cannot submit until an agent exists.

Next steps for the owner:

1. In the active workspace, create an agent (Agents -> New agent) if none exists. The active workspace has 0 agents at 23:10 UTC; the only existing agent (`Preview Delivery Agent`) is in the old suspended workspace and is not listed.
2. Open **Integrations -> Telegram** (`/app/integrations/telegram`) -> **Connect a bot** -> choose the agent -> paste the Bot Token -> **Connect bot**. Lumo verifies it with `getMe` and registers the webhook.
3. Open the **Configuration** tab -> paste the Webhook Secret -> **Save configuration**. Lumo re-registers the webhook with that secret.
4. Confirm **Webhook status = registered**, check the bot identity and run **Test connection**.
5. Send `/start` to the bot in Telegram. Then re-check `telegram_webhook_events`, `last_success_at` and the activity log.

### 0.1 Old Telegram row removed (live, 2026-12-21 23:09 UTC)

On request, the old platform row was removed from `service_providers`: id `f717b954-8353-4d15-a8ea-9877819ec6ef`, name `lumo telegram bot`, `category = 'telegram'`, `org_id = NULL`. Before the delete it had `is_enabled = true`, `is_active = false`. The delete removed its encrypted copy of the Bot Token and Webhook Secret and wrote the audit event `configuration.provider_deleted` (`resource_id = f717b954-8353-4d15-a8ea-9877819ec6ef`, actor `amanfikadu7@gmail.com`, metadata `source: manual cleanup`).

Verified after the delete: `SELECT ... FROM service_providers WHERE category = 'telegram'` returns **0 rows**. The live bot row in `telegram_bots` was not touched (still 0 rows; no bot connected yet). Nothing in **Integrations -> Telegram** was changed.

### 0.2 Connect bot agent selector fix (2026-12-21)

The **Connect a bot** modal showed an empty `Choose an agent` dropdown because the active workspace had **0 agents**. `GET /api/agents` returns only agents in the active workspace (`listAgents(orgId)`), and the only agent in Neon (`Preview Delivery Agent`) belongs to the old suspended workspace, so it cannot be selected.

UI fix in `src/pages/telegram-center.tsx`:

- The Agents list is refetched each time the **Connect a bot** modal opens.
- While loading, the field shows `Loading agents…`.
- When the workspace has no agents, the modal shows: "This workspace has no agents yet. Create an agent first, then come back and connect the bot." with a **Create an agent** link to `/app/agents/new`.
- The **Connect bot** button is disabled until at least one agent is selectable.
- If the agents request fails, the modal shows the error with a **Retry** button.
- Typecheck and build pass. The fix is in the rebuilt artifact `artifacts/lumo-agent-platform.zip` (and `artifacts/lumo-hostinger.tar.gz`). Live deployment is still needed before the site shows it.

Do not create a test agent or copy the old agent across workspaces automatically. Create the agent in the active workspace, then reconnect.

### 0.3 Neon Function template added (2026-12-24)

On request, added Neon's official Telegram bot function template:

- Command: `npx neon@latest functions new telegram-bot -y` (Neon CLI 9.23.0).
- Files: `functions/telegrambot/index.ts`. `neon.ts` now declares `functions.telegrambot` and `aiGateway: true`. `.env.example` lists `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` (names only, no values).
- Linked Neon project: `fragrant-bird-52640068`, branch `production`, region `aws-eu-central-1` (Frankfurt, supported for Functions).
- The function uses the existing Lumo Neon database and creates its own `telegram_messages` table on the first `GET` request.
- This function is **separate** from the Lumo Telegram Center webhook `/api/public/telegram-center/:botId`. It answers with a model through Neon AI Gateway and does not call Lumo agents. A Telegram bot can have only one webhook, so the Neon Function URL and the Lumo URL cannot both receive updates for the same bot.
- Status: **DEPLOYED** to branch `production` (deployment ID 1, runtime `nodejs24`, 2048 MiB) on 2026-12-24.

#### Deploy log (live, 2026-12-24)

| Step | Result |
|---|---|
| Secret input | `TELEGRAM_BOT_TOKEN` (length 46) and `TELEGRAM_WEBHOOK_SECRET` (length 64, valid characters) read from `.env.local`; values not printed or stored in this report |
| `npx neon@latest config add ai-gateway` | `neon.ts already has the requested configuration; nothing to change.` |
| `npx neon@latest deploy --env .env.local` | Applied to branch `production` (`br-lucky-union-bhpyk22z`): added function `telegrambot`, set env `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`. Build completed. |
| Function URL | `https://br-lucky-union-bhpyk22z-telegrambot.compute.c-10.eu-central-1.aws.neon.tech/` |
| `npx neon@latest functions get telegrambot` | Slug `telegrambot`, name `Telegram AI chat bot`, deployment ID 1, status `completed`, created 2026-12-24T16:19:22Z |
| `GET` function URL | HTTP 200 `{"ok":true,"message":"Webhook set"}` |
| Telegram `getMe` | `ok: true`, username `Lumo_ai_agent_bot` |
| Telegram `getWebhookInfo` | URL is the Neon Function URL; pending updates 0; no last error |
| Neon table `telegram_messages` | Created by the `GET` request; 0 rows |
| `POST` without secret / wrong secret | HTTP 401 (correct) |
| Deploy warning | `AI Gateway is enabled, but no models are available to this account until it has AI Gateway credits.` Add a card and buy credits at the Neon Billing page before text replies can work. |
| Live message test | **Not done**. Send `/start` and a text message to `@Lumo_ai_agent_bot` in Telegram, then check `telegram_messages` rows and the reply. |

- The Neon Function URL is now the registered webhook for `@Lumo_ai_agent_bot`. It replaces any earlier webhook for this bot, including the Lumo Telegram Center URL. The Lumo `telegram_bots` table is still empty (0 rows).
- Deploy pulled 11 Neon variables into the local `.env` file (Postgres, branch, function host suffix, object storage, AI Gateway token and base URL). `.env` and `.env.local` are not committed.

### 0.4 Neon Function removed; Lumo webhook pending (live, 2026-12-24)

On request, the Neon Function webhook was removed and the standalone function was deleted:

| Step | Result |
|---|---|
| Telegram `deleteWebhook` (`drop_pending_updates: false`) | `ok: true`, "Webhook was deleted" |
| Telegram `getWebhookInfo` after delete | URL empty, pending updates 0, no last error |
| `npx neon@latest functions delete telegrambot --yes` | `Function telegrambot deleted from branch br-lucky-union-bhpyk22z` |
| `npx neon@latest functions list` | `No functions found on this branch.` |
| Local cleanup | `functions/telegrambot/` removed; `functions.telegrambot` and `aiGateway` removed from `neon.ts`; `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` removed from `.env.example`; template dependencies `@neon/ai-sdk-provider`, `@neon/functions`, `ai` uninstalled. `npm run typecheck` passes. |
| `telegram_messages` table | Still in Neon (0 rows). Not used by Lumo. |

**Lumo Telegram Center webhook is not set yet.** The URL is `https://agents.creovatehq.com/api/public/telegram-center/<botId>`, where `<botId>` is the Lumo UUID of a row in `telegram_bots`. That table is still empty (0 rows). The active workspace `YKM school` (`slug ykm-school-jsy8`) has 0 agents, so **Integrations -> Telegram -> Connect a bot** cannot submit until an agent exists there.

To point Telegram at Lumo:

1. Create an agent in the active workspace (Agents -> New agent).
2. Open **Integrations -> Telegram** (`/app/integrations/telegram`) -> **Connect a bot** -> choose the agent -> paste the Bot Token -> **Connect bot**. Lumo verifies the token with `getMe`, creates the `telegram_bots` row and calls `setWebhook` with `https://agents.creovatehq.com/api/public/telegram-center/<botId>` and a new Lumo webhook secret.
3. Check **Webhook status = registered**, then send `/start` in Telegram.

The `TELEGRAM_WEBHOOK_SECRET` in `.env.local` was only for the Neon Function. Lumo generates and stores its own webhook secret when the bot is connected.

## 1. Actual webhook route

```
POST https://agents.creovatehq.com/api/public/telegram-center/:botId
```

- Route file: `server/routes/public.ts` -> `publicRouter.post('/telegram-center/:botId')`.
- The `:botId` is the Lumo UUID of the bot row in `telegram_bots`, not the Telegram bot id.
- The old delivery webhook `/api/public/telegram/:deploymentId` is a different route and is not used by this configuration.
- `/api/webhooks/telegram` does not exist.

The webhook URL is built as `${APP_URL}/api/public/telegram-center/${botId}`. `APP_URL` on production is `https://agents.creovatehq.com`.

## 2. Configuration fields

Added to **Integrations -> Telegram -> Configuration** (`src/pages/telegram-center.tsx`), backed by existing `telegram_bots` encryption columns.

| Field | Stored as | Visible in API | Notes |
|---|---|---|---|
| Telegram Bot Token | `telegram_bots.token_enc` (AES-256-GCM) + `token_hint` | Masked hint only | Verified with `getMe` before save. Identity must match the existing bot. |
| Telegram Webhook Secret | `telegram_bots.webhook_secret_enc` (AES-256-GCM) + `webhook_secret_hint` | Masked hint only | Validated: 1-256 chars, only `A-Z a-z 0-9 _ -`. Re-registers webhook only when this value changes. |
| Telegram Webhook URL | `telegram_bots.webhook_url_override` + last registered `webhook_url` | Read-only display | Optional HTTPS URL. Empty means the automatic Lumo endpoint. |
| Telegram Bot Mode | `telegram_bots.mode` (`organization` / `platform`) | Read-only badge | Set at connect time; a workspace cannot promote its bot. |
| Telegram Enabled | `telegram_bots.status` (`active` / `paused`) | Yes | Disabled bot still keeps its webhook registration and ignores updates. |
| Webhook Status | `telegram_bots.webhook_status` (`pending` / `registered` / `failed`) | Yes | Updated from the real `getWebhookInfo` result. |
| Bot Identity | `telegram_bot_id`, `username`, `display_name` | Yes | Read from `getMe`. |
| Last Successful Webhook | `telegram_bots.last_success_at` | Yes | Set when a claimed webhook update finishes processing. |
| Last Error | `telegram_bots.last_error` | Yes | Webhook or processing error text. |

API endpoints:

- Workspace: `Get /api/telegram/bots/:id`, `PUT /api/telegram/bots/:id/config` (permission `deployment.write`).
- Platform owner: `GET|POST|DELETE /api/admin/telegram/platform-bot`, `POST /api/admin/telegram/platform-bot/test`.

No secret value is returned by these endpoints. Tests assert the response does not contain the token or the webhook secret.

The page **Service configuration -> Telegram bots** (`/app/configuration?category=telegram`) is a separate credential store for the older delivery channel. It does not register this webhook. Do not enter the token there for this flow.

## 3. Migration and Neon connection

Migration added: `server/db/migrations/038_telegram_config_settings.sql`.

- Adds `webhook_secret_hint`, `webhook_url_override`, `last_success_at` to `telegram_bots`.
- No new table was created; existing configuration tables and encryption were reused.
- Applied automatically at production start. Verified in Neon `schema_migrations`: `037_telegram_platform.sql`, `038_telegram_config_settings.sql`.
- New columns verified present via `information_schema.columns`: `last_success_at`, `webhook_secret_hint`, `webhook_url_override`.
- Active bots in production Neon right now: **0** (no credentials entered yet).

Neon checks performed from the sandbox against the database in `.env`:

| Check | Result |
|---|---|
| Backend connection to Neon | PASS — connected to database `neondb` as `neondb_owner`, PostgreSQL 18.7 |
| Live `/api/health` | PASS — HTTP 200, `status: ok`, `database: ok` |
| Live `/api/health/ready` | PASS — HTTP 200 (checked after previous deploy; health rechecked now) |
| Live deployment of `ce6ec01` | PASS — hPanel deployment `2026-12-21 16:47:34` status Completed |
| Live bundle contains the Configuration tab | PASS — `index-CIbDPpxh.js` contains "Telegram configuration", "Webhook secret", "Save configuration", "Last successful webhook" |
| `DATABASE_URL` exposed to browser | NO — server-only environment variable |
| Separate Telegram database | NO — existing Lumo Neon database |

## 4. Database tables used

Existing tables in the same Lumo Neon database (org-scoped where the row belongs to a workspace):

- `telegram_bots` — bot config, encrypted token and webhook secret, status, webhook URL, last error, last success.
- `telegram_account_link_tokens` — one-time hashed link tokens.
- `telegram_user_links` — Telegram user id -> Lumo user id, with `org_id` and optional `agent_id`.
- `telegram_menus` / `telegram_menu_versions` — dynamic per-bot and per-agent menus.
- `telegram_skill_settings` — per-bot/per-agent skill overrides.
- `telegram_access_policies` — public access, rate limit, group policy.
- `telegram_groups` — group allow/block list.
- `telegram_webhook_events` — update dedupe on `(bot_id, update_id)`, attempts, stored payload only while a failed event waits for retry.
- `telegram_activity_logs` — workspace-scoped activity.
- `telegram_approval_decisions` — one approval decision per execution.
- `telegram_notification_preferences` — per-user notification settings.
- `telegram_attachments` / `telegram_update_receipts` — older Telegram support tables retained.
- `conversations` / `messages` / `executions` — the existing Lumo agent runtime records for Telegram turns.

Row level security stays enabled on the tenant tables. Platform bot rows use `org_id = NULL` and are not reachable through workspace routes (covered by tests).

## 5. Bot identity verification

- Live result: **NOT RUN** — no real Bot Token entered.
- Mocked result: PASS. `connectBot` and `updateBotConfiguration` call `getMe` and reject an invalid token or a token that belongs to a different bot id.
- The response never includes the token; only `tokenHint` starts with `••`.

## 6. Webhook registration result

- Live result: **NOT RUN** — no real Bot Token entered, so `setWebhook` / `getWebhookInfo` were not called against `api.telegram.org`.
- Mocked result: PASS (136 checks in `tests/telegram-center.test.ts`):
  - `setWebhook` is called with the configured secret and allowed updates.
  - `getWebhookInfo` is read back and the URL must match before status becomes `registered`.
  - Changing the webhook secret re-registers the webhook with the new secret and URL.
  - Changing only the enabled flag does not call `setWebhook` again.
  - No repeated delete/recreate calls.
  - `deleteWebhook` is used on disconnect (existing test).

## 7. Webhook security validation

Verified in code and mocked tests:

| Requirement | Status |
|---|---|
| Header `X-Telegram-Bot-Api-Secret-Token` is required | PASS — missing header returns 403 `webhook_secret_missing` |
| Secret compared in constant time | PASS — `timingSafeEqualString` |
| Wrong secret rejected | PASS — 403 `webhook_secret_invalid`, no update claimed |
| Old secret rejected after change | PASS — new test |
| Secret length/character validation | PASS — 1-256 chars, `A-Z a-z 0-9 _ -`; invalid value rejected in new test |
| Malformed update rejected safely | PASS — update must be an object with a non-negative integer `update_id`; 400 otherwise (new test) |
| Update deduplication | PASS — unique `(bot_id, update_id)`, duplicate returns `duplicate: true` without processing |
| Secret values not logged | PASS by code inspection — errors contain only generic text |
| Non-HTTPS webhook URL rejected | PASS — new test |

Live route check (previous deployment): `POST /api/public/telegram-center/x` returns 403 `webhook_secret_missing` before any database work, as designed.

## 8. Message processing results

- Live result: **NOT RUN** — no real Telegram update has arrived.
- Mocked results (local PGlite + local mock Telegram API):
  - Text messages, commands, callback queries, documents and images are parsed and answered.
  - Unlinked users receive linking instructions only.
  - Linked users resolve role, workspace and agent from the database.
  - The same update id is not processed twice.
  - Failed events are retried from stored payload with a capped attempt count; payload is cleared after success.
  - Rate limiting, group policy and menu callbacks are enforced.
- Not tested live: voice, audio, video and real file downloads from Telegram.

## 9. Account linking results

- Live result: **NOT RUN**.
- Mocked results: PASS — one-time token is hashed, expires in 10 minutes, can be consumed once, binds numeric Telegram user id to the real Lumo user, and works for both workspace bots and the platform-managed bot (org and agent come from the token).

## 10. Agent execution results

- Live result: **NOT RUN**.
- Existing agent runtime is reused (`runAgentTurn`), with the same permissions, tool approvals and execution records as the web app. Mocked tests cover permission denial, menu actions, agent turn invocation, approval resume and document extraction.
- No live tool execution through Telegram was tested.

## 11. Live test checklist (after credentials are entered)

Must be done by the account owner in Telegram, then verified here:

1. Connect the bot and save the real Bot Token + generated Webhook Secret.
2. Confirm bot identity and webhook status in **Integrations -> Telegram -> Configuration**.
3. Send `/start` from Telegram and confirm the webhook event row is `processed` in Neon.
4. Create a one-time link in **Linked users**, open the deep link, confirm `telegram_user_links` row.
5. Select an agent, send a natural-language message, confirm reply and agent execution row.
6. Execute one permitted tool and confirm the real result.
7. Test one approval request.
8. Test an unauthorized Telegram user (should get no access and no tool execution).
9. Send the same update twice / retry and confirm duplicate protection.

## 12. Remaining blockers

- Real credentials are saved only in the old `service_providers` telegram row. No `telegram_bots` row exists, so no live webhook registration has happened yet. See section 0 for the exact next steps.
- The active workspace has 0 agents. Connect a bot needs an agent first.
- For voice messages: a real STT provider must be configured (existing Service configuration -> STT).
- For OCR on photos/documents: OCR provider or local Tesseract must be configured (existing setup).
- For agent tool execution: the agent must have its AI provider and tools enabled in the workspace.
- No live Telegram API call has been made. Do not treat this bot as operational until step 11 succeeds.

## 13. Test commands and results (mocked only)

| Command | Result |
|---|---|
| `npm run typecheck` | PASS |
| `npx tsx tests/telegram-center.test.ts` | PASS — 136 passed, 0 failed |
| `npx tsx tests/telegram-menu.test.ts` | PASS — 18 passed, 0 failed |
| `npm run build` | PASS (existing chunk-size warning only) |

These use a local mock of `api.telegram.org` and an isolated PGlite database. They do not prove a live Telegram connection.

## 14. 2026-12-24 fixes (code, tests and live Telegram state)

### 14.1 Public agent link CSRF error (fixed in code)

Cause: `server/middleware/auth.ts` applied session CSRF, org, email and suspension checks to `/api/public/*` when the browser already had a Lumo session cookie. The public chat page sent no CSRF header for public paths, so the request failed with `csrf_failed`.

Fix:
- `server/middleware/auth.ts`: `/api/public` and `/api/public/*` skip session CSRF, org resolution, email-verification and suspension checks.
- `src/lib/api.ts`: public paths no longer send `x-org-id` or `x-csrf-token` and do not run CSRF recovery.
- Private API routes still reject a missing CSRF token.

Evidence (local, PGlite server): signed-in POST to `/api/public/agents/unknown-key/chat` without a CSRF header returned **404** `This agent link is not available` (not `csrf_failed`); POST to `/api/configuration/providers` without a CSRF header still returned **403** `csrf_failed`.

### 14.2 Tools and Google integration save in Agent Builder (fixed in code)

Cause: **Tools & Integrations** requested `/integrations/connections/:id/actions` for every connection, but that endpoint only serves Composio connections. Native Google connections returned "This connection is not a Composio toolkit", so tools could not be saved.

Fix in `src/pages/agent-builder.tsx`:
- Composio-only queries run only for connections whose provider is `composio`.
- A native connection (Google Workspace, Drive, Calendar, etc.) now shows an explanation and an **Attach all <integration> tools (N)** button that adds all enabled tools for that integration to the agent draft.

### 14.3 Voice provider form (fixed in code)

`src/pages/providers.tsx` VoicePage now:
- defaults to the `tts` configuration tab;
- has an **Edit** action for provider name, endpoint, API key (blank keeps the saved key) and enabled state;
- has a **Voices (N)** modal to list, add and remove voice ids, with common voice suggestions for ElevenLabs, OpenAI, Azure, PlayHT, Cartesia and Deepgram. A provider can be tested only after at least one voice id is added.

### 14.4 Integration Center / Composio (fixed in code, live check pending deploy)

- `server/index.ts`: primes saved Composio settings at startup and sets `dns.setDefaultResultOrder('ipv4first')` for outbound provider calls.
- `server/lib/composio.ts`: fetch failures now include the underlying cause; `probeComposioAccess` loads saved settings from the database first.
- `server/services/integration-center.ts`: live Composio toolkits now replace stale static `composio_*` catalog rows with the same id instead of being hidden by them.
- `server/routes/integrations.ts` and `src/pages/integrations.tsx`: return and show Composio reachability (`ok`, `message`) with a warning banner when the key is saved but the host cannot reach Composio.

Live Hostinger still returned `composio: "error: fetch failed"` in `/api/health/detail` before this deploy. The sandbox reaches the Composio v3.1 API with the saved key. Whether the startup prime and IPv4-first change fix Hostinger's fetch failure is **not verified** until the artifact is deployed and `/api/integrations` is checked again.

### 14.5 Telegram bot connected (live, 2026-12-24 18:13 UTC)

Connected with Lumo's own `connectBot` service, using the token already stored in `.env.local` (not printed).

| Check | Result |
|---|---|
| Telegram `getMe` | `@Lumo_ai_agent_bot` |
| `telegram_bots` row | id `72a40330-85ac-495b-b35a-0a7996035201`, org `d1820ea9-2315-40b2-96d4-ea3cf45e4b28` (YKM school), agent `172909ee-4049-4d55-a0bd-c9c74c983e33` (Ema), status `active`, webhook `registered`, no last error |
| Stored webhook URL | `https://agents.creovatehq.com/api/public/telegram-center/72a40330-85ac-495b-b35a-0a7996035201` |
| Telegram `getWebhookInfo` | URL matches, `pending_update_count = 0`, no last error |
| Activity log | `bot.connected` (ok), `webhook.register` (ok) |
| Live webhook route without secret | HTTP 403 `webhook_secret_missing` (route exists and rejects unsigned calls) |

Not yet verified: a real inbound Telegram message from a user's Telegram account reaching the live webhook, getting an agent reply, and writing `telegram_webhook_events`. The live server is still running the earlier build until the new artifact is uploaded.

### 14.6 Blocker found: AI provider row cannot be used (live DB)

The only AI provider row (`ai_providers.id = ca5ead1a-ab34-4d95-95e4-0726ea65c0f2`, name `ai-agent-builder`, org-wide) has:
- `base_url = https://z.ai/manage-apikey/apikey-list` (a browser page, not an OpenAI-compatible API endpoint);
- an `api_key_enc` value that fails authentication with the current `MASTER_KEY` (hint `••••••••qz0Z`).

So even after the CSRF fix is deployed, chat will fail at the model call until the owner opens the AI provider settings and saves a fresh key with the correct z.ai API base URL (for example `https://api.z.ai/api/paas/v4`) and model. The old key was not changed.

### 14.7 Checks run

| Check | Result |
|---|---|
| `npm run typecheck` | PASS |
| `env -u MASTER_KEY ... npm run test:api` | PASS — 163 passed, 0 failed |
| `env -u MASTER_KEY ... npm run test:configuration` | 77 passed, 4 failed — only the 4 Playwright browser tests, because no browser binary is installed in this VM |
| `npx tsx tests/telegram-center.test.ts` | PASS — 136 passed, 0 failed |
| Signed-in public chat POST without CSRF header | 404 not available (no `csrf_failed`) |
| Private POST without CSRF header | 403 `csrf_failed` (still enforced) |
| Telegram `getWebhookInfo`, `getMe`, DB `telegram_bots` | PASS as listed in 14.5 |
| `npm run package:hostinger` | PASS — `artifacts/lumo-hostinger.tar.gz` (includes new client bundle `index-BAG138Ci.js`) |

The Hostinger integration is read-only; upload and restart are manual (see `deploy/HOSTINGER.md`). The new artifact has not been uploaded by the assistant.

## 15. Follow-up fixes (2026-12-26, after the owner re-entered the AI provider)

### 15.1 Live state found

- `ai_providers` now has two platform rows named `ai-agent-builder`:
  - `ca5ead1a-...` (old, kind `openai`, base URL `https://z.ai/manage-apikey/apikey-list`): its key still fails decryption, and both agents (`Ema`, `Preview Delivery Agent`) still point to this row.
  - `074e2a53-...` (new, kind `ollama`, base URL `https://z.ai/manage-apikey/apikey`): the key decrypts, but z.ai rejects it with HTTP 401 on `https://api.z.ai/api/paas/v4` and `https://api.z.ai/api/coding/paas/v4` (models and chat). The base URL is a dashboard page, not an API address. Its "tested ok" badge was a false positive.
- `agents.ai_model` for Ema is the literal string `z.ai`, which is not a model id.
- Live public chat still returns `Stored credentials for ai-agent-builder could not be decrypted`.
- Telegram integration credential for org `d1820ea9-...` was `unconfigured` although the bot is active.

### 15.2 Fixed

- `server/services/ai/openai.ts`: `listModels`/`test` now fail when the endpoint returns HTML (non-JSON) or lists zero models, so a wrong base URL cannot show a green "verified" badge.
- `server/services/telegram-center.ts`: connecting a bot now writes/updates the Telegram `integration_credentials` row with status `connected`, bot token, and `@username` label; disconnecting reverts it to `unconfigured` when no active bot remains.
- Live DB: integration credential `055ed90b-...` updated to `connected`, label `@Lumo_ai_agent_bot`.
- `src/pages/admin.tsx`: Admin → Providers now has an **Edit** action (`PATCH /api/admin/providers/:id`) so a platform provider can be corrected in place instead of creating a duplicate.

### 15.3 Checks

| Check | Result |
|---|---|
| `npm run typecheck` | PASS |
| `npx tsx tests/ai-providers.test.ts` | PASS — 21 passed, 0 failed |
| `npx tsx tests/telegram-center.test.ts` | PASS — 136 passed, 0 failed |
| `npm run package:hostinger` | PASS — new `artifacts/lumo-hostinger.tar.gz` (sha256 `fe337e3e6ea19f11f28f3e4ed2c951ce6535ba7f0f698137a6630e03cc0a28c7`), bundle `index-DhgHpN1t.js` |

### 15.4 Still needs action from the owner

A working z.ai key is required. The current key is rejected by z.ai (401). After adding a valid key, the provider base URL must be `https://api.z.ai/api/paas/v4`, kind OpenAI-compatible, and Ema's model must be a real model id such as `glm-4.6`.

## 16. Provider kind can now be edited (2026-12-28)

### 16.1 What changed

- `server/services/providers.ts`: `updateProvider` now accepts `kind`. It checks the value against the five supported kinds. If the final kind is `openai_compatible`, a base URL must be present. A kind change is written to the audit log with the old and new kind.
- `PATCH /api/providers/:id` and `PATCH /api/admin/providers/:id` now pass `kind` through to the service.
- `src/pages/providers.tsx`: the Edit provider modal has a new "Provider kind" select: OpenAI, Custom endpoint (OpenAI-compatible API), Anthropic Messages API, Google Gemini API, Ollama API. The API endpoint field is required when the kind is OpenAI-compatible. The Add custom provider form still offers all five kinds.
- `src/pages/admin.tsx`: the platform provider Kind select now labels `openai_compatible` as "Custom endpoint (OpenAI-compatible API)".
- `server/services/voice.ts` + `src/pages/providers.tsx`: the voice provider type is now editable (including Custom endpoint). If the type changes and the endpoint field is empty, the new type's default URL is used. A custom voice provider still requires a base URL.

### 16.2 Checks

| Check | Result |
| --- | --- |
| `npm run typecheck` | PASS |
| `npx tsx tests/ai-providers.test.ts` | PASS — 21 passed, 0 failed |
| `npx tsx tests/api.test.ts` (with shell `MASTER_KEY` unset) | PASS — 163 passed, 0 failed |
| `npm run package:hostinger` | PASS — new `artifacts/lumo-hostinger.tar.gz` (sha256 `1dff211e4c6df3573106de589a42f60aa61e0362a479303b5c361bdc90fbbf97`), client bundle `index-BHSza3G4.js` |

Note: `tests/api.test.ts` fails in this workspace when the shell `MASTER_KEY` (48 bytes) overrides the 32-byte key in `.env`; it passes with `env -u MASTER_KEY -u ENCRYPTION_KEY`.

### 16.3 Owner next steps

1. Upload and extract the new `artifacts/lumo-hostinger.tar.gz`, then restart the app.
2. Admin → Providers → Edit on the z.ai row. Set Kind to "Custom endpoint (OpenAI-compatible API)", Base URL to `https://api.z.ai/api/paas/v4`, enter a valid API key, save, then Test connection.
3. Set Ema's provider to that row and its model to a real model id such as `glm-4.6`.

## 17. Integration Center Composio login fix (2026-12-28)

### 17.1 Cause

The marketplace listed every Composio toolkit as "Available" and enabled Connect, even when the Composio project had no auth config for that app. "Amelia" (toolkit `amelia`) uses `S2S_OAUTH2` (server-to-server OAuth with its own host, client ID and client secret). It has no Composio-managed login and cannot use a Gmail/Google sign-in. Live Composio probe showed enabled auth configs only for: gmail, googledrive, googlecalendar, googlesheets, googledocs, googlephotos, one_drive, outlook, whatsapp, elevenlabs, posthog.

### 17.2 What changed

The Integration Center keeps the same app list. No app is hidden or removed.

- `server/lib/composio.ts`: `findAuthConfig` now finds any enabled config (managed or custom, not only managed). Added `createManagedAuthConfig` (POST `/auth_configs` with `use_composio_managed_auth`), `createCustomAuthConfig` (POST `/auth_configs` with `use_custom_auth` and a scheme), and `getToolkit` (reads auth schemes, managed schemes and per-scheme required fields from `auth_config_details`). Toolkit list mapping also reads `auth_config_details` as a fallback.
- `server/services/integration-center.ts`: the catalog is unchanged. `beginComposioConnect` now sets up a missing login on Connect:
  - App supports Composio-managed OAuth2 → create a managed auth config automatically.
  - App supports only custom OAuth (for example Amelia with `S2S_OAUTH2`) and needs no credentials to create the config → create a custom auth config for that scheme, then open the Composio hosted Connect Link. That page asks the user for the app's own sign-in details (for Amelia: host, OAuth Client ID, OAuth Client Secret). These come from the app's admin, not from a Google/Gmail account.
- `tests/composio.test.ts`: mock Composio adds `airtable` (OAuth2 managed, no config) and `amelia` (S2S_OAUTH2, no config), handles toolkit detail and auth config POST. New checks: both apps stay in the catalog; OAuth2 app auto-setup creates a managed config; Amelia start creates a custom S2S_OAUTH2 config and returns a redirect URL.

### 17.3 Checks

| Check | Result |
| --- | --- |
| `npm run typecheck` | PASS |
| `npx tsx tests/composio.test.ts` (MASTER_KEY unset) | PASS |
| Live Composio read probe | 11 enabled auth configs; amelia has no managed schemes and one `S2S_OAUTH2` scheme that asks for host, client ID and client secret on connect |
| `npm run package:hostinger` | PASS (artifact details in section 18) |

Not checked: live browser click on Connect, live Gmail sign-in and live Amelia form submission (need the new build live and a signed-in user). The live Composio project was not changed; configs are created on Connect.

### 17.4 Owner next steps

1. Upload and extract the newest `artifacts/lumo-hostinger.tar.gz`, then restart the app.
2. Integration Center → Connect on Gmail, Google Drive or Google Calendar to sign in with the Gmail account.
3. Connect on Amelia or another OAuth app without a saved login. The server creates the missing auth config and opens the Composio sign-in page. For Amelia, enter the Amelia host, OAuth Client ID and OAuth Client Secret from that Amelia deployment.

## 18. Integration Center OAuth-only fix (2026-12-28)

Follow-up to section 17: the owner asked to keep the Integration Center app list unchanged and fix only the OAuth start error.

- Reverted the catalog filter and stale-row removal in `getCatalog`; every app is listed again exactly as before (Amelia included).
- `beginComposioConnect` now handles a missing auth config for both OAuth cases:
  - Managed OAuth2 (`composio_managed_auth_schemes` has `OAUTH2`): creates a Composio-managed auth config.
  - Custom-only OAuth with no required setup fields (`S2S_OAUTH2` such as Amelia): creates a custom auth config for that scheme, then opens the Composio hosted Connect Link, which asks the user for the app sign-in details (Amelia host, OAuth Client ID, OAuth Client Secret).
- `server/lib/composio.ts`: added `createCustomAuthConfig`; `getToolkit` now returns `managedSchemes` and per-scheme `createRequired`/`initRequired`; `mapAuthConfig` also reads `authScheme`/`scheme`. Removed unused `listAuthConfigs`.
- `tests/composio.test.ts`: checks updated to assert both apps remain in the catalog, managed OAuth2 setup works, and Amelia creates a custom `S2S_OAUTH2` auth config and returns a redirect URL.

| Check | Result |
| --- | --- |
| `npm run typecheck` | PASS |
| `npx tsx tests/composio.test.ts` (MASTER_KEY unset) | PASS — 37 passed, 0 failed (1 live item not run) |
| Live Composio read probe | `amelia`: no managed schemes, `S2S_OAUTH2` config creation needs no fields, connect form asks for host/client ID/client secret; `gmail`/`airtable`: managed `OAUTH2` |
| `npm run package:hostinger` | PASS — `artifacts/lumo-hostinger.tar.gz` (5,752,127 bytes, sha256 `b766a06e3de24585a183d4ac23e2b53d6927fa94f7ba732c0abbc21459ca2b94`), client bundle `index-BHSza3G4.js` |
| `artifacts/lumo-hostinger.txt` (ZIP renamed `.txt`) | refreshed, 5,820,354 bytes |

Not checked: live browser click on Connect, live Gmail sign-in and live Amelia form submission (need the new build live and a signed-in user). No auth config was created in the live Composio project from this workspace; configs are created when the user clicks Connect.
