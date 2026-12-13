# Website widget report

## Implemented

- `POST /api/delivery/deployments/:id/channels` with `channel: 'widget'` and `allowedDomains`.
- `GET /api/public/delivery/widget/:key/config` — origin/referer must match an allowed domain (exact or subdomain), else `403 widget_domain_denied`.
- `POST /api/public/delivery/widget/:key/chat` — same origin check, then gateway with an anonymous visitor id.
- Anonymous visitors are never verified and receive **zero tools**, so no Gmail, calendar, browser session or private file access.
- Visitor conversations are keyed by `visitorId` and cannot read another conversation (the id must have `channel_messages` rows for this channel).
- `src/pages/public-chat.tsx` is now a real chat page used by `/embed/:key` (widget iframe) and `/chat/:key` (old links).
- Existing `/widget.js` loader works with `data-agent-key`; it loads `/embed/<key>`.

## Verified (`tests/delivery.test.ts`)

- Config rejected for `evil-site.test`, accepted for `client-site.test`.
- Chat rejected for an unlisted origin (403).
- Chat from the allowed origin returns a real agent reply.
- Response marks the visitor `verified: false`.
- Both link and widget messages are recorded against the same deployment.
- The anonymous widget visitor cannot execute the agent's approval-gated tool (0 executions).

## Not verified

- The script tag was not loaded on an external production website in this environment; the endpoints and iframe page are verified locally.
- The `data-agent` attribute mentioned in some docs is not supported; use `data-agent-key`.
- Visual customization beyond accent colour, label, greeting and position is not implemented.

## Known limitations

- If `allowedDomains` is empty the widget accepts any origin. Set domains for production widgets.
- File upload and voice input in the widget are not implemented.
- Signed identity assertions for logged-in customers on the business website are not implemented; visitors stay anonymous.
