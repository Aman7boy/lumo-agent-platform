# Telegram Test Report

Date: 2026-12-11
Command: `npx tsx tests/telegram-center.test.ts` (also `npm run test:telegram`)

## Result

```
56 passed, 0 failed
```

Type checks:

```
npx tsc -p tsconfig.json --noEmit        exit 0
npx tsc -p tsconfig.client.json --noEmit exit 0
```

Migration 025 applied to the dev database and to a fresh PGlite test database without error.

## What kind of tests these are

- **Database integration tests**: real PostgreSQL-compatible PGlite database, real migrations,
  real RLS policies, real service code.
- **Mocked Telegram API integration tests**: a local HTTP server stands in for
  `api.telegram.org`. It implements `getMe`, `setWebhook`, `getWebhookInfo`, `deleteWebhook`,
  `sendMessage`, `answerCallbackQuery` and `setMyCommands`.
- **Unit-style checks**: menu validation, permission mapping, callback limits.
- **Not run**: any test against the real Telegram Bot API. No real bot token was available.
  No message was delivered by Telegram, and no real webhook request came from Telegram.

## Tests executed

### Bot connection and token handling (20)

1. A valid token is verified and saved.
2. The response never contains the bot token.
3. Only a masked hint is returned.
4. The webhook is registered with a secret.
5. The webhook secret is not the bot token.
6. The stored token is encrypted.
7. The stored token decrypts to the real token.
8. The bot is active with a registered webhook.
9. The same Telegram bot cannot be registered twice.
10. Another tenant cannot reuse a registered bot.
11. An invalid token is rejected by `getMe`.
12. A bot cannot be assigned to another tenant's agent.
13. A second tenant connects its own bot.
14. Tenant A cannot read Tenant B's bot details.
15. RLS hides the other tenant's bot row.
16. Token rotation rejects a token for another bot.
17. Token rotation stores the new encrypted token.
18. Token rotation reports the webhook result.
19. Connection test reads the real bot identity.
20. Connection test confirms the webhook URL.

### Account linking (10)

21. A one-time token and deep link are created.
22. Only the token hash is stored.
23. `/start <token>` links the account.
24. The link stores the numeric Telegram id and the real Lumo user.
25. A used token cannot link a second account.
26. An expired token is rejected.
27. A token cannot be used with another tenant's bot.
28. The failed cross-bot attempt created no link.
29. Concurrent redemption succeeds exactly once.
30. A linked user sees their role in `/status`.

### Permission enforcement and menu (11)

31. An owner can open pending approvals.
32. A member without `tool.approve` is denied.
33. An unknown callback action is refused.
34. A callback outside the `tc` namespace is refused.
35. Publishing increments the menu version.
36. Published versions are recorded.
37. Menu actions with no handler are rejected.
38. A client cannot raise a menu item permission.
39. Labels and welcome text are saved as a draft.
40. The published menu is sent with a real inline keyboard.
41. Callback data stays within Telegram's 64-byte limit.

### Webhook security and idempotency (5)

42. A wrong webhook secret is rejected.
43. A duplicate `update_id` is ignored.
44. The first update is marked processed.
45. An unlinked private user is asked to link.
46. A paused bot ignores updates.

### Public access and groups (5)

47. The public access policy is stored.
48. A public user can use public menu actions.
49. A public user cannot open internal approvals.
50. An unapproved group is refused.
51. An approved group passes the refusal gate.

### Disconnect and platform controls (5)

52. Platform owner can list tenant bots.
53. Platform owner can suspend a bot.
54. Disconnecting removes the webhook.
55. Disconnecting marks the bot disconnected.
56. Disconnecting revokes every active link.

## Live environment checks

| Check | Result |
| --- | --- |
| API starts on port 4000 | Yes |
| Migration 025 applies on the dev database | Yes |
| `POST /api/auth/login` with demo account | 200 |
| `GET /api/telegram/overview` after login | 200, real zero counts for a workspace with no bots |
| `GET /app/integrations/telegram` | 200 |
| Page visually checked | Yes, screenshot `artifacts/telegram-center.png` |
| Real Telegram bot connected | **Not tested** — no bot token |
| Real webhook delivered by Telegram | **Not tested** |
| Real voice message through Telegram | **Not tested** |
| Real document through Telegram | **Not tested** |

## Not covered

- A live Telegram connection or webhook delivery.
- AI replies: the test workspace has no AI provider, so agent turns fail explicitly. This is
  the real, honest failure path.
- STT transcription in this test (no provider configured).
- OCR through a real Telegram file (the document engine has its own 125-check suite in
  `tests/ocr.test.ts`).
- Load or concurrency beyond two simultaneous link redemptions.
- Multi-instance rate limiting.
- Browser click-through of every tab (the page was opened and screenshotted).

## To run a live test

1. Set `APP_URL` to a public HTTPS origin.
2. Set a real `MASTER_KEY` and `SESSION_SECRET`.
3. Connect a bot in **Integrations → Telegram**.
4. Send `/start`, `/status`, a text message, a voice message, a photo and a PDF.
5. Check **Test connection** and **Activity & conversations**.
