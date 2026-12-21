# Composio Security Report

## 1. Platform key handling

- The Composio project API key is stored encrypted in
  `platform_composio_settings.api_key_enc` (AES via the existing secret
  encryption helper). Responses only ever contain a masked hint
  (`••••••••last4`). Tests assert the raw key never appears in any settings,
  catalog or tools response.
- The key is used server-side only (`x-api-key` header from
  `server/lib/composio.ts`). It is never sent to the browser, never put in a
  tool schema, and never exposed to the model.
- Save, clear and webhook-sync actions write audit entries
  (`platform.composio_settings_saved`, `platform.composio_credentials_cleared`,
  `platform.composio_webhook_subscription_synced`) with actor and IP.
- Only platform administrators can read or change these settings
  (`requirePlatformAdmin`); a normal user gets 403 (tested).

## 2. Customer OAuth tokens

- Customer authorizations are managed by Composio. Lumo stores only the
  connected-account reference and ownership metadata; provider access tokens
  stay inside Composio and are never returned to Lumo's API or the browser.
- The `user_id` sent to Composio is derived server-side from the tenant and
  scope (`user_<id>`, `org_<org>:member_<id>`,
  `org_<org>:integration_<slug>`). On callback, Lumo fetches the connected
  account and rejects it if the returned `user_id` does not match the
  expected owner for that tenant.

## 3. Tenant isolation

- Every integration row is read through `withTenant` (PostgreSQL RLS).
  Test evidence: tenant B cannot list tenant A's connection, and cannot read
  its actions (404).
- Execution re-validates tenant id, user id, agent id, credential id, toolkit
  and action, and permission scope on every call (`tool-engine.ts`). An agent
  can only call tools attached to it, and those tools are bound to the
  credential they were created from.
- The Platform Owner's account is never a fallback: there is no code path
  that substitutes another tenant's or the owner's connected account.

## 4. Approvals

- Bound to tenant, user, agent, tool, exact arguments and a 24-hour expiry.
- Expired pending approvals are auto-rejected by `resumeAfterApproval` and
  filtered out of `pendingApprovals`, so a stale approval can never execute.
- Write and unknown-risk actions default to approval; read actions default to
  auto. The builder's per-tool override is explicit and stored.

## 5. Webhooks

- Receiver mounted before authentication by design, but every delivery must
  carry `webhook-id`, `webhook-timestamp`, `webhook-signature`
  (`v1,<base64 HMAC-SHA256(secret, "{id}.{timestamp}.{rawBody}")>`) and pass a
  10-minute replay window. Verified against a local mock: valid signature
  accepted, wrong secret rejected (401), stale timestamp rejected (401).
- Expiry events mark the matched customer connection `error` and audit it;
  activation re-verifies. Trigger events are logged and acknowledged only.
- A missing webhook secret fails closed (401) rather than accepting posts.

## 6. Revocation

- Revoking a connection deletes the Composio connected account
  (`revoke_on_delete=true`) and sets `revoked_at`; action reads and execution
  then return 404/blocked (tested).

## 7. Known residual risks

- The platform key is a single project credential: anyone holding it can
  create links for any `user_id`. It is protected by encryption at rest,
  admin-only access and audit logs; rotate it in Composio if it ever leaks.
- Schema trust: action schemas come from Composio. Lumo validates arguments
  against them before execution, but a malicious toolkit definition could
  still ask for surprising arguments — approvals for write actions are the
  control.
- Webhook handling and OAuth callbacks are unauthenticated by necessity;
  both are protected by signature/state verification respectively.
