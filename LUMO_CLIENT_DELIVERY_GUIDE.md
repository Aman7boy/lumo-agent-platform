# Lumo client delivery guide

## For the platform owner

1. Open **Agent delivery** in the sidebar (`/app/delivery`).
2. **New deployment** → choose a client and an agent.
3. **Publish** the deployment. This freezes the agent configuration as a version.
4. Add access channels:
   - **Private link** — choose invitation + password, password, email code, existing account, or public (public needs `settings.publicAgent = true` on the deployment).
   - **Website widget** — set allowed domains.
   - **Telegram** — paste a BotFather token. Lumo calls `getMe` and `setWebhook`; the channel is only `active` when Telegram accepts both.
   - **WhatsApp** — paste phone number id, access token and app secret. Lumo calls the Graph API first; a rejected token stores nothing.
5. **Client invitation** copies an onboarding URL (`/onboard/<token>`).
6. Track messages, approvals and usage on the same page.

Deployment actions: publish, pause, activate, suspend, archive, disable/enable a channel, roll back a version.

## For the client

- Open the invitation, confirm the email, finish setup, start chatting at `/a/<key>`.
- Chat, history and approval codes are in that page.
- WhatsApp and Telegram replies arrive in the app they already use.

## Access modes

| Mode | Behaviour |
| --- | --- |
| `invite` | Password + invitation session |
| `password` | Password only |
| `otp` / `magic_link` | Email code; needs `RESEND_API_KEY` |
| `account` | Signed-in Lumo member of the workspace |
| `public` | No login, no tools, deliberate public agents only |

## Linking a WhatsApp number or Telegram id

Open the client → **Manage** → **Link a channel identity**. Only link an identifier you verified out of band.

## Honest limits

- Client-owned Gmail/Calendar OAuth is **not** implemented. Connections belong to the workspace, not to an individual client identity.
- WhatsApp text only. Images, documents and audio are not implemented in this pass.
- Email codes need `RESEND_API_KEY`; without it the API says email delivery is not configured.
