# Lumo Telegram + Neon Live Configuration Report

Date: 2026-12-21
Production URL: `https://agents.creovatehq.com`
Branch: `freebuff/015a5b790c2d6b2550c48f66`
Latest commit: `ce6ec01` (Add secure Telegram configuration for token and webhook secret)

**Status: configuration path is deployed and ready. The bot is NOT yet operational.**
No Bot Token or Webhook Secret was entered. No Telegram update has passed through
the live webhook, reached Neon and received an agent reply yet. All Telegram Bot
API checks in this report are **mocked tests** unless a line says "live".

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

- Real Bot Token and Webhook Secret are not entered yet. This is the only blocker for live webhook registration and the end-to-end Telegram test.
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
