# Integration Implementation Report — Lumo

Date: 2026-12-12 · Companion to `INTEGRATION_INFRASTRUCTURE_AUDIT.md`

## Existing functionality retained

- AES-256-GCM credential encryption (`server/lib/crypto.ts`), tenant RLS via
  `withTenant`, OAuth 2.0 + PKCE state management, Composio v3.1 client with
  `x-api-key`, tool engine with approval gating, execution logging, usage
  metering, custom REST actions with SSRF protection, and the platform-owner
  enable/disable controls. The rebuild fixes defects in this foundation; it
  does not replace working parts.

## Fake / placeholder behaviour removed

1. **Overclaimed capabilities.** The seeded catalogue advertised operations no
   connector implements (e.g. Telegram `receive_message`, Gmail `read_email`,
   Drive `download_file`, Shopify `products`). The API now derives the
   user-visible capability list from implemented connector operations, and
   migration `026` corrects the stored column.
2. **Silently dropped `configSchema`.** `listCatalog` returned `configSchema:
   []` for every provider, so credential forms could never be built from the
   real schema. The stored schema is now passed through (empty only for OAuth
   providers, which do not take user credentials).
3. **Custom API auth headers stripped before sending.** `buildActionRequest`
   returned the display-filtered header set and execution sent that; auth
   headers never reached the provider. Request building now returns real
   `headers` for sending plus separate `safeHeaders` for display only.
4. **Custom REST connector ignored bearer/api_key/basic modes.** Only legacy
   `auth_header`/`auth_value` pair was sent. `customRestHeaders()` now applies
   bearer, api_key (configurable header), and basic auth.
5. **Dead duplicate integrations router.** `server/routes/tools.ts` exported an
   unmounted second `integrationsRouter` with different test/disconnect paths.
   Removed; the single mounted router in `server/routes/integrations.ts` is the
   only integration API. The tools page was calling the dead router's paths and
   now calls the real ones.
6. **Hardcoded Composio ownership.** The Composio start route always used
   `org_workspace` and ignored the caller. It now accepts a validated
   `connectionScope` (`personal` / `org_member` / `org_workspace`), resolves the
   caller's organization membership for `org_member`, and passes the real user
   id/address correctly.
7. **Metadata JSON crash risk.** `JSON.parse(credential.metadata…)` threw when
   pg returned the jsonb object. All readers now use `parseMetadata()`.
8. **Execution log argument leakage.** `listIntegrationExecutions` returned raw
   `arguments`. It now returns argument key names only (`argumentKeys`).
9. **Composio execution defaulted to success.** A response with no explicit
   `successful` flag was treated as success. Success is now strict.
10. **Swallowed Composio catalogue errors.** Failures were silently dropped;
    the last error is now recorded and surfaced in diagnostics.

## Backend services implemented / repaired

- `server/lib/composio.ts`: permission-aware error hints
  (`APIKey_InsufficientPermissions`), cursor pagination for toolkits/tools,
  `outputParameters` and `risk` classification on tools, documented
  `DELETE /connected_accounts/{id}?revoke_on_delete=true` with revoke fallback,
  `probeComposioAccess()` diagnostic, strict execution success.
- `server/services/integration-center.ts`: `parseMetadata`, `ConnectionScope`
  handling, truthful `availability` derivation
  (`available` / `configuration_required` / `not_configured` / `disabled` /
  `unavailable`), capabilities forced from implemented operations, connection
  scope + token expiry in connection views, `getProviderDiagnostics()` and
  `diagnostics()` services.
- `server/services/integrations.ts`: custom REST auth modes, real
  `configSchema`/`configured`/`availability` passthrough.
- `server/routes/integrations.ts`: `GET /integrations/diagnostics` and
  `GET /integrations/:id/diagnostics`; scope-aware credential save, OAuth start,
  and Composio start.
- Dead router removed from `server/routes/tools.ts`.

## Frontend implemented

- `src/pages/integrations.tsx`: availability badges (Connected only when a
  verified connection exists), connection-scope picker, sort (name A–Z/Z–A,
  connected-first), pagination, and a Diagnostics tab (Composio probe result,
  per-provider missing env names, catalogue error).
- `src/pages/tools.tsx`: corrected test/disconnect endpoints, truthful
  availability badges, unavailable reasons shown whenever present.
- Agent builder, admin integrations page: no structural change needed; they
  already consumed the real catalog/tools APIs. No MCP UI added (no MCP client
  exists in the agent engine — classified not implemented in the audit).

## Database migrations

- `026_integration_scopes.sql`: `connection_scope` column on
  `integration_oauth_states` (backfilled default `org_workspace`), and
  correction of overclaimed seeded capabilities.

## Verified vs. not verified

Verified by the automated suite (see `INTEGRATION_TEST_REPORT.md`): metadata
object handling, custom REST auth header delivery to a mock provider, agent
assignment + real execution through the engine, execution-log redaction,
tenant isolation, disabled-provider blocking, diagnostics shape.

**Not verified live:** real OAuth against Google/Microsoft/Slack/Notion/
GitHub/HubSpot, real Composio linked accounts, and live provider tool
execution for any external service. No provider credentials are configured in
this environment (see Setup Guide). Composio key checks pass/fail based on
the key's permissions, which is reported honestly rather than hidden.

## Limitations

- Connection scope is recorded in credential metadata and OAuth state; it is
  not yet a separate credential column, and per-scope agent visibility
  enforcement beyond tenant isolation is planned work.
- Composio toolkit entries appear only when a Composio key with toolkit-read
  permission is configured; with the current read-limited key the catalogue
  honestly shows the stored providers only.
- MCP is not implemented (no client exists); no fake MCP page was added.
