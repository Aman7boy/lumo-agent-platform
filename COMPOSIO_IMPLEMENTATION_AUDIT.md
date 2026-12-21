# Composio Implementation Audit

Date: 2026-12-13. Scope: existing Composio code in Lumo before this change.
Method: read `server/lib/composio.ts`, `server/services/integration-center.ts`,
`server/services/integrations.ts`, `server/services/tools.ts`,
`server/services/tool-engine.ts`, `server/services/chat.ts`,
`server/routes/integrations.ts`, `server/routes/admin.ts`,
`src/pages/integrations.tsx`, `src/pages/admin-integrations.tsx`,
`src/pages/agent-builder.tsx`, and the earlier `INTEGRATION_*.md` reports.

## 1. What already existed and worked

| Area | State before this change | Evidence |
|---|---|---|
| Composio API client | Working, v3.1 at `https://backend.composio.dev/api/v3.1`, `x-api-key` header, 15 s timeout, typed errors | `server/lib/composio.ts` |
| Toolkit discovery | Real: `GET /toolkits` and `GET /tools` from Composio, cached with a TTL | `integration-center.ts` catalog builder |
| Action schemas | Real input/output schemas from `GET /tools`, converted to agent tool schemas | `composioToolsFor`, `tool-engine.ts` conversion |
| Customer OAuth | Real connect-link flow: `POST /connected_accounts/link` with a per-tenant `user_id`, callback verifies with `GET /connected_accounts/:id` | `beginComposioConnect`, `completeComposioConnection` |
| Ownership scopes | `personal` → `user_<id>`; `org_member` → `org_<org>:member_<id>`; `org_workspace` → `org_<org>:integration_<slug>` | `composioUserId()` |
| Tenant isolation | PostgreSQL RLS via `withTenant`; cross-tenant connection lookups return nothing | `server/db`, integration service |
| Agent tool assignment | Enabled actions become real `tools` rows (`kind = 'integration'`) bound to one credential; agents attach them with per-tool approval flags | `setComposioActions`, `agent_tools` |
| Runtime execution | Tool engine validates tenant, agent assignment, permission scope, then executes; approvals pause the run | `tool-engine.ts`, `chat.ts` |
| Revocation | Deletes the Composio connected account and revokes the local credential; execution checks `revoked_at` | `revokeConnection` |
| Audit trail | Connections, assignments, executions and approvals are audited | `recordAudit` calls |

No fake toolkits or placeholder actions were found. The catalog lists only
toolkits Composio returns, and only actions Composio returns for a toolkit can
be enabled.

## 2. What was missing or broken

| # | Gap | Severity | Fix in this change |
|---|---|---|---|
| 1 | No platform configuration UI or storage. The API key could only come from `COMPOSIO_API_KEY`; the owner console showed only a badge derived from whether a key existed | Blocked the required owner-console configuration | Encrypted `platform_composio_settings` table (migration 029), settings store with environment fallback, admin GET/PATCH/POST-test endpoints, and a full settings card in the owner console |
| 2 | No webhook receiver. Expiry/revocation events from Composio were ignored, so stale connections stayed "connected" | Data correctness | `POST /api/integrations/composio/webhook` with HMAC verification and lifecycle handling |
| 3 | Approvals had no expiration. A pending approval could be resumed days later | Security | 24-hour `approval_expires_at`; expired approvals auto-reject and leave the pending list |
| 4 | Approval default did not consider action risk. A read action and a send action behaved the same unless the builder changed them | Usability/safety | Risk-based default: `read` runs automatically, `write`/`unknown` require approval; explicit builder choice still wins |
| 5 | Agent Builder had no "Tools & Integrations" section. Integration tools appeared only as generic rows in the flat Tools list | Missing required UX | Dedicated section: pick a connected account, tick exact actions (with risk badges), save, then attach tools per agent |
| 6 | Integration Center had no catalog refresh control | Minor | "Refresh catalog" button re-fetches the real toolkit list |
| 7 | Settings cache discarded database settings after a 15 s TTL and fell back to environment, so a key saved in the console could stop working minutes later | Bug (introduced with the settings store) | Cache now keeps the last DB-backed snapshot; invalidation marks it stale for the next async read instead of dropping it |
| 8 | `completeComposioConnection` bound the wrong parameter (`account.status` into `account_label`, and `$3` had no matching parameter): on PGlite it failed with "could not determine data type of parameter $2", leaving connections stuck at `pending` | Bug (pre-existing) | Fixed parameter binding; verified by the new test suite |
| 9 | `listTools` stripped integration tool config down to `credentialId`, so the builder could not show toolkit/action/risk for an assigned action | Minor | Config projection now includes provider, toolkit, tool slug, risk, integration id — never secrets |

## 3. What was deliberately not changed

- OAuth ownership derivation, execution pipeline, approval binding, RLS, and
  the Integration Center UX were kept. They already satisfied Phases 4, 6, 7
  and 9; this change repaired and completed around them.
- No new architecture, no Convex, no Supabase. Node/Express/TypeScript/React
  19/PostgreSQL (Neon or local PGlite) unchanged.
- Trigger-based agents remain acknowledged-but-not-executed: the webhook
  handler logs `composio.trigger.disabled` and other trigger events without
  inventing agent behaviour that does not exist.

## 4. Verified live before coding

With a real Composio project key (never printed or stored in the repo):
`GET /toolkits?limit=1` → 200 (Gmail present, 61 tools claimed),
`GET /connected_accounts?user_ids=probe` → 200, `GET /webhook_subscriptions`
→ 200 (empty list). These probes justify the v3.1 paths used by the client.

## 5. Remaining known limits

- A Composio project key needs the `connected_accounts` create permission for
  customer connects (seen in earlier reports: 403 on link creation). The
  owner console now surfaces this as Authentication Failed with the reason.
- `syncComposioConnection` trusts a non-`ACTIVE` status to mark `pending`;
  expiry is also reported by webhook. Both paths are covered.
- Live customer OAuth and live Gmail execution require a human-authorized
  Google account; see `COMPOSIO_TEST_REPORT.md` for the exact manual steps.
