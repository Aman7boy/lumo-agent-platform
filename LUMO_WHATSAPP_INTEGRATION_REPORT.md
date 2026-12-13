# WhatsApp integration report

## Implemented

- `server/services/whatsapp.ts` — Meta WhatsApp Business Platform (Cloud API) adapter.
  - `verifyWhatsAppCredentials` calls `GET /{phoneNumberId}?fields=display_phone_number,verified_name,quality_rating`.
  - `verifyWhatsAppSignature` checks `X-Hub-Signature-256` with HMAC-SHA256 over the raw body.
  - `sendWhatsAppText` posts to `/{phoneNumberId}/messages` and returns the provider message id or the provider error.
  - `parseWhatsAppWebhook` normalises inbound text messages and delivery statuses.
- `connectWhatsAppChannel` stores the access token and app secret encrypted (`encryptSecret`), keeps only display metadata in `config`.
- Webhook: `GET /api/public/delivery/whatsapp/:key` answers Meta's `hub.challenge` only with the stored verify token; `POST` verifies the signature before any work.
- Replay protection: `channel_webhook_events` unique per channel + event id.
- Idempotency: inbound `channel_messages.provider_message_id` unique index.
- Inbound → gateway → real agent turn → outbound `sendWhatsAppText`, with the send result recorded (`sent`/`failed` + error).
- Status callbacks update the outbound row.
- `APPROVE <code>` / `REJECT <code>` accepted only from a verified WhatsApp number.

## Not verified — needs external setup

- No Meta Business account, WABA, phone number id, system-user token or app secret exists in this environment, so **no real message was sent or received**. The test proves only that a rejected token is not stored as connected and that signature validation works.
- Template messages, media, documents and voice transcription are **not implemented** in this pass. Text only.
- 24-hour customer service window enforcement is **not implemented** by Lumo; Meta applies it and returns an error, which Lumo records as a failed send.

## Exact external setup required

1. Meta app (Business type) with the WhatsApp product.
2. A WABA and a sender phone number.
3. Permanent access token with `whatsapp_business_messaging` and `whatsapp_business_management`.
4. App secret (Settings → Basic).
5. Callback URL `https://<your-app>/api/public/delivery/whatsapp/<channel public key>` with the verify token shown in the channel dialog.
6. Subscribe to the `messages` field.

## Honest statement

Implemented with real API calls, encrypted storage and signature checks. **Not live-tested against Meta.**
