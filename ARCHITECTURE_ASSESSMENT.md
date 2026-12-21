# Lumo Centralized Runtime — Architecture Assessment

Date: 2026-12-15

This assessment was written before any code change for the centralized runtime request.

## 1. Current stack (verified in code)

- **Backend:** Node.js, Express 4, TypeScript (`server/`).
- **Frontend:** React 19 + Vite (`src/`), React Query, React Router.
- **Database:** PostgreSQL (Neon in production, PGlite in local/test) with raw SQL migrations `server/db/migrations/001…032.sql`.
- **Auth:** Lumo's own session auth: opaque `nexus_session` HttpOnly cookie, `sessions` table, CSRF token derived from the session. **BetterAuth is not present in this repository.** The working session auth is preserved and no auth library is added.
- **Tenant isolation:** `organizations.id` is the workspace id. Every tenant query runs through `withTenant({ orgId })`, sets `SET LOCAL ROLE nexus_app` and `app.org_id`, and Postgres RLS (migration `007_rls.sql`, extended in later migrations). Services also filter by `org_id` explicitly.
- **Agent runtime:** `server/services/chat.ts` → `agentStream` / `runAgentTurn` → `getAgentRuntime` → provider adapter streaming → tool engine → Integration Gateway. All agent execution already happens on the Lumo backend.
- **Integrations:** workspace-owned connections; agents consume them through `agent_integration_permissions` and `executeViaGateway`. No agent holds a token or connection id.
- **Usage:** `usage_records` per workspace (tokens, tools, voice, embeddings, storage).
- **Jobs and webhooks:** DB-polled worker `server/services/jobs.ts` (`FOR UPDATE SKIP LOCKED`), workspace-scoped outbound webhooks `server/services/webhooks.ts`.
- **Owner console:** `/api/admin/*` guarded by `requireAuth + requirePlatformAdmin`; UI `/app/admin/*` with `AdminTabs`.
- **Existing public API:** `/api/v1` with hashed workspace API keys (`api_keys`) and scopes.

## 2. Reusable modules

| Need | Existing module to reuse |
|---|---|
| Session auth, CSRF, tenant context | `server/middleware/auth.ts`, `server/services/auth.ts` |
| RLS transaction wrapper | `server/db/index.ts` (`withTenant`, `withPlatform`) |
| Agent runtime + streaming | `server/services/agents.ts`, `server/services/chat.ts` |
| Conversation persistence | `server/services/conversations.ts` |
| Tools + permissions + approvals | `server/services/tool-engine.ts`, `integration-gateway.ts` |
| File/document extraction + indexing | `server/services/knowledge.ts` (`addFileSource`, `addTextSource`, background `knowledge.process`) and OCR service |
| Usage and quotas | `server/services/usage.ts` |
| Workspace webhooks + jobs | `server/services/webhooks.ts`, `server/services/jobs.ts` |
| Owner console | `server/routes/admin.ts`, `server/services/admin-console.ts`, `src/pages/admin*.tsx` |
| Secrets/crypto helpers | `server/lib/crypto.ts` (`sha256`, `encryptSecret`, `decryptSecret`, `randomToken`) |
| Error envelope | `server/lib/errors.ts` (`ApiError`, `{ error: { code, reason, message, requestId } }`) |

## 3. Gaps for the requested centralized runtime

1. No application registry: no record of an external client app, its domain, environment, assigned agents or allowed capabilities.
2. No server-to-server application credentials: no hashed client secret, no short-lived access token, no rotation/revocation lifecycle.
3. No application-scoped runtime API. `/api/v1` keys belong to the workspace and are not bound to an application, a domain or an assigned-agent allowlist.
4. Conversations and knowledge sources are workspace-scoped only. Two client applications in the same workspace need separation, so an app cannot read another app's conversations or uploaded files.
5. No per-application usage ledger (provider/model, tokens, requests, tool executions, file processing, duration, estimated provider cost).
6. Owner console has no centralized runtime section: no app list, assignments, auth failures, rate-limit events or credential rotation history, and no owner revoke for an app.
7. Existing outbound webhook/job path is tenant-scoped, but there is no application-level request log to prove auth failures and rate limiting.

## 4. Design decisions

### Identity and credentials
- New tables (migration `033_client_runtime.sql`):
  - `client_applications` (workspace-owned, name, domain hostname, environment, status, allowed capabilities).
  - `client_application_agents` (application × assigned agent allowlist).
  - `client_application_credentials` (hashed secret, `client_id`, prefix, status, `rotated_from`, revoked metadata). Old rows stay as rotation history.
  - `application_hosting_events` (domain/environment handover records).
  - `runtime_requests` (one row per `/api/v2` request for volume, failed requests, auth failures and rate-limit events).
  - `application_usage_events` (append-only; grant SELECT/INSERT only to `nexus_app`).
- **Permanent secrets never go in frontend JavaScript.** A client app server exchanges `clientId + clientSecret` at `POST /api/v2/auth/token` for a signed HMAC bearer token valid for 15 minutes.
- Every `/api/v2` request re-reads the credential, application and workspace row. Revoking or rotating a credential stops old tokens immediately, not at token expiry.
- The token contains no trusted `tenant_id` or `agent_id` decision: the route resolves workspace, app status, credential status, capability and assigned-agent allowlist from the database.
- Domain check: if an `Origin` or `Referer` header exists, its host must equal the app domain or be a subdomain of it. Missing origin is allowed only because server-to-server calls carry a secret; a browser origin from another domain is rejected. Forwarded host headers are ignored for this check.

### Runtime API (`/api/v2`)
- `POST /auth/token` — exchange app credentials for a short-lived token.
- `GET /agents`, `GET /agents/:agentId` — assigned agent discovery, no instructions or secrets.
- `GET /conversations`, `POST /conversations`, `GET /conversations/:id`, `POST /conversations/:id/messages` (JSON or SSE stream), `GET /conversations/:id/messages`.
- `POST /tools/:toolKey/execute` — executes only a tool enabled on an assigned agent, through the existing tool engine and Integration Gateway.
- `POST /files`, `GET /files/:id` — upload text/base64/multipart file into workspace knowledge processing using the existing extraction/indexing pipeline; files carry `application_id`.
- `GET /usage`, `GET /status` — app-scoped usage and runtime status.

### Isolation
- All runtime data queries run through `withTenant(orgId)` and RLS, and also filter by `application_id` and/or assigned agent.
- `conversations.application_id` isolates app conversations. `knowledge_sources.application_id` isolates app files.
- Background file processing keeps `orgId` in the job payload and uses `withTenant`; existing outbound webhooks and job deliveries remain workspace-scoped.
- Cross-tenant or cross-app reads return 404, not data.

### Hosting handover
- `POST /api/applications/:id/handover` updates environment/domain, records a hosting event and optionally rotates credentials (default: rotate). It returns a manifest with Lumo base URL, `/api/v2` path, token URL, application id, assigned agent ids and the new credential (secret shown once). It does **not** deploy code and does not touch agents, conversations, memory, integrations or the database. This makes independent hosting a configuration change only.

### Owner console
- `GET /api/admin/runtime` returns active tenants, apps, assignments, connectivity/request volume, AI usage/cost, failed requests, auth failures, rate-limit events, suspended apps, and credential creation/rotation history.
- `POST /api/admin/runtime/applications/:id/revoke` revokes an app and all active credentials, writes an audit log, and leaves the workspace and agents untouched.
- New UI `/app/admin/runtime` with a new `AdminTabs` entry.

### Tenant registry
- New `/api/applications` routes (OWNER/ADMIN) and a workspace page `/app/applications` for creating apps, assigning agents, rotating/revoking credentials and configuring handover. Secrets are shown once, never listed.

### Billing/usage
- `application_usage_events` records provider/model, tokens, tool executions, file processing, duration and estimated provider cost, separated by workspace and application. Estimation uses a static published-rate table (`server/lib/model-pricing.ts`), labelled as an estimate.
- API request volume comes from `runtime_requests`. Client applications have no endpoint to update or delete usage rows; `nexus_app` has only SELECT/INSERT on the ledger.

## 5. Phases

1. Migration `033`, model pricing helper, runtime token helper.
2. Application registry service + tenant routes + RBAC permissions.
3. Runtime v2 auth middleware, agent/conversation/streaming/tool/file/usage routes, request logging.
4. Owner runtime service/routes and console page; tenant applications page.
5. Integration/security test suite (`tests/runtime.test.ts`) covering the 10 acceptance criteria; run typecheck, existing API tests, runtime tests, build.
6. Final report.

## 6. Known constraints and non-goals

- No Convex/Supabase migration, no rewrite of working modules, no fake integrations or simulated deployments.
- BetterAuth is not installed; the existing session auth is preserved because replacing it would risk current owner security and is not required for the runtime API.
- Handover configures DNS/domain and credentials; actual Hostinger deployment is done by the customer. No deployment API is faked.
- Provider cost values are estimates from a static table; unmapped models report 0 cost until the table is extended.
