# Integration Test Report — Lumo

Date: 2026-12-12 · Command: `npx tsx tests/api.test.ts`
Result: **163 passed, 0 failed.** Server and client `tsc --noEmit` both pass.

## Classification of what was proven

| Class | Proven here |
|---|---|
| Unit / pure logic | Capability derivation equals implemented operations; availability enum membership; metadata object parsing paths exercised through credential save/test |
| Mocked provider | Custom REST action sends the real auth header to a local mock HTTP provider and returns its response; agent turn executes the assigned integration tool through the real engine against that mock |
| Database integration | Full API suite boots PGlite Postgres with all migrations (incl. `026`), RLS tenant isolation checks pass, cross-tenant connection/activity access returns empty/forbidden |
| Live provider API | **Not proven.** No live provider credentials configured in this environment |
| Real OAuth | **Not proven.** OAuth code paths are covered for invalid state, missing-config honest failure, and token storage shape only |
| End-to-end agent execution | Proven against the mock provider (assign → tool appears → chat executes → execution logged). Not proven against a real external service |

## Integration-specific checks (all passing)

- Integration catalog loads; custom REST connector reported implemented.
- Catalog capabilities match implemented operations (Telegram no longer claims
  `receive_message`).
- Every catalog entry carries a truthful `availability` value.
- Unconfigured OAuth (Gmail without Google client env) is not labelled
  `available`.
- Diagnostics endpoint returns per-provider state with no secret material.
- Saved credentials are never echoed in API responses.
- Custom API auth header (`x-test-key`) is actually received by the provider
  mock — regression test for the stripped-headers bug.
- Cloud metadata endpoints are blocked; absolute URLs cannot be smuggled into
  action paths.
- Assigned custom action becomes an agent tool and executes in a real agent
  turn; execution is logged.
- Execution log contains no credentials and no raw argument values.
- Invalid/replayed OAuth state is rejected; OAuth without provider
  credentials fails honestly (400).
- Platform owner can disable a provider globally; tenants then see it as
  disabled and cannot save new connections (403).
- Tenant B sees none of tenant A's connections/activity and cannot test or
  disconnect them.

## Composio note

Two environment-dependent checks were made explicit: when `COMPOSIO_API_KEY`
is present in the environment (it is, in this workspace) the suite no longer
asserts "not configured". The key currently returns
`APIKey_InsufficientPermissions` for `POST /connected_accounts/link`; that is a
key-permission limitation of the environment, surfaced by the new permission
hints, not a code pass. Live Composio connection/execution remains unverified
until a key with connected-accounts write permission is provided.

## Checks run

- `npx tsc -p tsconfig.json --noEmit` — pass
- `npx tsc -p tsconfig.client.json --noEmit` — pass
- `npx tsx tests/api.test.ts` — 163 passed, 0 failed

A mocked or key-validation success does not prove live execution; see the
classification table above.
