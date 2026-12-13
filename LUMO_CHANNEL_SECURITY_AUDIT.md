# Channel security audit

## Verified by test

| Risk | Control | Test result |
| --- | --- | --- |
| Anonymous link visitor runs tools | `allowedToolKeys: []` when no verified identity | Anonymous widget visitor produced 0 tool executions |
| Locked link used without a session | Session check before chat | 401 `link_locked` |
| Wrong link password | scrypt hash + timing-safe compare (awaited correctly) | 401 |
| Revoked session still usable | `revoked_at` checked on every resolve | 401 after sign-out |
| Cross-tenant deployment read | RLS + `org_id` filters | 404 for tenant B |
| Cross-tenant client read | same | 404 |
| Cross-tenant approvals | same | empty list |
| Client suspension | channel usability check | 404 |
| Paused deployment | channel usability check | 404 |
| Unsigned WhatsApp webhook | HMAC-SHA256 over raw body | bad/missing signature rejected; unknown key 404 |
| Replayed WhatsApp event | unique `(channel_id, event_id)` | duplicate returns `ignored` |
| Replayed Telegram update | unique `(channel_id, event_id)` | 409, no second turn |
| Fake Telegram connection | `getMe` before storage, status only active after `setWebhook` | invalid token rejected, no active channel |
| Unlisted widget domain | origin/referer allowlist | 403 `widget_domain_denied` |
| Approval replay | status must be `pending`, 15-minute expiry, decision recorded | re-use rejected |
| Approval by another identity | `delivery_approvals.identity_id` compared | refused |
| Secrets in API responses | `mapChannel` returns only public config; tokens encrypted | not present in responses |
| Internal ids in public link | public view has no ids | asserted |

## Design controls

- Access tokens are random 24–32 byte values; only SHA-256 hashes are stored (`client_access_sessions`, OTPs, invitations).
- Passwords use scrypt with a per-row salt.
- Provider secrets use `encryptSecret` (existing AES-GCM helper) and are never returned.
- Public endpoints are rate-limited (12 unlocks/min, 40 chats/min, global `/api` limiter).
- Messages and website content remain untrusted: the existing system prompt treats tool/page text as data.
- Every inbound message is bounded at 4000 characters.

## Gaps (not implemented)

- No per-channel IP allowlist or per-tenant message quota beyond the plan token/tool limits.
- No CSRF concern on public endpoints (no cookie-authenticated mutations); `lumo_link` is HttpOnly and SameSite=Lax.
- WhatsApp delivery-status callbacks are recorded but not used for retries/backoff.
- Abusive content moderation and spam scoring are not implemented.
- Conversation sharing across channels is controlled by a deployment setting; there is no per-identity opt-out UI yet.
