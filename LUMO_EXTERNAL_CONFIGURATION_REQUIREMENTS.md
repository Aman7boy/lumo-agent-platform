# External configuration requirements

## Required for production

| Setting | Purpose | Without it |
| --- | --- | --- |
| `DATABASE_URL` | PostgreSQL / Neon | Uses embedded PGlite (dev only) |
| `MASTER_KEY` (base64 of 32 bytes) | Encrypt channel/provider secrets | Must be set in production; wrong length fails encryption |
| `SESSION_SECRET` | Session + CSRF HMAC | Must be set in production |
| `APP_URL` | Public link, webhook and onboarding URLs | Defaults to `http://localhost:4000`; links would be wrong |
| `RESEND_API_KEY` | OTP / magic-link / invitation email | Email codes report "email provider is not configured"; onboarding link possession still works |
| `EMAIL_FROM` | From address | Default brand domain |

## WhatsApp (Meta Cloud API)

1. Meta Business app with WhatsApp product.
2. WABA + sender phone number.
3. Phone number id.
4. Permanent access token (`whatsapp_business_messaging`, `whatsapp_business_management`).
5. App secret (Settings → Basic).
6. Callback URL: `https://<APP_URL>/api/public/delivery/whatsapp/<channel public key>`
7. Verify token: the value returned when the channel is created.
8. Subscribe to the `messages` webhook field.

No Meta credentials exist in this environment, so WhatsApp is **awaiting external credentials**.

## Telegram

1. Bot from @BotFather.
2. Public HTTPS `APP_URL` so `setWebhook` succeeds.
3. Paste the token in the deployment's Telegram dialog.

No bot token exists in this environment.

## Website widget

1. Deployment widget channel with allowed domains.
2. Snippet: `<script src="https://<APP_URL>/widget.js" data-agent-key="<public key>"></script>`.

No external provider account needed; verified locally.

## Optional

| Variable | Effect |
| --- | --- |
| `WHATSAPP_GRAPH_VERSION` | Graph API version, default `v21.0` |
| `PREVIEW_ORIGIN` | Cross-origin cookies in preview |

## Infrastructure notes

- Public webhooks need HTTPS and an internet-reachable host.
- RLS role `nexus_app` must be granted to the app user (migration `007`).
- Migration `028_agent_delivery.sql` must be applied before the delivery pages work.
