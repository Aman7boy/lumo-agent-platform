# Telegram Account Linking Guide

Lumo links a Telegram identity to an existing Lumo account. It never creates a second
account and never trusts a Telegram username.

## For employees: connect your account

1. Sign in to Lumo.
2. Open **Integrations → Telegram**.
3. Select your workspace bot.
4. Select **Connect Telegram**.
5. Lumo shows a one-time deep link and a 10-minute expiry.
6. Open the link in Telegram, or send the token as `/start <token>` to the bot.
7. The bot replies "Your Telegram account is now linked to your Lumo account." and shows your menu.

What Lumo verifies before linking:

- The token exists, is unused and is not expired.
- The token belongs to this bot and this workspace.
- The Lumo account is still an active member of the workspace.
- The Telegram sender has a numeric Telegram user id.

Only a SHA-256 hash of the token is stored, so a database read cannot replay it. The token
is consumed in one transaction. Two concurrent attempts succeed exactly once.

## For employees: check the link

Send `/status` to the bot. A linked user sees:

```
Linked to your Lumo account · role: member
```

## For employees: disconnect

Send `/unlink` in a private chat with the bot. The bot revokes your link immediately. To use
the bot again, create a new link in Lumo.

An administrator can also revoke or suspend your Telegram access under
**Linked users** in the workspace.

## For administrators: manage links

Open **Integrations → Telegram → Linked users**. The table shows:

- numeric Telegram user id,
- Telegram display name and username (when present),
- linked Lumo user and email,
- workspace role and membership status,
- link status, first link time and last activity.

Actions:

| Action | Effect |
| --- | --- |
| **Suspend** | Blocks the account from using the bot. The link is kept. |
| **Activate** | Restores a suspended link if the Lumo membership is still active. |
| **Revoke** | Ends the link. The user must link again with a new token. |

Administrators cannot change a user's password or email through Telegram settings.

## Multiple workspaces

A Telegram user can link to more than one workspace, but each link is separate:

- one row per `(bot, telegram_user_id)`,
- each with its own Lumo user and role,
- a link in Workspace A gives no access to Workspace B.

With one bot per workspace, the user opens each bot's own deep link. A future shared-bot
design must ask the user to choose a workspace and verify it before entering that context.

## Security properties

- No linking by username, display name or phone number.
- 256-bit random token, URL-safe, at most 64 characters for Telegram's `start` payload.
- 10-minute expiry.
- Single use, enforced by a conditional `UPDATE ... WHERE consumed_at IS NULL`.
- Hash stored, never the raw token.
- Bot id and workspace id must match the token.
- Active membership required at redemption time.
- Every attempt, success or denial, is written to the activity log.
- Rate limits apply to public users; linked actions still pass role checks.
