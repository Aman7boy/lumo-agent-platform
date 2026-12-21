# LUMO Telegram Agent Platform — Implementation Report

Date: 2026-12-21
Scope: Upgrade of Lumo's Telegram integration to a multi-tenant agent communication and control platform.

## 1. Architecture

The existing Telegram Integration Center was extended, not replaced. The existing webhook path, approval engine, tool engine, document intelligence (OCR) service, STT provider layer, agent runtime and audit logging are reused.

```
Telegram user
  -> Telegram Bot API
  -> POST /api/public/telegram-center/:botId   (webhook gateway, secret header checked)
  -> receiveWebhook() in server/services/telegram-center.ts
       - verify X-Telegram-Bot-Api-Secret-Token against the bot row
       - deduplicate on (bot_id, update_id) in telegram_webhook_events
       - persist payload only while a failed event waits for a retry
  -> resolveIdentity(bot, chat, from)
       - numeric Telegram user id + active telegram_user_links row
       - link gives organization, Lumo user, role, optional agent and language
       - platform bot: org/agent come from the one-time link token
       - workspace status is checked on every update
  -> menu / command / callback / media router
       - permission check with the workspace role (actionAllowed)
       - skills resolved from built-in Telegram actions + agent enabled tools
  -> Lumo Agent Runtime (runAgentTurn) or tool engine (executeTool)
  -> Composio / Google Workspace / Playwright / workflows / documents
  -> Telegram response (sendMessage / editMessageText / inline keyboard)
```

The bot never runs its own AI logic. Conversations use the existing Lumo agent runtime. Tools use the existing tool engine with schema validation, approvals and audit records.

## 2. Main code files

| File | Role |
| --- | --- |
| `server/services/telegram-center.ts` | Core engine: bots, links, webhook receipt, identity resolution, commands, callbacks, menus, skills, media, approvals, notifications, platform bot |
| `server/services/telegram-menu.ts` | Menu validation, defaults, templates, publish, versions, permissions, preview |
| `server/services/telegram-skills.ts` | Real skill discovery and skill setting overrides |
| `shared/telegram.ts` | Menu/command/action catalog shared by server and UI |
| `shared/telegram-skills.ts` | Skill types and tool-to-skill mapping |
| `shared/telegram-i18n.ts` | English, Amharic, Afaan Oromoo, Tigrinya bot text |
| `server/routes/telegram.ts` | Workspace and platform-admin APIs |
| `server/routes/public.ts` | Webhook gateway route |
| `src/pages/telegram-center.tsx` | Integrations → Telegram dashboard (overview, bots, users, menu builder, skills, access, activity) |
| `src/pages/admin-telegram.tsx` | Platform admin Telegram page, including platform-managed bot |
| `server/db/migrations/037_telegram_platform.sql` | Schema, indexes, RLS for the upgrade |

Existing deployment-based Telegram delivery (`server/routes/delivery*.ts`, `server/routes/deployments.ts`, menu test) was kept. It is a separate channel and still works.

## 3. Bot management

### Platform-managed bot
- New `mode = 'platform'` bot row with `org_id NULL`.
- Platform admin connects it with a BotFather token on the admin Telegram page.
- Token is verified with `getMe`, stored encrypted, webhook registered with a generated secret.
- `/api/telegram/platform` shows availability and the workspace agents.
- `/api/telegram/platform/link-token` issues a one-time token that carries `org_id`, `agent_id` (optional) and language. The `/start <token>` message binds the Telegram user to the workspace and agent in the token.
- Platform bot can be tested, token-replaced and disconnected. Disconnect revokes its links and removes the webhook.

### Organization-owned bot
- Existing connect, validate, webhook, health/test, rotate token, pause, disconnect flows remain.
- Connect and token rotation verify the token with Telegram before saving.
- Bot identity, webhook URL, masked token hint and status are visible in the dashboard.
- Tokens stay encrypted at rest and are never returned by any API.

## 4. Database changes (migration 037)

Applied on top of the existing Telegram tables:

- `telegram_bots`: `mode` (`organization` | `platform`), nullable `org_id` and `agent_id`.
- `telegram_account_link_tokens`, `telegram_user_links`: optional `agent_id`; `language` on links.
- `telegram_menus`: nullable `org_id`, `agent_id`, unique per `(bot_id, coalesce(agent_id, zero-uuid))`; `telegram_menu_versions.org_id` nullable.
- New `telegram_skill_settings`: per bot/agent skill enabled flag, label, role visibility.
- New `telegram_approval_decisions`: one decision per execution, enforced by `UNIQUE (execution_id)`.
- New `telegram_notification_preferences`: approvals, workflow updates, automation failures, reminders per linked Telegram user.
- `telegram_webhook_events`: nullable `org_id`, `payload` for retries, `next_attempt_at`, retry index.
- `telegram_activity_logs`: nullable `org_id` for pre-link platform bot activity.
- Row level security and `nexus_app` grants on the three new tenant tables, scoped by `org_id` with platform-admin bypass.

## 5. New and changed endpoints

Workspace API (`/api/telegram`, authenticated with workspace permission):
- `GET /platform`, `POST /platform/link-token`
- `GET /bots/:id/menu?agentId=`, `PUT /bots/:id/menu?agentId=`
- `POST /bots/:id/menu/publish?agentId=`
- `GET /bots/:id/menu/preview?agentId=&language=&public=`
- `POST /bots/:id/menu/versions/:version/restore?agentId=`
- `GET /bots/:id/skills?agentId=`, `PUT /bots/:id/skills/:skillKey`
- Existing bot, user, access-policy, group, activity, conversation routes are unchanged.

Platform admin API (`/api/admin/telegram`, platform admin only):
- `GET /platform-bot`, `POST /platform-bot`, `POST /platform-bot/test`, `DELETE /platform-bot`
- Existing bot list, events list and bot status routes are unchanged.

Webhook: `POST /api/public/telegram-center/:botId` (unchanged path, now handles all update types above).

## 6. Runtime integration

- **Chat**: plain text goes to the existing `executeAgent` / `runAgentTurn` with the workspace conversation history and the linked user's id. Agent tools remain controlled by the workspace tool registry and permissions.
- **Skills**: `/run <key> <json>`, `/skills` and menu/reply-keyboard skill buttons run either a built-in Telegram action handler or `executeTool`. Approval-gated tools return an approval card instead of running.
- **Approvals**: approve/reject callbacks require `tool.approve`, a linked workspace user and an unexpired execution. `telegram_approval_decisions` claims the execution once, then `resumeAfterApproval` in the existing chat/approval engine executes or rejects it. Duplicate and stale callbacks are refused.
- **Documents**: files are validated by extension and MIME type, size checked, downloaded with `getFile`, stored with the existing OCR service under the workspace (`ocr_documents`), extracted, and the extracted text is passed to the agent. Rejected types get a clear message before any download. Video and unsupported attachments are refused honestly.
- **Voice**: voice messages download, validate against supported audio formats, call the configured workspace STT provider, then send the transcript to the agent. If no provider is configured, the bot says so.
- **Notifications**: preference buttons write to `telegram_notification_preferences`. Platform-level sends for approvals and workflow events use the stored preferences.
- **Menu actions**: activity, reports, approvals, documents, skills, automations, integrations, notifications, settings, history and help map to real handlers; unknown actions are rejected by validation.

## 7. Deployment requirements

Environment (existing names):
- `APP_URL`: public HTTPS base URL. Webhook URL is `${APP_URL}/api/public/telegram-center/:botId`.
- `ENCRYPTION_KEY` (or the existing secret-encryption key variable used by `encryptSecret`/`decryptSecret`): required to encrypt bot tokens.
- Database: run `npm run build` then the normal migration command for the project so migration 037 applies.
- No new required third-party service. Optional workspace configuration for STT, OCR languages and AI providers stays in the existing settings.

Telegram side:
- Create the bot with BotFather, paste the token into the admin page (platform bot) or Integrations → Telegram → Bots (workspace bot). The server sets the webhook automatically.
- Webhook secret is generated by Lumo and sent to Telegram with `setWebhook`; Telegram returns it in `X-Telegram-Bot-Api-Secret-Token`.

Background jobs:
- Existing job scheduler calls `retryFailedTelegramEvents()` (`server/services/jobs.ts`) for failed webhook events.

## 8. Verification performed

- `npm run typecheck`: passed.
- `npm run build`: passed (client and server bundles, migrations and tessdata copied).
- `npx tsx tests/telegram-center.test.ts`: 121 passed, 0 failed.
- `npx tsx tests/telegram-menu.test.ts`: 18 passed, 0 failed (existing delivery menu).

Tests use a local HTTP server that simulates the Telegram Bot API (`getMe`, `setWebhook`, `deleteWebhook`, `sendMessage`, `editMessageText`, `answerCallbackQuery`, `setMyCommands`, `getFile` and file download) and the real local PostgreSQL test database. They are mocked-API tests, not live Telegram tests.

## 9. Remaining limitations

- **No live Telegram Bot API test**: no real bot token or public HTTPS tunnel was available in this environment. The request/response contract with Telegram is verified only against the local mock.
- **No live AI answer through Telegram**: the non-provider fallback and agent assignment checks were tested, but a complete LLM turn from Telegram to a real provider and back was not run because no provider key was configured in the test environment.
- **OCR/STT providers**: text extraction from a real uploaded TXT file was verified end to end through the webhook. PDF/image OCR and voice STT inside the Telegram path depend on the workspace OCR/STT configuration and were not tested with live provider credentials. Supported STT/OCR languages are limited to what the configured provider supports; the bot does not claim other languages.
- **Google Workspace / browser automation through Telegram**: these appear only when the agent has the real tools enabled, and they execute through the tool engine. They were not exercised through Telegram with live connected accounts in this test run.
- **Menu command rename**: a command name can be changed while its action stays fixed to a real handler. Telegram requires commands to match `[a-z0-9_]` and max 32 characters; validation enforces the Bot API limits.
- **Platform bot URL**: `getPlatformBotInfo()` used by the platform admin page returns only identity/status, not tenant lists.
