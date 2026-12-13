# Client onboarding report

## Implemented

- Owner creates an invitation: `POST /api/delivery/deployments/:id/invites` → `https://<app>/onboard/<token>` (7 days default, 1–30 configurable).
- `GET /api/public/delivery/onboarding/:token` — works without a Lumo account, shows agent, client, required/recommended integrations and permission summary. Returns `usable` and an honest reason when expired/revoked/completed.
- `POST .../verify` — records the email, creates or reuses a `client_identities` row, verifies an email code when one is supplied.
- `POST .../complete` — marks the session complete, ensures a link channel exists, issues an HttpOnly link session and returns the chat URL.
- `src/pages/onboard.tsx` — four steps: verify, connect services, review permissions, start chatting.
- Invitations can be listed and revoked from the delivery API.
- On completion the browser lands on `/a/<key>` already signed in.

## Verified

- Invitation opens without an account.
- Verification succeeds and reports `emailVerificationSkipped: true` when no mail provider is configured (honest, not a fake success).
- Completion returns a channel key.
- The onboarding cookie can chat immediately and is marked `verified: true`.
- That verified identity can approve a sensitive action.

## Not implemented / limitations

- **Client-owned OAuth connections are not implemented.** "Connect services" displays the required list and explains that connections are authorised from the workspace that owns them. Per-client Gmail/Calendar credentials would need a new credential scope and consent flow.
- An invitation proves possession of the link. Email ownership is only proven when a mail provider is configured and the code is entered.
- Required integrations are a display list from `settings.requiredIntegrations`; they are not enforced as a gate.
- No self-service re-invite or password reset for the client.
