# LUMO Telegram Test Report

Date: 2026-12-21
Environment: local PostgreSQL test database, local mock Telegram Bot API HTTP server, Node/TypeScript via `tsx`.

## 1. Checks run and results

| Check | Result |
| --- | --- |
| `npm run typecheck` (server + client) | Passed |
| `npm run build` | Passed |
| `npx tsx tests/telegram-center.test.ts` | 121 passed, 0 failed |
| `npx tsx tests/telegram-menu.test.ts` (existing delivery menu rendering) | 18 passed, 0 failed |

### What kind of tests these are

**Mocked Telegram API tests, real application code and real database.** A local HTTP server listens on a random port and answers the Telegram Bot API methods used by the code: `getMe`, `setWebhook`, `deleteWebhook`, `getWebhookInfo`, `sendMessage`, `editMessageText`, `answerCallbackQuery`, `setMyCommands`, `getFile`, and the `GET /file/bot<token>/<path>` download endpoint. The code under test runs unchanged against the real PostgreSQL schema, tool engine, document/OCR service, conversation tables and row level security.

**Not live Telegram API tests.** No production bot token and no public HTTPS callback URL were available in this environment, so no update was delivered by Telegram's servers and no message was delivered to a real Telegram client.

## 2. telegram-center.test.ts — 121 checks

### Bot connection and lifecycle
- Valid token verified by `getMe`, saved encrypted; response never contains the token; masked hint only.
- Webhook registered with a generated secret different from the token.
- Same bot cannot be registered twice; another tenant cannot reuse it; invalid token rejected.
- Bot cannot be assigned to another tenant's agent; second tenant own bot works.
- Tenant A cannot read tenant B bot; RLS hides the other tenant row.
- Token rotation rejects another bot's token, stores encrypted new token, reports webhook result.
- Connection test reads real identity and confirms webhook URL.
- Disconnect removes webhook, marks bot disconnected, revokes all active links.
- Platform admin can list tenant bots and suspend a bot.

### Account linking
- One-time link token + deep link; only token hash stored.
- `/start <token>` links account; stores numeric Telegram id and real Lumo user.
- Used token cannot link a second account; expired token rejected; token cannot cross bots; concurrent redemption succeeds exactly once.
- Linked user sees role in `/status`; unlink works; revoked link can reconnect with a new token.
- Link token can carry agent and language; stored on link.

### Webhook gateway
- Wrong secret rejected; duplicate `update_id` ignored; first update marked processed.
- Unlinked private user asked to link first; public policy user gets only public actions; internal approvals denied; unapproved group refused; approved group reaches agent queue.
- Paused bot ignores updates.
- Failed event is retried and processed; payload cleared after success; max-attempts event is not retried.
- Edited message not executed as a new message; unsupported document rejected before download; video refused honestly.
- Per-user rate limit enforced after configured message count.

### Menu builder and localization
- Save draft, publish increments version, versions recorded.
- Unknown action rejected; client cannot raise a permission.
- Published menu sent with real inline keyboard; callback data within Telegram limits.
- Agent menu generated from enabled skills; saved separately; own publish version.
- Command to unknown handler rejected; publishing default menu calls `setMyCommands` with configured commands.
- Localized preview applies translations and Telegram limits; public preview hides internal actions.
- Published agent menu sends persistent reply keyboard; user language text used (Amharic).
- Configured command and reply keyboard label run real handlers.

### Skills and agent runtime integration
- Real enabled agent tool and built-in Telegram actions discovered; disabled tools excluded; skill disabled per agent; role visibility stored and enforced (hidden from member `/skills`, `/run` denied); unimplemented skill cannot be configured.
- `/run current_time` executes through the tool engine, records `success`; menu skill with no inputs runs immediately.
- Approval-gated skill pauses as `pending_approval` and sends approval card.
- Menu action handlers tested for documents, notifications, automations, integrations.
- Agent assignment and fallback path: with no active agent, the bot sends a truthful message rather than a fake answer.

### Approvals and notification preferences
- Member without `tool.approve` denied and no decision recorded.
- Approvals list shows real pending details and buttons; view details limited to approvers and shows stored arguments.
- Expired approval blocked; decision recorded exactly once; duplicate callback rejected.
- Notification preference toggles write to the database and toggle back.

### Document processing path
- Text document uploaded through the webhook is validated, downloaded through `getFile`, stored in workspace OCR storage, extracted, and status is `ready`.
- Extracted text matches the uploaded file content (`INV-1001`).
- After processing, with no active agent, the bot says no agent is assigned.

### Platform-managed bot
- Not reported before connection.
- Platform admin connects it; stored without a tenant and with an encrypted token.
- Workspace sees it available with its agents; workspace API cannot manage it.
- Platform link token binds Telegram user to the token's workspace and agent; role resolved after linking; unlinked user gets linking instructions.
- Platform link without an agent leaves agent choice to workspace.
- Connection test reads identity and webhook; disconnect revokes links.
- Platform owner bot listing includes the platform bot.

## 3. telegram-menu.test.ts — 18 checks

Existing delivery menu unit tests: main menu 13 items, button callback data, back/confirm/cancel keyboards, pagination boundaries. These cover the older deployment-based delivery path, not the new Integration Center menu builder.

## 4. Test coverage against the specification list

| Requested test area | Covered by | Status |
| --- | --- | --- |
| Bot connection | telegram-center | Tested (mock API) |
| Webhook verification | telegram-center | Tested (mock API) |
| Message reception | telegram-center | Tested (mock API) |
| Menu display | telegram-center + build | Tested (mock API); UI not visually inspected |
| Menu updates / publish | telegram-center | Tested (mock API). Version restore route/service exists but was not exercised by a test |
| Command execution | telegram-center | Tested |
| Inline keyboard callbacks | telegram-center | Tested |
| Account linking | telegram-center | Tested |
| Skill discovery | telegram-center | Tested |
| Agent execution | telegram-center | Partial: routing, assignment and tool engine tested; live LLM reply not tested |
| Google Workspace operations | existing tools + skills mapping | Not tested through Telegram with live account |
| Playwright automation | existing browser tools + skills mapping | Not tested through Telegram with live browser |
| File upload / extraction | telegram-center | Text extraction tested; PDF/image OCR not tested live |
| OCR processing | existing OCR service | Not run live inside Telegram test (only TXT path) |
| Voice transcription | implementation only | Not tested: no STT provider credentials |
| Approval and rejection | telegram-center | Authorization, expiry, one-time, duplicate tested; full post-approval AI continuation not tested |
| Duplicate message protection | telegram-center | Tested |
| Tenant isolation / RLS | telegram-center | Tested |
| Unauthorized Telegram access | telegram-center | Tested |
| Multiple organizations | telegram-center | Tested |
| Multiple agents | telegram-center | Tested |
| Platform-managed bot | telegram-center | Tested (mock API) |

## 5. Not run / could not be verified

- Live Telegram Bot API delivery (needs real bot token and public HTTPS `APP_URL`).
- Real LLM response through Telegram (no AI provider key in the test environment).
- Live Google Workspace / Gmail / Drive actions through Telegram.
- Live browser automation (Playwright) triggered from Telegram.
- Voice-to-text through a real STT provider.
- OCR of scanned PDF/JPEG attachments through Telegram (native TXT extraction was verified; Tesseract binary/OCR path was not exercised here).
- Browser visual walkthrough of the new dashboard screens; only typecheck and production build were run.
