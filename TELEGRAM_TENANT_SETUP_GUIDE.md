# Telegram Tenant Setup Guide

This guide connects a real Telegram bot to one Lumo workspace.

## Before you start

You need:

- The `admin` or `owner` role in the workspace.
- A public HTTPS `APP_URL`. Telegram will not send updates to `localhost`.
- At least one agent with a working AI provider.
- Optional: a workspace STT provider for voice messages, and an OCR engine for scans.

## 1. Create the bot with BotFather

1. In Telegram, open **@BotFather**.
2. Send `/newbot`.
3. Choose a display name and a username that ends in `bot`.
4. BotFather returns a token like `123456789:AAH...`. Copy it.
5. Keep the token private. Anyone with the token controls the bot.

## 2. Connect the bot to Lumo

1. Open **Lumo → Integrations → Telegram**.
2. Select **Connect a bot**.
3. Choose the agent that should answer.
4. Paste the bot token.
5. Optionally set a display name, welcome message and language.
6. Select **Connect bot**.

What Lumo does:

- Calls `getMe` and rejects an invalid token.
- Rejects a bot already connected to another workspace.
- Encrypts the token with AES-256-GCM.
- Creates a webhook secret and calls `setWebhook` with
  `allowed_updates = message, edited_message, callback_query, my_chat_member`.
- Calls `getWebhookInfo` and confirms the exact URL.

If the webhook does not verify, the bot is saved but shown as **webhook: failed** with the
real Telegram error. Fix `APP_URL`, then select **Register webhook** or **Test connection**.

## 3. Assign an AI agent

The agent is chosen during connection. To change it:

1. Open **Bot management**.
2. Select the bot.
3. Choose another agent under **Assigned agent**.
4. Select **Save settings**.

The agent uses the workspace's own provider credentials, instructions, tools, approvals and
usage metering. There is no platform fallback credential.

## 4. Configure the menu

1. Open **Menu builder**.
2. Pick a template: General, Business operations or Customer support.
3. Edit labels, enable or disable buttons, and change their order.
4. Edit the welcome and help text.
5. Select **Save draft**, then **Publish**.

Every button maps to a real server action. A hidden button is not authorization: the server
checks the linked user's role for every action.

## 5. Link employee accounts

Each employee links their own account. Do not ask for Telegram usernames.

1. The employee signs in to Lumo.
2. They open **Integrations → Telegram**, select the bot, then **Connect Telegram**.
3. Lumo shows a one-time deep link such as `https://t.me/your_bot?start=...`.
4. They open it in Telegram and press **Start**.
5. Telegram sends `/start <token>`; Lumo verifies the token, the bot, the workspace and the membership, then links the numeric Telegram user id.

The token expires after 10 minutes, works once, and is stored only as a hash.

## 6. Set permissions

Permissions come from the existing workspace role:

| Role | Telegram abilities |
| --- | --- |
| Owner | All permitted actions |
| Admin | All actions allowed by the admin permission set |
| Agent manager | Chat, documents, scans, reports, workflows; no approvals unless granted |
| Member | Chat, scans, documents, search, reports |
| Viewer | Read-only actions only |

Administrators can suspend or revoke a linked Telegram identity under **Linked users**.
Suspension blocks the account without deleting the link.

## 7. Test the bot

1. Open `https://t.me/<your_bot>`.
2. Send `/start`. The published menu must appear.
3. Send `/status`. A linked user sees their role; an unlinked user sees the link message.
4. Press a button. A denied action shows an honest permission message.
5. Send a photo or PDF. The bot reports that it is extracting the contents, then answers from the real extracted text.
6. Send a voice message. The existing STT provider is used; the reply is text only.
7. Check **Bot management → Test connection**. It shows the real identity, webhook URL, pending update count and last Telegram delivery error.

## 8. Monitor activity

- **Overview**: real counts for bots, linked users, messages, active conversations, failed webhook events and processing errors.
- **Activity & conversations**: commands, actions, denials, approvals, errors and the conversations created by the bot.
- **Platform admin → Telegram**: platform staff can see connection health and suspend a bot. They cannot read tenant conversations or bot tokens.

## Public access (optional)

**Access & groups → Public Telegram access** lets unlinked users chat with the assigned agent.
Public users:

- get no internal tools (`allowedToolKeys: []`),
- see only public menu actions (chat and help),
- are rate limited per Telegram user per minute,
- never receive documents, approvals or workspace data.

Turn it off to require a linked account for every message.

## Group access (optional)

1. Add the numeric group chat id (starts with `-100`).
2. Set status **allowed**.
3. Enable **Allow approved group chats**.

Sensitive actions (approvals, documents, scans) are refused in groups even when the user is
linked. This prevents private workspace data from leaking into a group.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `webhook: failed`, "URL must be HTTPS" | `APP_URL` is not public HTTPS. Set it and register again. |
| Bot does not answer | Check **Test connection**. Look at pending updates and the last error. |
| "not linked to Lumo" | The Telegram user must link through a one-time deep link. |
| "role does not allow..." | The linked account's workspace role is too low, or the action was refused in a group. |
| Voice says no STT provider | Configure a speech provider in **Voice** settings. |
| Document scan says no text | The image was unreadable, or no OCR engine is configured. The reply says so honestly. |
| Buttons from an old message stop working | The menu was republished. Send `/start` to refresh. |
