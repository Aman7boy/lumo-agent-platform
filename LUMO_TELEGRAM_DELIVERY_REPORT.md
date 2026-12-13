# Telegram delivery report

## Implemented

- `connectTelegramChannel`: calls `getMe`, stores the bot token encrypted, calls `setWebhook` with a random `secret_token`, and sets channel status `active` only when Telegram returns `ok: true`. On failure the channel is `error` with the real provider message, never "connected".
- Webhook `POST /api/public/delivery/telegram/:key`:
  - rejects a wrong `X-Telegram-Bot-Api-Secret-Token`,
  - ignores updates when the deployment or client is not active,
  - claims `update_id` in `channel_webhook_events` (duplicate retries are 409 and never run a second turn),
  - resolves the Telegram numeric user id to a verified `channel_identities` row (usernames are never used as a key),
  - runs the gateway, sends the reply with `sendMessage`, records the outbound row.
- Text and captions supported. The existing per-agent Telegram path (`/api/public/telegram/:deploymentId`) still works and is untouched.

## Verified

`tests/delivery.test.ts`:

- A random/invalid bot token is rejected by the real Telegram API (`401 Unauthorized` surfaced as "Telegram rejected the bot token").
- No Telegram channel is stored as `active` after that failure.
- An unknown webhook key returns 404.
- Unit-level: wrong secret is rejected (the handler only calls `getMe` after a token exists, so the test covers rejection before any work).

## Not verified — needs external setup

- No Telegram bot token in this environment, so no real bot received or sent a message.
- Media, documents, voice transcription on the **delivery** channel are not implemented (the older Telegram Center path has OCR/STT; it is separate).
- `/start` and inline menus are not wired into the delivery channel.

## External setup required

1. Create a bot with @BotFather.
2. Paste the token in **Agent delivery → New deployment → Telegram**.
3. Ensure the server is reachable over HTTPS so `setWebhook` can register.

## Honest statement

Real connection verification, real webhook registration, real send code, real replay protection. **Not live-tested with a bot token.**
