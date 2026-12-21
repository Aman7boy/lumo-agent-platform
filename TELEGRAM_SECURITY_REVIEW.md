# Telegram Security Review

Date: 2026-12-11
Scope: `telegram-center.ts`, `routes/telegram.ts`, migration `025`, webhook route, UI.

## 1. Tenant isolation

- Every new table has `org_id`, a foreign key and RLS `FORCE` with the standard
  `org_id = app_current_org() OR app_is_platform_admin()` policy.
- Tenant paths use `withTenant`, which switches to `nexus_app` and binds `app.org_id`.
- The webhook resolves the bot by its global `id` and then uses `bot.org_id` for every query.
  No value from the update can choose a tenant.
- Unique index `telegram_bots (telegram_bot_id) WHERE status <> 'disconnected'` prevents one
  Telegram bot from serving two workspaces.
- Tested: Tenant A cannot read Tenant B's bot; RLS returns zero rows.

## 2. Bot token handling

- Encrypted with AES-256-GCM through the existing `encryptSecret`.
- Plaintext is never persisted, logged or returned.
- API responses contain `token_hint` only (last four characters, masked).
- Rotation calls `getMe` and refuses a token whose bot id differs.
- Disconnect calls `deleteWebhook` and marks the row disconnected.
- No platform-wide fallback token exists.

## 3. Webhook authenticity

- Each bot has a random webhook secret, encrypted at rest.
- Telegram sends it in `x-telegram-bot-api-secret-token`.
- The handler rejects a missing or wrong secret with 403. Comparison uses
  `timingSafeEqualString`.
- The secret is not the bot token.
- Tested: a wrong secret is rejected.

## 4. Account-link security

- 256-bit random token; only SHA-256 hash stored.
- 10-minute expiry.
- Atomic single-use: `UPDATE ... WHERE consumed_at IS NULL AND expires_at > now()`.
- Tenant and bot must match the token row.
- The Lumo user must be active and an active workspace member at redemption time.
- Telegram identity is the numeric user id. Username is stored for display only.
- Tested: reuse, expiry, wrong bot, concurrent redemption, and no link created on failure.

## 5. Callback authorization

- Callback data is not authorization. `tc:<action>` is validated against the action catalog
  and then against the live role from `organization_members`.
- Approval callbacks require `tool.approve`; the execution id is re-checked in the tenant by
  `resumeAfterApproval`.
- Public users cannot reach approvals, documents or scans.
- Tested: member denied approvals; public user denied approvals; unknown action refused.

## 6. Impersonation and replay

- No linking by username, name or phone.
- Update id claimed once per bot before processing; a retry is ignored.
- Edited messages pass through the same path; the same update id is deduplicated.
- Link tokens cannot be replayed after consumption.

## 7. Rate limiting

- Global `/api` rate limit applies to the API.
- Public Telegram users get an in-memory per-user, per-bot limit (default 20/min).
- Linked users are constrained by role permissions, usage budgets and tool approvals.
- Limitation: the counter is per process. Use a shared store before horizontal scaling.

## 8. Group access

- Disabled by default.
- Requires `allow_groups = true` and a group row with status `allowed`.
- A linked private chat does not grant group permissions.
- Sensitive actions are refused in groups.
- Group chat id must be numeric.

## 9. Conversation isolation

- `external_ref = tc_bot_<botId>_<chatId>`.
- Conversation belongs to one agent and one organization.
- Public and linked users never share a conversation because the chat id differs.
- Existing RLS covers `conversations` and `messages`.

## 10. Agent and tool authorization

- Bot agent must belong to the same workspace (checked on connect and on reassignment).
- Agent runs through `runAgentTurn` with the existing tenant provider, tools, approvals,
  metering and audit.
- Public users run with `allowedToolKeys: []`, so model tool calls cannot execute.
- Approval enforcement is unchanged.

## 11. File handling

- Downloads use `getFile` and the Telegram file endpoint with the bot token.
- Size is checked against `MAX_UPLOAD_MB`.
- The existing document engine validates the format signature before processing.
- Files stay in private tenant storage; no public URL is exposed.
- Not integrated: antivirus/malware scanning. This is documented, not simulated.

## 12. Prompt injection

- Extracted document text is appended as user content, not as system instructions.
- The agent system prompt already tells the model to treat files as data.
- Telegram user text cannot change permissions; authorization happens outside the model.
- Tool execution still requires the existing authorization and approvals.

## 13. Secret redaction and logging

- Tokens are never logged. Errors store Telegram's description, not the URL with the token.
- Webhook payloads are not stored; only update id, kind, status and error.
- Activity logs store action, status and a short detail.

## 14. Audit

- `audit_logs`: bot connect, token rotation, pause, disconnect, agent assignment, menu publish,
  access policy changes, link revoke, platform actions.
- `telegram_activity_logs`: commands, actions, denials, approvals, link events, webhook errors.

## 15. Suspension

- A paused bot returns `ignored` before any update processing.
- A disconnected bot has no active row in webhook lookup.
- A suspended workspace fails the availability check before processing.
- Platform owner suspension sets the same status, so execution stops immediately.

## Residual risks

1. `TELEGRAM_API_BASE` can point at a local Bot API server. It is an operator setting, not a
   user setting; it is documented and defaults to the official API.
2. In-memory public rate limiting does not coordinate across processes.
3. No retention job for webhook events and activity rows.
4. No malware scanner.
5. The legacy deployment Telegram bot still has the audit defects listed in
   `TELEGRAM_ARCHITECTURE_AUDIT.md` and is not protected by the new checks.
