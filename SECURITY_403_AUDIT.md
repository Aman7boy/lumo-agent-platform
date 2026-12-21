# Security, Auth, and 403 Audit — Lumo

Date: 2026-12-15. Scope: the real running stack in this workspace.

## Stack reality (read first)

The requested stack (Next.js + Clerk + Prisma + Redis) is not what runs here.
The running stack is: React/Vite frontend, Express API, Neon PostgreSQL
accessed with the `pg` driver and raw SQL migrations, opaque session cookies
(hashed token in the `sessions` table, 30-day TTL), Composio hidden behind
the Integration Gateway, and in-process database-polled jobs (no Redis).
Prisma exists only as a reference schema in `prisma/schema.prisma`.

Every step below is therefore mapped to the real equivalent. Where the
requested item does not apply (Clerk refresh rotation, Prisma middleware,
Redis health as a hard dependency), the report says so and gives the correct
control for this stack. Rewriting to Next.js/Clerk/Prisma would discard
working auth, RLS tenant isolation, and the gateway; it is not required to
remove unexplained 403s.

## 1. Root cause report — why preview showed 403 after 30–60 seconds

There is no single 60-second clock in this stack. The 30–60 second pattern
matches small time windows in the preview path, not token expiry:

| Cause | Evidence | Effect |
|---|---|---|
| CSRF cookie desync (main cause, already partly fixed) | `server/middleware/auth.ts` derived the expected CSRF value from a second cookie until the derivation fix (`server/lib/crypto.ts:csrfTokenForSession`). Browsers drop the readable `nexus_csrf` cookie in preview frames and privacy modes minutes after sign-in, while the HttpOnly session cookie stays valid. Every mutation then failed 403 `csrf_failed`. | Fixed by deriving the expected value from the session token and returning it in `/api/auth/me`. Client retries once after refresh (`src/lib/api.ts`). |
| Dev proxy host allowlist | `scripts/dev.mjs:isAllowedHost` returns a plain-text 403 for any host outside the narrow preview allowlist, with no JSON envelope and no request id. A preview hostname variant outside the pattern gets 403 on every asset and API call. | Still possible in dev only. Production does not run this proxy. Every API 403 now carries `code`/`reason`/`requestId`; the dev proxy 403 is plain text by design (it runs before Express) and is dev-only. |
| Stale stored workspace id | `attachAuth` threw 403 `unknown_org` when the stored `x-org-id` no longer belonged to the user. | Client clears the id and retries once. Message now explains this. |
| Real denials with one generic code | All RBAC, agent, integration, plan, and webhook denials used code `forbidden` with different messages. Logs recorded only code, path, and method. | Fixed: every denial now has a stable `reason` and is logged with user, workspace, agent, and request id. |

Not causes here: JWT expiry (no JWT is issued; Clerk session tokens expire
every 60 seconds and refresh automatically in Clerk's model — this stack
`none`). If you ever move this app to Clerk, the 60-second session token
with automatic refresh is expected behaviour, and a backend that rejects
expired tokens without refresh will reproduce exactly this symptom.

## 2. Middleware audit (Step 3)

| Middleware | File | 403 paths | Verdict |
|---|---|---|---|
| Request trace (new) | `server/middleware/request-trace.ts` | none | Runs first. Sets `x-request-id`, stores trace, logs on finish. |
| Security headers | `server/app.ts` | none | Sets nosniff, referrer, permissions, frame, CSP headers. No denial. |
| CORS (public only) | `server/app.ts` | none for `/api/*` session routes | Wildcard CORS only on `/api/public` and `/api/v1`. Session API is same-origin; no CORS denial path there. Note: `app.set('trust proxy', 1)` is correct behind one proxy hop. |
| Body parsers | `server/app.ts` | 413 / 400 (not 403) | Now return the standard envelope with request id. |
| `attachAuth` (auth + CSRF + tenant) | `server/middleware/auth.ts` | `csrf_failed`, `unknown_org`, `email_unverified`, `workspace_suspended` | All four keep 403 (correct) but now carry reason, clear message, and trace fields. CSRF check is skipped for safe methods and the four exact auth paths. |
| Rate limit | `server/lib/rate-limit.ts` | 429 only (`rate_limited`) | Never 403. Keyed by Express `req.ip` (honours trust proxy) and, for auth, by IP + normalized email, so one shared preview address does not exhaust every user. |
| `requireAuth` | `server/middleware/auth.ts` | 401 only | Correct: missing session is 401, not 403. |
| `requireOrg` | `server/middleware/auth.ts` | was 400 generic | Now 400 `workspace_not_selected` with clear text. Not a 403. |
| `requirePermission` → `assertPermission` | `server/middleware/auth.ts`, `server/lib/rbac.ts` | 403 `permission_denied_<permission>` or `permission_denied_no_workspace` | Fixed: reason names the permission and the role. |
| `requirePlatformAdmin` | `server/middleware/auth.ts` | 403 `platform_admin_required` | Fixed reason. |
| `authenticateApiKey` / `requireScope` | `server/middleware/auth.ts` | 401 for bad key; 403 `workspace_suspended`, `api_key_scope_<scope>` | Correct split: bad credential 401, valid credential without scope 403 with reason. |
| Dev proxy (`scripts/dev.mjs`) | dev only | plain-text 403 for non-allowlisted host | Dev-only surface. Not in production. Logged by the proxy itself. |

No middleware returns a bare or generic 403 any more. Grep proof:
`ApiError.forbidden(` in `server/` now always passes a reason, and every
`new ApiError(403, ...)` passes an explicit reason.

## 3. Authentication audit (Steps 4–5)

- Token type: opaque random token. Only `sha256(token)` is stored in
  `sessions`. The cookie is HttpOnly. There is no JWT, no `exp` claim, and
  no refresh-token rotation in this stack.
- Expiry: `expires_at` checked in SQL (`s.expires_at > now()`), default
  30 days (`SESSION_TTL_DAYS`). Revoked sessions are honoured immediately.
- Automatic refresh (new): sliding renewal in `resolveSession`
  (`server/services/auth.ts`). When a live session is past half its life,
  `expires_at` slides forward by a full TTL. The token value does not
  change, so no client work is needed and an active user never hits a hard
  expiry mid-work. This is the correct equivalent of "automatic refresh"
  for an opaque cookie.
- Token age logging (new): `createdAt`, `expiresAt`, and
  `tokenAgeSeconds` are returned by `resolveSession` and written to the
  trace record on every authenticated request.
- Clock skew: not applicable to opaque tokens. The only time comparison is
  database `now()` versus stored `expires_at`, both in PostgreSQL. (For
  reference, Clerk's `verifyToken` allows 5s skew by default:
  https://clerk.com/docs/references/backend/verify-token .)
- Clerk: not integrated. No `CLERK_SECRET_KEY` is read anywhere. Clerk
  session tokens last 60 seconds and refresh automatically
  (https://clerk.com/docs/guides/how-clerk-works/overview ,
  https://clerk.com/docs/guides/sessions/session-tokens). If this app
  later adopts Clerk, use `verifyToken`/`authenticateRequest` with
  `authorizedParties`, a `clockSkewInMs`, and force refresh via
  `getToken({ skipCache: true })` on 401
  (https://clerk.com/docs/guides/sessions/force-token-refresh). Do not
  cache a Clerk token across requests.
- Login hardening already present: scrypt passwords, lockout after repeated
  failures (429 `account_locked`), MFA challenge flow, login anomaly
  events, session list/revoke. All denials there carry stable codes.

## 4. Authorization audit

- RBAC matrix: `server/lib/rbac.ts`. Owner gets all permissions; admin adds
  `integration.connect`/`integration.disconnect`; agent_manager gets
  `agent.tool_permissions` and `agent.integration_permissions` but not
  connect/disconnect. `assertPermission` now returns
  `permission_denied_<permission>` with the role named.
- Integration connect/disconnect: Owner/Admin only, enforced by
  `requirePermission('integration.connect' | 'integration.disconnect')` on
  the routes and by frontend gating. Agents cannot modify integrations.
- Agent permissions: `agent_integration_permissions` (agent × workspace
  integration) enforced by the Permission Service in the gateway; legacy
  per-connection denies in `tool_permissions` still win. Denial reasons:
  `agent_not_in_workspace`, `agent_integration_denied`,
  `agent_connection_denied`.
- Plan limits are denials too: `plan_limit`, `plan_limit_tokens`,
  `plan_limit_tools` (403 with upgrade message). They are business limits,
  not auth failures, and now say so.
- Webhook secret/signature failures: `webhook_secret_invalid`,
  `webhook_signature_invalid`, `webhook_secret_missing`. Public webhook
  routes keep their own codes (`widget_domain_denied`, etc.).

## 5. Tenant audit (Step 6)

- Resolution order in `attachAuth`: `x-org-id` header, then `org_id` query,
  then the user's first active membership. No subdomain resolution exists
  and none is needed: the preview host is routed by the dev proxy, and the
  workspace is chosen by membership, not by host.
- Every tenant query runs under `withTenant`, which sets the unprivileged
  DB role and `app.org_id` so PostgreSQL RLS rejects cross-tenant reads
  even if a WHERE clause is forgotten. Verified by the RLS tests in
  `tests/api.test.ts` (163 passing).
- Failure modes are now explicit: stale id → 403 `unknown_org` (client
  clears and retries); no workspace → 400 `workspace_not_selected`;
  suspended workspace → 403 `workspace_suspended` (platform admin console
  stays reachable for staff).
- Known seam (unchanged, documented in ARCHITECTURE.md): the owner
  connection (`dbQuery`/`dbOne`) bypasses RLS, so isolation there relies on
  explicit `org_id` predicates. The new `verifyWorkspace` uses `withTenant`
  so its suspended check is RLS-scoped.

## 6. ORM / database audit (Prisma step)

- Prisma is not the runtime ORM. `prisma/schema.prisma` is a reference
  model only; SQL migrations (001–032) are authoritative and create the
  RLS policies, pgvector indexes, and tenant tables Prisma cannot express.
- `DIRECT_URL` is therefore optional in this stack. It is listed in the
  startup validator as a note, not a requirement.
- Database failures never masquerade as 403: dropped Neon sockets and
  SQLSTATE class 08 map to 503 `database_unavailable` with retry guidance.

## 7. Composio audit (Step 7)

- Before any Composio call, the gateway now runs, in order:
  `verifyIntegration` (a connected, non-expired workspace connection must
  exist) → `verifyAgent` (agent in workspace) → `verifyToolPermission`
  (agent enabled for the integration, no legacy deny) → provider execute.
- Expired or missing connections return 409, not 403:
  `integration_expired` (status not connected, or `token_expires_at` in the
  past), `integration_not_connected` (no row, or no Composio connected
  account). Native connectors return the same codes.
- Upstream Composio 401/403 (bad or under-scoped platform API key) returns
  502 with an actionable hint (`server/lib/composio.ts:permissionHint`),
  never a bare 403 to the user. The platform key is read from encrypted DB
  settings with `COMPOSIO_API_KEY` as fallback; it is never logged.
- Agents never see connection ids, entity ids, or tokens. The gateway
  resolves the workspace connection at call time
  (`resolveWorkspaceConnection`), so rotating or reconnecting does not
  touch agent configuration.

## 8. Error handling system (Step 2)

- Global handler: `errorHandler` in `server/lib/errors.ts` (the Express
  equivalent of a global exception filter). Every error response has the
  shape `{ error: { code, reason, message, details?, requestId } }`.
- `ApiError` gained a `reason` field. `ApiError.forbidden(message, reason)`
  sets both code and reason to the reason, so generic `forbidden` is gone
  for all audited call sites.
- Every 403 is logged at warn level with code, reason, requestId, userId,
  workspaceId, agentId, path, and method.
- Client (`src/lib/api.ts`) preserves `code`, `reason`, and `requestId` on
  its `ApiError`; the two direct-fetch callers (voice preview, public chat)
  append the reason and reference id to the user-visible message. The
  generic `Request failed (403)` text remains only as a last-resort
  fallback when the server response has no error object at all (for
  example a proxy 502 page), and 502–504 failures get a clearer message.

## 9. Logging system (Steps 1 and 11)

- Pino is now the logger (`server/lib/logger.ts`, `pino` + `pino-http`
  installed). JSON lines to stdout; `LOG_LEVEL` controls verbosity;
  authorization headers, cookies, passwords, tokens, API keys, and secrets
  are redacted by path.
- Request tracing (`server/middleware/request-trace.ts` +
  `server/lib/request-context.ts`): first middleware in the app. It accepts
  a caller `x-request-id` (8–128 safe characters) or mints a UUID, sets the
  response header, and stores one trace record in AsyncLocalStorage:
  `requestId, timestamp, userId, sessionId, workspaceId, agentId, route,
  statusCode, errorReason, tokenAgeSeconds, tokenExpiresAt`.
- One `request completed` line per request on response finish. Live proof
  from the dev log:

  ```json
  {"level":30,"service":"lumo-api","requestId":"probe403test123","userId":null,"workspaceId":null,"agentId":null,"timestamp":"2026-12-15T06:38:19.990Z","sessionId":null,"method":"POST","route":"/api/agents","statusCode":401,"errorReason":"unauthorized","tokenAgeSeconds":null,"tokenExpiresAt":null,"msg":"request completed"}
  ```

- The Pino mixin stamps requestId/user/workspace/agent onto every log line
  emitted inside a request, including service-layer logs.

## 10. Monitoring system (Step 8)

- `GET /health` and `/api/health` (existing): status, database, composio
  configured state, redis configured state, uptime, env, time. 503 when the
  database check fails.
- `GET /health/live`, `GET /api/health/live` (existing): liveness only.
- `GET /api/health/ready` (existing): readiness = database.
- `GET /api/health/detail` (new): per-check map — database (live `SELECT 1`),
  redis (`not_configured` here, since jobs poll the database; never fails
  the check), composio (live 1-toolkit probe when a key exists, else
  `not_configured`), aiProviders (provider rows exist, keys never exposed),
  oauthProviders (per-connection, checked at connect/test time). Only a
  database failure degrades the response to 503.
- Startup validator (new, `server/lib/startup.ts`, wired in
  `server/index.ts`): in production the app exits before listening if
  `DATABASE_URL`, `SESSION_SECRET`, `MASTER_KEY` (32-byte decode),
  `APP_URL` (HTTPS), or `PLATFORM_OWNER_EMAIL` is missing, if
  `MASTER_KEY` and `ENCRYPTION_KEY` differ, or if `SESSION_SECRET` equals
  `MASTER_KEY`. In development it warns and continues. `DIRECT_URL`,
  `COMPOSIO_API_KEY`, `OPENAI_API_KEY`, `REDIS_URL`, and `CLERK_SECRET_KEY`
  are reported as present/absent notes with explanations, because this
  stack does not require them to start.
- Alert on: `errorReason` spikes on 403 codes, `database_unavailable`
  rate, and health-detail composio errors. Query example (any JSON log
  store): `statusCode = 403 | count by errorReason`.

## 11. Production hardening checklist

Done in this audit:

- [x] Every 403 returns code + reason + message + requestId; generic 403 gone.
- [x] Request tracing with correlation id on every log line and response.
- [x] Structured Pino logging with secret redaction.
- [x] Sliding session renewal; token age/expiry logged per request.
- [x] Centralized permission engine (`verifyWorkspace`, `verifyAgent`,
      `verifyIntegration`, `verifyToolPermission`); gateway routes through it.
- [x] Integration expired/not-connected returns 409 with reason, never 403.
- [x] Health detail endpoint; startup validator fails fast in production.
- [x] Client surfaces reason + reference id; CSRF/unknown-org auto-recovery kept.
- [x] `trust proxy` set once; rate limits never key on raw forwarded headers.

Still open (not started here, by design):

- [ ] Redis-backed rate limiting and job queue before running >1 API process.
- [ ] Log shipping/retention provider and alert rules (logs go to stdout now).
- [ ] `pino-http` adoption: request logging is hand-rolled middleware today;
      Pino core is in use, so swapping to `pino-http` later is mechanical.
- [ ] Clock sync note for hosts: NTP is assumed; only DB-side expiry checks
      exist, so host clock skew cannot cause session 403s.
- [ ] Dev proxy host allowlist: broaden only with care — it is the sandbox
      guard, not a production control. Production must sit behind one
      trusted proxy hop with `trust proxy = 1`.
- [ ] Rotate any key that ever equalled another key; keep `MASTER_KEY`
      single-source (never set both MASTER_KEY and ENCRYPTION_KEY).

## 12. Code fixes (files changed)

- `server/lib/errors.ts` — `reason` on ApiError, full envelope, trace patching.
- `server/lib/rbac.ts` — permission denials name permission and role.
- `server/lib/request-context.ts` (new) — AsyncLocalStorage trace store.
- `server/middleware/request-trace.ts` (new) — Step 1 tracing.
- `server/lib/logger.ts` — Pino with mixin + redaction; same call shape.
- `server/lib/startup.ts` (new) — Step 9 validator.
- `server/lib/permissions.ts` (new) — Step 10 permission engine.
- `server/middleware/auth.ts` — trace user/session/workspace/agent; reasons
  for csrf/unknown_org/email/suspended/scope; `requireOrg` reason.
- `server/services/auth.ts` — session age/expiry metadata; sliding renewal.
- `server/services/integration-gateway.ts` — permission checks delegate to
  the engine; `verifyIntegration` before execution; 409 reasons.
- `server/services/integration-center.ts`, `server/services/integrations.ts`
  — expired/not-connected → 409 `integration_expired` /
  `integration_not_connected`.
- `server/app.ts` — trace middleware first; `/api/health/detail`; health
  gains composio/redis fields.
- `server/index.ts` — startup validation before DB init.
- Reason sweep: `usage.ts`, `org-status.ts`, `chat.ts`, `deployments.ts`,
  `delivery.ts`, `telegram-center.ts`, `organizations.ts`, `admin.ts`,
  `tools.ts`, `providers.ts`, `browser.ts`, `routes/auth.ts`,
  `routes/integrations.ts`, `routes/public.ts`, `routes/delivery-public.ts`.
- Client: `src/lib/api.ts` (reason/requestId preserved), 
  `src/pages/agent-builder.tsx` voice preview, `src/pages/public-chat.tsx`.
- `package.json` — `pino`, `pino-http` added.

Verification: `npm run typecheck` clean; `npm run test:api` 163 passed,
0 failed; `npm run build` clean; live probes show the envelope, the
`x-request-id` header, caller-id echo, and complete trace log lines.
