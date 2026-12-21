# Lumo Centralized Multi-Tenant Runtime — Delivery Report

Date: 2026-12-15

This report covers the centralized runtime for independently hosted client applications. The existing Node/Express/TypeScript, React 19, PostgreSQL/Neon, session authentication, agents, integrations, tools, security and owner console code were preserved. No Convex, Supabase, or new auth library was added.

## 1. Implemented features

### Application Registry (per workspace/tenant)
- Workspace page: `/app/applications` ("Client apps" in the sidebar).
- API base: `/api/applications` (session auth, CSRF, tenant context, RBAC).
- Each application stores:
  - name and unique workspace slug
  - normalized domain hostname
  - environment (`development`, `staging`, `production`)
  - status (`active`, `suspended`, `revoked`)
  - allowed capabilities: `agents:read`, `chat`, `conversations:read`, `tools:execute`, `documents:process`, `usage:read`
  - assigned agent IDs (allowlist, always verified against the same workspace)
- Credentials:
  - `clientId` (`app_...`) and one-time `clientSecret` (`lumo_app_...`)
  - only a SHA-256 hash and a short prefix are stored; the secret is never returned again
  - creation, rotation, single-credential revocation and application revocation
  - old credential rows remain as rotation/revocation history
  - permanent secrets are returned only to the authenticated workspace API; they are never included in application list/detail responses or frontend bundles
- Hosting handover:
  - updates domain and environment
  - writes an `application_hosting_events` record
  - rotates credentials by default (revokes old active credentials)
  - returns a client manifest (`runtimeApiBaseUrl`, `tokenEndpoint`, assigned agent IDs, capabilities)
  - does not deploy code and does not move agents, conversations, memory, integrations or the database

### Versioned AI Agent Runtime API (`/api/v2`)
Public/runtime routes:

| Method | Route | Capability | Purpose |
|---|---|---|---|
| `POST` | `/api/v2/auth/token` | credentials | Exchange application credentials for a short-lived HMAC bearer token |
| `GET` | `/api/v2/status` | authenticated app | Runtime/application status, assigned agents, connectivity |
| `GET` | `/api/v2/agents` | `agents:read` | Assigned agent discovery |
| `GET` | `/api/v2/agents/:agentId` | `agents:read` | One assigned agent |
| `GET` | `/api/v2/conversations` | `conversations:read` | List conversations for this application |
| `POST` | `/api/v2/conversations` | `chat` | Create a conversation for an assigned agent |
| `GET` | `/api/v2/conversations/:id` | `conversations:read` | Conversation and messages |
| `GET` | `/api/v2/conversations/:id/messages` | `conversations:read` | Message history and pending approvals |
| `POST` | `/api/v2/conversations/:id/messages` | `chat` | Chat turn; SSE stream by default, JSON with `stream: false` |
| `POST` | `/api/v2/tools/:toolKey/execute` | `tools:execute` | Execute a tool enabled on an assigned agent |
| `POST` | `/api/v2/files` | `documents:process` | Upload multipart file or base64/JSON content into the existing knowledge pipeline |
| `GET` | `/api/v2/files/:id` | `documents:process` | File/document processing status |
| `GET` | `/api/v2/usage` | `usage:read` | Application usage, request counts, provider/model breakdown and estimated cost |

Authentication flow:
- The client application server posts `{ clientId, clientSecret }` with an optional browser `Origin`/`Referer` header.
- Lumo verifies the hashed secret with a timing-safe comparison, checks the credential, application, workspace, and origin domain, then issues an HMAC bearer token.
- Token lifetime: 900 seconds by default. Configurable with `RUNTIME_ACCESS_TOKEN_TTL_SECONDS` (minimum 60).
- Tokens contain identifiers and expiry only. They do not carry authorization decisions.
- Every runtime request re-checks the credential, application, workspace, capabilities, assigned agent and conversation/file ownership in the database. Revocation and rotation therefore take effect immediately.

Runtime execution:
- Chat/streaming reuses the existing `agentStream` pipeline: provider adapter, conversation persistence, memory, tools, Integration Gateway and approvals.
- SSE headers: `text/event-stream`, `no-cache, no-transform`, `X-Accel-Buffering: no`, and immediate header flush.
- Tool execution reuses `getAgentRuntime` and `executeTool`; only tools enabled on an assigned agent are callable.
- File upload reuses `addFileSource` and the existing background `knowledge.process` job. Files are linked to the selected assigned agent and carry `application_id`.
- Runtime request logging records method, path, status, error code, duration and application/credential identity.

### Tenant and application isolation
- All tenant queries run through `withTenant({ orgId })`, `SET LOCAL ROLE nexus_app` and PostgreSQL RLS.
- Runtime identity is resolved only from the authenticated credential/token. `tenant_id`, `agent_id`, `x-org-id` and forwarded host headers from clients do not change authorization.
- Application-scoped conversations: `conversations.application_id`.
- Application-scoped files: `knowledge_sources.application_id`.
- Two applications in the same workspace cannot read each other's conversations or files.
- Other tenants get 404 on cross-tenant agents, conversations, tools, files and workflow executions.
- RLS and explicit `org_id`/`application_id`/assigned-agent filters are applied together.

### Owner Console — Centralized Runtime Management
- Page: `/app/admin/runtime` with a new "Runtime" tab in platform administration.
- API: `GET /api/admin/runtime` (platform admin only).
- Shows:
  - active tenants
  - registered applications, active/suspended/revoked counts
  - agent-to-application assignments
  - API connectivity and request volume (total, 24h, 7d, token exchanges, latency)
  - AI usage and estimated cost, tool executions and file processing
  - failed requests, authentication failures and rate-limit events
  - suspended and revoked applications
  - credential creation, rotation and revocation history
  - provider/model usage breakdown
  - 14-day request series
- Platform owner revocation: `POST /api/admin/runtime/applications/:id/revoke`.
  - Revokes the application and all active credentials.
  - Writes an audit record.
  - Leaves the workspace, agents, conversations, memory and integrations intact.
- Workspace suspension/resume is available through `PATCH /api/applications/:id`.

### Usage and billing
- Append-only table `application_usage_events`, separated by workspace and application.
- Recorded fields: provider, model, input/output tokens, tool executions, file processing, duration, estimated provider cost, request ID, agent/conversation IDs and metadata.
- API requests are counted from `runtime_requests`.
- `nexus_app` has `SELECT, INSERT` only on `runtime_requests` and `application_usage_events`; `UPDATE` and `DELETE` are revoked.
- There is no runtime endpoint to modify or delete usage rows.
- Estimated cost uses `server/lib/model-pricing.ts` with approximate public list prices; unknown models report `0` until a rate is added.

## 2. Database migration

New migration: `server/db/migrations/033_client_runtime.sql`.

Tables/columns added:
- `client_applications`
- `client_application_agents`
- `client_application_credentials`
- `application_hosting_events`
- `runtime_requests`
- `application_usage_events`
- `conversations.application_id` + index
- `knowledge_sources.application_id` + index

Security in the migration:
- RLS enabled and forced on all six new tables.
- Tenant policy uses `org_id = app_current_org() OR app_is_platform_admin()`.
- `GRANT SELECT, INSERT, UPDATE, DELETE` on registry/credential/hosting tables to `nexus_app`.
- `GRANT SELECT, INSERT` only on runtime request and usage tables to `nexus_app`; `REVOKE UPDATE, DELETE`.

Migration status:
- Applied to the isolated PGlite test database automatically during tests.
- Applied to the configured development Neon database with `npm run migrate`: `033_client_runtime.sql` reported applied and the database up to date.
- Production migration was not run as part of this work.

## 3. Frontend additions

- `src/pages/applications.tsx` — workspace client application registry, create form (domain, environment, agents, capabilities), one-time credential display, add/rotate/revoke credentials, hosting handover, revoke application.
- `src/pages/admin-runtime.tsx` — platform owner runtime dashboard, usage/cost, failed/auth/rate-limit events, suspended/revoked apps, credential history, owner revoke.
- `src/components/layout.tsx` — "Client apps" sidebar item and "Runtime" owner tab.
- `src/App.tsx` — routes `/app/applications` and `/app/admin/runtime`.

## 4. Automated checks and security tests

New test suite: `tests/runtime.test.ts`, run with `npm run test:runtime`.

It boots the real API on an isolated PGlite database, a mock OpenAI-compatible provider, a separate customer-host HTTP server and a webhook receiver.

Latest observed results:
- `npm run typecheck`: exit 0
- `npm run test:runtime`: **136 passed, 0 failed**
- `npm run test:api`: **163 passed, 0 failed**
- `npm run build`: exit 0 (Vite + server TypeScript compile + migration copy)

Acceptance coverage in `tests/runtime.test.ts`:

1. **Client A cannot access Client B's agent** — agent discovery, direct lookup, and creating a conversation for Client B's agent all fail.
2. **Client A cannot access Client B's conversation history** — cross-tenant read/message/post returns 404 and lists are scoped; another application in the same workspace is also blocked.
3. **Client A cannot execute Client B's tools** — direct tool execution by key or by foreign agent ID returns 404; execution logs are tenant-scoped.
4. **Revoked credentials stop immediately** — an extra credential's token works, revocation returns success, the same token then returns 401 `credential_revoked`, and secret exchange is rejected; other active credentials keep working.
5. **Rotated credentials invalidate old credentials** — old token and old secret fail immediately; the new one-time secret and token work.
6. **Unauthorized domains cannot bypass authentication** — wrong origin/referer, suffix/prefix-spoofed domains, spoofed forwarded host, malformed token, tampered token claims and missing token are rejected; server-to-server calls still require a valid token and secret.
7. **Client applications can migrate without changing their agent** — handover to a production domain with rotation keeps the same agent, conversation history, memory and tools; old token/secret are invalid; old origin with new credential is rejected; new domain works; no agent/data migration occurs.
8. **Streaming works across separate hosting environments** — a separate customer-host HTTP server exchanges credentials and proxies SSE from Lumo before and after handover; conversation, delta, done and end events are observed.
9. **Webhooks and background executions preserve tenant isolation** — both tenants run real background agent workflows; execution records are hidden across tenants; each receiver only gets its own agent payloads; delivery history is tenant-scoped.
10. **Existing authentication and platform owner security remain functional** — cookie session login/logout, CSRF enforcement, platform owner bootstrap, non-admin rejection from owner endpoints and runtime console, and owner protection after runtime activity.

Additional runtime checks included:
- registration, tenant-scoped lists/details, one-time secret handling and no secret/hash leakage
- cross-tenant agent assignment rejection
- real knowledge-pipeline document processing and file isolation
- usage separation, estimated cost calculation and blocked usage modification
- suspension blocking and resume
- platform owner revocation without deleting tenant/agent
- rate limiter 429 events and owner failure/auth/rate-limit reporting
- credential rotation history and owner console secret non-leakage

Note: these tests use a mock model provider, local PGlite and a locally simulated separate customer host. They are not a test against the real Hostinger network or production Neon deployment.

## 5. Files added or changed (this task)

New:
- `ARCHITECTURE_ASSESSMENT.md`
- `RUNTIME_DELIVERY_REPORT.md`
- `server/db/migrations/033_client_runtime.sql`
- `server/lib/model-pricing.ts`
- `server/lib/runtime-token.ts`
- `server/services/client-applications.ts`
- `server/routes/client-applications.ts`
- `server/routes/runtime.ts`
- `src/pages/applications.tsx`
- `src/pages/admin-runtime.tsx`
- `tests/runtime.test.ts`

Changed:
- `server/lib/rbac.ts` — `application.read` for read-only roles, `application.write` for owner/admin
- `server/services/conversations.ts` — optional `applicationId`, assignment check, insert `application_id`
- `server/services/knowledge.ts` — optional `applicationId`/`agentId`, insert `application_id`, link `agent_knowledge`
- `server/routes/admin.ts` — owner runtime overview and platform revocation endpoints
- `server/app.ts` — mount `/api/applications` and `/api/v2`
- `src/components/layout.tsx` — navigation and owner runtime tab
- `src/App.tsx` — workspace and owner routes
- `package.json` — `test:runtime` script

## 6. Known limitations

- **BetterAuth is not in this repository.** The codebase uses its own opaque `nexus_session` cookie sessions, CSRF tokens and platform owner flags. That existing security was preserved and tested; no auth library was added.
- **No deployment automation for Hostinger.** Handover is a real configuration change in Lumo (domain, environment, credentials, manifest). Actually purchasing hosting, deploying the customer frontend/backend to Hostinger and configuring DNS is done by the customer. No fake deploy endpoint was added.
- **Origin checks are hostname-based.** Browser `Origin`/`Referer` must match the registered domain or a subdomain. Server-to-server requests without `Origin` are accepted only with valid credentials/token. Ports are not part of the domain match. Do not call this API directly from untrusted browser JavaScript with a permanent secret; keep the secret on the client application server.
- **Tokens are stateless HMAC tokens backed by per-request database checks.** Revocation is immediate because the credential status is checked on every request. Rotating `SESSION_SECRET` invalidates all runtime tokens (and existing sessions).
- **Rate limiting is in-process.** Current limits (token exchange 60/minute per IP+clientId, runtime 240/minute per application) work per API instance. For multi-instance production deployments, use a shared limiter or sticky routing; this is not a distributed limiter.
- **Provider cost is an estimate.** It uses a static rate table in `server/lib/model-pricing.ts`; actual invoices are authoritative. Unmapped/mock models report zero cost until rates are added. Tool/file/request counts use the recorded ledger, not provider billing.
- **Owner runtime overview is live SQL.** Useful indexes are added, but large production datasets may need aggregation tables/caching later. No billing invoice export or per-app payment collection was added.
- **File processing is asynchronous.** Upload returns 202 pending; processing depends on the existing background job worker, extraction pipeline and configured upload limits.
- **Revocation is soft.** Applications are marked `revoked`; their history remains for audit and the tenant/agents are not deleted. There is no separate delete endpoint.
- **No production deployment was performed.** Changes are uncommitted and only the development database and test databases have migration 033 applied.

## 7. Deployment instructions

### A. Deploy the Lumo backend update

1. Back up the production Neon database.
2. Set production environment variables:
   - `NODE_ENV=production`
   - `DATABASE_URL` (Neon pooled or direct URL as configured for the app)
   - `APP_URL=https://your-lumo-production-domain`
   - `MASTER_KEY` and `SESSION_SECRET` (required in production; keep existing values so current sessions and encrypted provider credentials remain valid)
   - optional `RUNTIME_ACCESS_TOKEN_TTL_SECONDS=900`
   - existing provider, storage, SSO/email and OCR variables unchanged
3. Install locked dependencies:
   ```bash
   npm ci
   ```
4. Apply migrations before starting the new code:
   ```bash
   npm run migrate
   ```
   Expected new migration: `033_client_runtime.sql`.
5. Build and start:
   ```bash
   npm run build
   npm run start
   ```
6. Smoke check:
   - `GET https://your-lumo-production-domain/health` returns OK.
   - Platform owner can open `/app/admin/runtime`.
   - A tenant owner/admin can open `/app/applications`.

### B. Tenant registers a client application

1. In Lumo open **Client apps** (`/app/applications`).
2. Register the application with name, domain (for example `app.customer.com`), environment, assigned agents and allowed capabilities.
3. Copy `clientId` and `clientSecret` immediately. The secret is shown once.
4. Store both only in the client application's server environment. Never put them in browser JavaScript, HTML or a public repo.
5. On dependency/operating changes use **Rotate credential**; old tokens and secrets stop immediately. Use **Revoke** on a compromised credential or the whole application.

### C. Client application hosting and transfer to Hostinger

1. **Development test on Lumo hosting:** register the app in `development` with the dev/test domain. Point the client server at Lumo:
   - token URL: `https://<lumo-domain>/api/v2/auth/token`
   - runtime base URL: `https://<lumo-domain>/api/v2`
   - exchange `clientId` + `clientSecret` server-to-server, then use `Authorization: Bearer <short-lived token>` for runtime calls.
2. **Purchase and move hosting:** purchase the application/hosting and transfer/deploy the client frontend and backend to the customer's Hostinger account. This moves only the client application code/infrastructure.
3. **Configure the production domain:** set the customer's production domain/DNS with Hostinger and enable HTTPS.
4. **Update Lumo:** in **Client apps → Manage → Hosting handover**, enter the production domain and `production` environment, keep "Rotate the credential" enabled, and confirm. Copy the new `clientSecret` and handover manifest once.
5. **Update client backend configuration:** set the new server-side `LUMO_CLIENT_ID`, `LUMO_CLIENT_SECRET`, `LUMO_RUNTIME_API_BASE_URL=https://<lumo-domain>/api/v2`, and keep the same assigned agent ID(s) from the manifest.
6. **Continue using the same agent:** the agent ID, system instructions, model config, tools, memory, conversations, files, workspace integrations and Lumo database stay on Lumo. Moving hosting does not migrate or duplicate them. Ensure the client backend sends its browser origin/domain correctly (or calls server-to-server without an Origin header) and that the registered Lumo domain matches the customer domain.

### D. Owner runtime management

- Platform owner opens **Admin → Runtime** (`/app/admin/runtime`) to review tenants, applications, assignments, request volume, usage/cost, failures, auth failures, rate limits and credential history.
- To block an application, use **Revoke**. This invalidates its credentials/tokens immediately without deleting the tenant or its agents.
- A workspace owner/admin can temporarily block an application with status `suspended` (via `PATCH /api/applications/:id`), then resume it to `active`.

## 8. Local verification status

- Development server started on port 3000 and returned 200 for `/health`.
- Typecheck passed.
- Runtime tests: 136 passed, 0 failed.
- Existing API tests: 163 passed, 0 failed.
- Production build passed.
- Preview shown on port 3000. If the Browser panel still has an old tab, open it in a fresh tab.
