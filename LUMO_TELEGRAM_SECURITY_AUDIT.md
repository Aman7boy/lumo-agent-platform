# LUMO Telegram Security Audit

Date: 2026-12-21
Scope: Telegram platform upgrade (multi-tenant bots, links, menus, skills, approvals, webhook gateway).

## 1. Trust boundary

Every incoming Telegram update is untrusted input. It must resolve to an authorized linked Lumo user, workspace and agent before anything runs.

Order of checks in `receiveWebhook` / `handleUpdate` (`server/services/telegram-center.ts`):

1. **Webhook secret**: request must carry `X-Telegram-Bot-Api-Secret-Token` matching the bot's stored secret. A wrong or missing secret is rejected (`403`/ignored) before any update claim. The secret is separate from the bot token.
2. **Bot lookup**: bot must exist and be `active`. Paused or disconnected bots ignore updates.
3. **Update deduplication**: `(bot_id, update_id)` is unique in `telegram_webhook_events`. A Telegram retry or double delivery cannot execute the same update twice. The first claim is atomic (`ON CONFLICT DO NOTHING`); concurrency is safe.
4. **Identity resolution**: numeric Telegram `from.id` is matched to `telegram_user_links` (`bot_id`, `telegram_user_id`, `status = 'active'`). Telegram usernames are never used as identity. For the platform bot, the link row gives `org_id` and optional `agent_id` from the one-time token.
5. **Link/token checks**: link tokens are hashed at rest, single-use, short-lived, bound to bot/org/agent/language, and cannot be redeemed for another bot. Reuse, expiry and cross-bot use are rejected.
6. **Workspace authorization**: the linked Lumo user's membership and role in the workspace are loaded on every update. Suspended access, inactive membership and inactive workspace block the request. Role permissions are checked with `actionAllowed` for every command, menu action, skill, callback and approval.
7. **Execution authorization**: tools still go through the existing tool engine permission and approval checks; agents go through the existing runtime.

## 2. Tenant isolation

- Workspace APIs use `requireAuth`, `requireOrg` and `withTenant`; every query is scoped by `org_id`.
- Row level security is enabled and forced on `telegram_skill_settings`, `telegram_approval_decisions` and `telegram_notification_preferences`, with policy `org_id = app_current_org() OR app_is_platform_admin()`.
- Existing Telegram tables keep their `org_id` RLS policies. The platform bot row has `org_id NULL`; it is not returned by workspace bot queries. Workspace `/api/telegram/*` routes cannot modify platform bot rows; a test checks this.
- The platform admin is the only role that can connect, test, replace or disconnect the platform bot via `/api/admin/telegram/platform-bot`.
- Cross-tenant bot access is tested: a second workspace cannot read or manage another workspace's bot, and cannot assign it to its own agent.
- Voice/file storage uses the workspace-scoped OCR service with `org_id`.

## 3. Secrets and credentials

- Bot tokens are verified with Telegram `getMe` before storage and encrypted with the existing `encryptSecret` helper. They are never returned in API responses; only a masked hint is exposed.
- Webhook secrets are generated with random bytes and stored encrypted.
- Link tokens are stored only as a SHA-256 hash.
- Token rotation rejects a token for another bot identity.

## 4. Approvals security

- Approve/Reject/View details callbacks require a linked workspace user with `tool.approve`. A member without it gets `approval.denied` and no decision row is created.
- Approval expiry is enforced by `resumeAfterApproval`: expired executions are closed as rejected and cannot be approved later.
- One decision per execution is enforced by `telegram_approval_decisions UNIQUE (execution_id)`. A double tap or duplicate callback receives `approval.alreadyHandled` and cannot run the action again.
- An approval ID is a validated UUID and belongs to the workspace; the action runs through the existing approval engine bound to the exact execution.
- Approval attempts, denials, duplicates and results are written to Telegram activity logs.

## 5. Menu and skill authorization

- Menu validation rejects actions without a server handler and does not accept client-supplied permission values.
- Menu preview has a public mode that hides internal actions.
- Skills are built only from real enabled agent tools and implemented built-in actions.
- Skill role visibility is enforced on `/skills`, `/run` and menu buttons, not only hidden in the UI.
- Reply keyboard labels go through the same server-side action and permission resolution as inline buttons.
- Hiding a button is never treated as authorization.

## 6. Data exposure

- Workspace activity endpoints return sanitized event metadata (action, status, short detail, Telegram numeric id); they do not return confidential chat bodies.
- Platform admin event listing selects event metadata only (`id`, `bot_id`, `update_id`, `kind`, `status`, `attempts`, `error`, timestamps, bot username, org name). Stored webhook payloads are not returned by that endpoint.
- Stored failed-event payloads are cleared after successful retry (`payload = NULL`), so message content is not kept after processing.
- Conversation history is available only through workspace-scoped conversation endpoints with existing permissions.

## 7. Reliability controls with security impact

- Rate limiting per Telegram user (`TELEGRAM_USER_RATE_LIMIT`, default 60 per window) prevents message flooding and tool abuse; tested.
- Retry policy caps attempts (`TELEGRAM_RETRY_MAX_ATTEMPTS`, default 5) and uses `next_attempt_at`; events at max attempts are not retried.
- Processed, duplicate, paused and invalid-secret deliveries return without executing handlers.
- Edited messages are not executed as a new message. Video messages are politely refused.

## 8. Tests that verify security properties

All in `tests/telegram-center.test.ts` (mocked Telegram HTTP API, real PostgreSQL):
- Wrong webhook secret rejected; duplicate `update_id` ignored.
- Unlinked private user cannot use internal tools; must link first.
- Link token single-use, expiry, wrong bot, concurrent redemption exactly once.
- Cross-tenant bot read/write denied; RLS hides other tenant bot; audit table isolation.
- Platform bot cannot be managed through workspace API; unlinked platform user gets linking instructions only.
- Member without `tool.approve` denied; approval list/detail limited to approvers; expired approval blocked; decision recorded once; duplicate callback rejected.
- Menu validation, skill role visibility, unimplemented skill rejected, member blocked from restricted skill.
- Rate limiting triggers.
- Disconnecting revokes all active links.
- Platform disconnect revokes links.

## 9. Residual risks and limitations

- **No independent live Telegram test**: webhook/header handling is tested with the local mock and direct `receiveWebhook`; a live Telegram delivery test with a public HTTPS endpoint remains to be done with real credentials.
- **Platform admin trust**: platform admins can switch bot status and read non-content event metadata. Protect platform admin accounts with the existing auth controls.
- **Encryption key management**: bot token safety depends on the existing secret key and its rotation procedure. Key rotation is outside this change.
- **Rate limit state**: implemented in the database/engine as configured; behind multiple instances it relies on shared PostgreSQL state, which is the existing deployment model.
- **No automated secret scanning or penetration test** was performed in this environment.
