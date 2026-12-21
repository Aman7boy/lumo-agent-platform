# Integration Security Review — Lumo

Date: 2026-12-12

## Credential storage

- Credentials and OAuth tokens are encrypted at rest with AES-256-GCM
  (`server/lib/crypto.ts`, key from `MASTER_KEY`/`ENCRYPTION_KEY` via config).
  No plaintext token columns exist.
- Credential material is never returned by any API: connection views expose
  metadata (account label, scope, status, expiry) only. A regression test
  asserts a saved secret value does not appear in responses.
- Keys are read from server environment only (`COMPOSIO_API_KEY`, provider
  `*_CLIENT_ID/SECRET`); never logged, never sent to the browser. Diagnostics
  expose only missing variable *names* and booleans.

## Tenant and owner scoping

- All tenant queries go through `withTenant()` (PostgreSQL RLS). Tests verify
  a second tenant sees zero connections/activity and cannot test or disconnect
  another tenant's connection.
- Each connection records an explicit scope (`personal`, `org_member`,
  `org_workspace`) in credential metadata; OAuth state persists the scope in
  its own column (`026_integration_scopes.sql`). Composio connected accounts
  are keyed per Lumo user id derived from tenant + scope + user/member, so
  organizations never share a Composio account.
- The platform owner has no ambient access to customer credentials: admin
  endpoints return aggregates/health only, and owner enable/disable does not
  fall back to any platform credential. Existing connections of a disabled
  provider are blocked from new saves and execution paths re-check usability.

## OAuth hardening

- Authorization-code flow with PKCE (`createPkcePair`), 32-byte random state
  stored hashed (`sha256`), 10-minute expiry, single-use consumption, and
  rejection of replayed/unknown state (tested).
- Callback trusts only the state record, not the browser session; error
  parameters are surfaced without leaking internals.

## Custom API / SSRF

- `assertSafeUrl`/`safeFetch` block cloud-metadata hosts, private/link-local
  ranges by default (`SSRF_ALLOW_PRIVATE=1` is a test-only opt-in), revalidate
  redirects, and action paths cannot smuggle absolute URLs (tested: metadata
  URL action creation returns 400; absolute path returns 400).
- Request preview separates real headers from `safeHeaders` display copies so
  secrets are not rendered.

## Execution logging

- Execution history no longer returns raw `arguments` — only argument key
  names (`argumentKeys`) and the credential id. Secrets are redacted before
  storage (existing behaviour, now also covered by a no-raw-values test).
- Tool execution re-checks agent assignment (`executeIntegrationOperation`),
  schema validation, approval gating, and `allowTools` permission in the tool
  engine before any provider call. Composio success is strict: an error
  payload without explicit success is a failure, never a fake success.

## Residual risks / honest gaps

- Scope is currently enforced at tenant level plus metadata recording; a
  dedicated scope column on credentials and per-scope visibility rules for
  `personal` connections (hide from other org members) are recommended next
  hardening steps and are not claimed complete.
- The configured Composio key in this environment lacks `connected_accounts`
  write permission; the system now reports this via permission hints instead
  of treating the key as fully operational.
- Rate limiting, retries with backoff, and idempotency keys for write
  operations are not yet implemented in the integration layer; provider
  errors are surfaced truthfully instead.
