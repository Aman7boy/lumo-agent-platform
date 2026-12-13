# Private agent link report

## Implemented and verified

- `POST /api/delivery/deployments/:id/channels` with `channel: 'link'`.
- Access modes: invite, password, otp/magic link, account, public.
- `GET /api/public/delivery/links/:key` returns branding only. No internal ids, no agent config, no secrets.
- `POST /api/public/delivery/links/:key/unlock` verifies a scrypt password and issues an HttpOnly `lumo_link` session cookie (14 days).
- `POST /api/public/delivery/links/:key/otp` and `/otp/verify` issue and verify hashed email codes.
- `POST /api/public/delivery/links/:key/chat` runs the real agent through the channel gateway.
- `GET /api/public/delivery/links/:key/history` returns the bound conversation only; an unknown conversation id returns an empty list.
- `DELETE /api/public/delivery/links/:key/session` revokes the session.
- Pausing the deployment or suspending the client makes the link return 404 immediately.
- Client page: `src/pages/client-agent.tsx`, routed at `/a/:key`. Shows agent name, avatar, greeting, chat, approval instructions, sign-out. No builder or admin surfaces.

## Verified by test (`tests/delivery.test.ts`, 61 checks)

- Locked link refuses chat (401 `link_locked`).
- Wrong password rejected (401).
- Correct password unlocks.
- Chat returns a real model reply through `runAgentTurn`.
- History stores the turn.
- Sign-out makes the old cookie stop working.
- Suspended client and paused deployment both block access.
- Suspended/unlock paths keep returning honest errors.

## Not verified

- Email deliveries for OTP/magic link: no `RESEND_API_KEY` in this environment.
- Password reset flow for a client who loses the password. The owner can set a new password on the channel; this is not a self-service flow.
- Voice input and file upload on the link page are not implemented.

## Known limitations

- One `lumo_link` cookie per browser. Opening two different agent links at once keeps only the newest session.
- Public links are blocked unless the deployment has `settings.publicAgent = true`; this prevents a personal agent from being shared by accident.
