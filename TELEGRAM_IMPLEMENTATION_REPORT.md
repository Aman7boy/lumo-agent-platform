# Telegram Implementation Report

Date: 2026-12-11

## What was already implemented

- One Telegram bot per deployment, verified with `getMe` and stored encrypted.
- Working webhook with a secret header and update receipts.
- Voice-to-text through the existing STT provider.
- Real file download, OCR, QR/barcode decoding and agent context.
- Interactive menu with inline keyboards, approvals and activity history.
- Agent execution with tenant providers, tools, approvals, usage and audit.
- Tenant isolation through PostgreSQL RLS.

## What was modified

- `server/services/chat.ts`: optional `allowedToolKeys` on a turn. Public Telegram users get `[]`, so the agent's internal tools cannot run. No other behaviour changed.
- `server/app.ts`: mounts `/api/telegram` and `/api/admin/telegram`.
- `server/routes/public.ts`: adds `POST /api/public/telegram-center/:botId`.
- `src/App.tsx`: adds `/app/integrations/telegram` and `/app/admin/telegram`.
- `src/components/layout.tsx`: adds Telegram navigation and admin tab.
- `package.json`: adds `test:telegram`.

## What was newly implemented

### Backend

- `server/services/telegram-center.ts`
  - Bot registry: connect, validate, encrypt, duplicate and cross-tenant prevention, rotate, pause, disconnect, test, diagnostics.
  - Webhook registration with `setWebhook`, `getWebhookInfo` verification and honest failure reporting.
  - `setMyCommands` refresh on menu publication.
  - Account linking with 256-bit random token, SHA-256 storage, 10-minute expiry, atomic single-use update and concurrent redemption protection.
  - Link administration: list, suspend, activate, revoke, self-unlink.
  - Menu builder: server-validated actions, label limits, ordering, draft, publish, immutable versions, restore.
  - Access policy: public access switch, per-user rate limit, group switch.
  - Group allow-list with pending/allowed/blocked status.
  - Webhook claim by `(bot_id, update_id)`, background processing, retry counter, dead status, error storage.
  - Identity resolution from numeric Telegram id + active Lumo membership.
  - Permission checks using the existing RBAC matrix.
  - Activity log for commands, actions, approvals, denials, link events and errors.
  - Platform-owner listing, suspension and event inspection.
- `server/routes/telegram.ts`: REST API for the center and the platform console.
- `shared/telegram.ts`: action catalog, three menu templates, callback format, deep-link helper.

### Webhook behaviour

| Update | Behaviour |
| --- | --- |
| `/start` | Shows the published menu, filtered by the linked user's role. |
| `/start <token>` | Atomically consumes a link token, verifies tenant, bot and membership, then shows the menu. |
| `/help`, `/menu`, `/status`, `/unlink` | Real replies based on the current link state. |
| Callback `tc:<action>` | Permission checked, then a real handler runs. |
| Callback `tc:approve:<id>` / `tc:reject:<id>` | Requires `tool.approve`, resumes the real approval in the same organization. |
| `tc:documents` | Lists real `ocr_documents` rows. |
| `tc:approvals` | Lists real pending `tool_executions`. |
| Voice | Existing STT pipeline, then agent; text answer only. |
| Photo/document | Real download, private storage, OCR/ZXing, then agent with extracted text. |
| Text | Existing agent engine; public users run with no tools. |
| Group | Allowed only when the policy and group allow-list permit it; sensitive actions are refused. |

### Frontend

- `src/pages/telegram-center.tsx`: Overview, Bot management, Linked users, Menu builder, Access & groups, Activity & conversations.
- `src/pages/admin-telegram.tsx`: platform owner bot health, suspend/reactivate/revoke and failed events.
- All statistics are database queries. No hard-coded numbers and no fake analytics.

## Database migrations

`server/db/migrations/025_telegram_center.sql` adds:

1. `telegram_bots`
2. `telegram_account_link_tokens`
3. `telegram_user_links`
4. `telegram_menus`
5. `telegram_menu_versions`
6. `telegram_access_policies`
7. `telegram_groups`
8. `telegram_webhook_events`
9. `telegram_activity_logs`

Each table has `org_id`, foreign keys, tenant indexes, RLS `FORCE` and the same
`tenant_isolation` policy as other tenant tables. `telegram_bots` has a partial unique
index on the Telegram bot id while not disconnected. Webhook events have a unique index
on `(bot_id, update_id)`.

Rollback: the tables are new and additive. To roll back in a controlled environment:
`DROP TABLE telegram_activity_logs, telegram_webhook_events, telegram_groups,
telegram_access_policies, telegram_menu_versions, telegram_menus, telegram_user_links,
telegram_account_link_tokens, telegram_bots CASCADE;`

## API endpoints

Tenant (`/api/telegram`, session + workspace required):

- `GET /overview`
- `GET /bots`, `POST /bots`
- `GET /bots/:id`, `PATCH /bots/:id`, `DELETE /bots/:id`
- `POST /bots/:id/test`
- `POST /bots/:id/rotate-token`
- `POST /bots/:id/status`
- `POST /bots/:id/webhook`
- `GET /bots/:id/users`
- `POST /bots/:id/users/:linkId/:action` (`revoke`, `suspend`, `activate`)
- `POST /bots/:id/link-token` (own account, any active member)
- `DELETE /bots/:id/link` (unlink own account)
- `GET /bots/:id/menu`, `PUT /bots/:id/menu`
- `POST /bots/:id/menu/publish`
- `POST /bots/:id/menu/versions/:version/restore`
- `GET /bots/:id/access-policy`, `PUT /bots/:id/access-policy`
- `GET /bots/:id/groups`, `PUT /bots/:id/groups`, `DELETE /bots/:id/groups/:groupId`
- `GET /bots/:id/activity`, `GET /activity`
- `GET /bots/:id/conversations`

Public:

- `POST /api/public/telegram-center/:botId`

Platform owner (`/api/admin/telegram`):

- `GET /bots?search=`
- `GET /events?status=`
- `POST /bots/:id/status`

## Telegram Bot API methods used

`getMe`, `setWebhook`, `getWebhookInfo`, `deleteWebhook`, `setMyCommands`, `sendMessage`,
`answerCallbackQuery`, `getFile`. `getChatMember` is not used: authorization comes from the
linked Lumo account, not from Telegram administrator status.

## Security protections

- Tokens encrypted with AES-256-GCM; plaintext never stored, logged or returned; only a masked hint is shown.
- Rotation refuses a token whose `getMe` identity differs from the registered bot.
- Global bot-id uniqueness blocks cross-tenant reuse.
- Webhook secret compared in constant time; wrong secret gets 403.
- Every update id is claimed once per bot before processing.
- Account links: random token, hash only, 10-minute expiry, single-use atomic update, bot and tenant match, active membership check.
- Roles and permissions read from `organization_members`; menu visibility and every action are checked server-side.
- Public users always run the agent with zero tools and only public menu actions.
- Suspended/paused bots and suspended workspaces stop processing immediately.
- Platform owner sees connection metadata and webhook errors only, not conversations or tokens.
- `audit_logs` and `telegram_activity_logs` record security actions.

## Required environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `APP_URL` | Yes | Public HTTPS origin. Webhook URL is `${APP_URL}/api/public/telegram-center/<botId>`. |
| `MASTER_KEY` / `ENCRYPTION_KEY` | Yes in production | AES-256-GCM key for bot tokens and webhook secrets. |
| `SESSION_SECRET` | Yes | Existing session signing. |
| `DATABASE_URL` | Yes in production | PostgreSQL/Neon connection. |
| `TELEGRAM_API_BASE` | No | Only for a self-hosted Bot API server. Defaults to `https://api.telegram.org`. |
| STT provider | For voice | Existing workspace STT configuration. |
| AI provider | For agent replies | Existing workspace or system provider. |
| OCR engine | For images/scans | Existing Tesseract data or OCR endpoint. |

## Known limitations

- No live Telegram connection was tested here because no real bot token is available to this environment. All Telegram API calls in tests used a local mock server.
- The Telegram API cannot call a `localhost` webhook. In local development `connectBot` saves the bot but reports `webhookRegistered: false` (visible in the UI). A public HTTPS `APP_URL` is required for delivery.
- Public users can be rate limited per process only. Multiple API instances do not share the in-memory counter; use a shared limiter before horizontal scaling.
- Group support allows chats and prompts; document scanning, approvals and document browsing stay refused in groups.
- No malware scanner. File type signatures are validated by the existing document engine.
- No retention job for old webhook events and activity rows yet.
- Existing deployment-based Telegram bots are not migrated automatically.
