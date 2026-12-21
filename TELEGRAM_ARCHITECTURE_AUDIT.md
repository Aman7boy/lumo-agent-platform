# Telegram Architecture Audit

Date: 2026-12-11
Scope: the real repository at `freebuff/015a5b790c2d6b2550c48f66`, not previous reports.

## Summary

Lumo already had a working Telegram channel inside `deployments`. It was single-purpose:
one bot per agent, one hard-coded 13-item menu, no tenant-level bot registry, no account
linking and no per-user permissions. This audit classifies that code and the new
Integration Center.

## Existing components

| Area | Location | Classification | Notes |
| --- | --- | --- | --- |
| Telegram webhook route | `server/routes/public.ts` `POST /api/public/telegram/:deploymentId` | Fully implemented and verified | Checks `x-telegram-bot-api-secret-token`, called `handleTelegramUpdate`. |
| Bot token storage | `deployments.secret_enc` | Fully implemented and verified | AES-256-GCM through `server/lib/crypto.ts`; never returned. |
| Token validation | `connectTelegram` in `server/services/deployments.ts` | Fully implemented and verified | Calls `getMe` before saving. |
| Webhook registration | `registerTelegramWebhook` | Partially implemented | Calls `setWebhook`; did not verify with `getWebhookInfo`. New center verifies. |
| Update deduplication | `telegram_update_receipts` | Partially implemented | Only claimed for text/menu paths; voice and callback paths were not always claimed. New center claims every update id before processing. |
| Interactive menu | `server/services/telegram-menu.ts` | Fully implemented for its fixed menu | One universal 13-item menu for every tenant. No per-tenant configuration, no versioning, no permission filtering. |
| Callback handling | `handleCallbackQuery` | Partially implemented | Acknowledges callbacks, but callback data was not independently authorised and approvals had no role check. |
| Voice / STT | `processVoiceMessage` in `telegram-menu.ts` | Fully implemented | Downloads the real file, validates format and size, uses the workspace STT provider, passes text to the agent. No TTS. |
| Media / file inbox | `handleTelegramUpdate` and `ocr/index.ts` | Fully implemented | Downloads the real file, validates signature, stores privately, runs native extraction/Tesseract/ZXing, appends context to the agent turn. |
| Telegram attachments table | `013_telegram_attachments.sql` | Partially implemented | Schema has `created_by` in code but not in the table definition; caller passes the wrong column count. Existing behaviour preserved, not relied on by the new center. |
| Agent execution | `runAgentTurn` | Fully implemented | Tenant-scoped, uses real provider credentials, tools, approvals and usage metering. |
| Tenant isolation | `withTenant` + RLS | Fully implemented and verified | `nexus_app` role, `app.org_id`, FORCE RLS. New tables follow the same pattern. |
| Account linking | none | Missing | No link from a Telegram identity to a Lumo user. |
| Telegram user identity | none | Missing | Existing bot had no concept of a Telegram user; `userId` was always null. |
| Per-tenant bot registry | none | Missing | Bots were rows in `deployments` with a free-form config JSON. |
| Tenant-scoped menu builder | none | Missing | Menu was code, not data. |
| Access policy (public/group) | none | Missing | No public access switch and no group allow-list. |
| Webhook event log / dead letter | none | Missing | Only a receipt row existed. |
| Platform owner Telegram view | none | Missing | Admin console had no Telegram section. |
| Telegram tests | menu keyboard tests only | Partially implemented | `tests/telegram-menu.test.ts` checks keyboard builders. No API, token, link or isolation tests. |

## Defects found in old code (not rewritten)

1. `handleTelegramUpdate` sends the agent reply to `deployment.orgId`, a field that does not exist on a database row (`org_id` is correct). The fallback path is never reached in normal flow, but it is wrong.
2. The text attachment insert passes 12 parameters for 11 placeholders and omits `created_by`; it can fail silently.
3. `registerTelegramWebhook` does not read back the webhook URL, so a failed registration can be reported as success.
4. Callback buttons (`approve:<id>`) had no permission check; any Telegram user who knew the deployment chat could press them.
5. The universal menu exposed database write actions to every Telegram user.

The new Integration Center fixes these for its own surface. The old deployment bot is left
in place for existing customers; it is not used by the new pages.

## New architecture

```
Telegram update
  → POST /api/public/telegram-center/:botId
  → constant-time webhook secret check
  → bot row lookup by global Telegram bot id (not by username)
  → organization availability check
  → INSERT telegram_webhook_events (bot_id, update_id) unique → duplicate stops here
  → background processing
      → resolve Numeric Telegram user id
      → telegram_user_links + users + organization_members (active)
      → permission check from organization_members.role
      → published menu + access policy
      → existing STT / OCR / runAgentTurn / approval engine
      → telegram_activity_logs + response
```

## Data ownership

- `telegram_bots` owns the encrypted token, webhook secret, agent assignment and status.
- `telegram_account_link_tokens` stores only a SHA-256 hash, 10-minute expiry.
- `telegram_user_links` references the existing `users` row. No duplicate Lumo account is created.
- `telegram_menus` + `telegram_menu_versions` store drafts and immutable published versions.
- `telegram_access_policies`, `telegram_groups`, `telegram_webhook_events`, `telegram_activity_logs` are tenant-scoped.
- Conversations remain in the existing `conversations` table, with `external_ref = tc_bot_<botId>_<chatId>`.

## What was not changed

- Better Auth and the `users` / `sessions` tables.
- The agent engine, provider resolution, tool engine, approval flow, metering and audit logging.
- The existing deployment-based Telegram bot and its webhook route.
- Existing STT, OCR and media processing.
