# Lumo AI Agent Builder — Complete Technical Audit

**Mode:** Inspection only. No code, schema, package, environment, data, or deployment changes were made.
**Method:** Source-code verification in this repository (frontend → routes → services → DB → external provider → execution path). Prior `*.md` reports at repo root were treated as unverified claims and not relied on.
**Live verification:** No live external calls, production logins, customer messages, or test runs were performed. Anything depending on a live account, key, host, or running server is labelled `UNVERIFIED`. Secret values are never recorded; only env-var *names* were inventoried.

Status vocabulary: `COMPLETE AND VERIFIED` (in code, traced end-to-end; live execution still UNVERIFIED unless stated) · `IMPLEMENTED BUT NOT CONFIGURED` · `PARTIALLY IMPLEMENTED` · `FRONTEND ONLY` · `MOCKED OR SIMULATED` · `BROKEN` · `MISSING` · `REQUIRES EXTERNAL SERVICE` · `REQUIRES DEPLOYMENT INFRASTRUCTURE` · `NOT APPLICABLE` · `UNVERIFIED`.

---

## 1. Executive summary

Lumo is a substantially built single-process SaaS: React 19/Vite frontend (`src/`), Express 4 API + in-process worker (`server/`), PostgreSQL (Neon via `pg`, or embedded PGlite fallback), pgvector knowledge search, a real multi-step agent runtime with tool calling and human approval, outbound webhooks, a Postgres-backed job queue, Playwright browser automation, OCR/document intelligence, Telegram/WhatsApp/link/widget delivery channels, Composio + direct/OAuth integrations, and a Platform Owner Console. ~174 source files, ~62k lines.

The gap between "code exists" and "production-operational" is configuration and hosting, not mostly missing code:

1. **No production credentials are configured in this workspace.** `.env.local` contains only `RESEND_API_KEY`, `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `NEON_BRANCH*`, `NEON_FUNCTION_HOST_SUFFIX`, `AWS_*` (names only). There is no `.env`, and no `MASTER_KEY`, `SESSION_SECRET`, `PLATFORM_OWNER_EMAIL`, `COMPOSIO_API_KEY`, any `<PROVIDER>_CLIENT_ID/SECRET`, any `S3_*`, or any Meta/Telegram/payment credential. Therefore every external feature below is `IMPLEMENTED BUT NOT CONFIGURED` / ` REQUIRES EXTERNAL SERVICE`, and live behaviour is `UNVERIFIED`.
2. **The shipped Docker image cannot run Playwright** (`node:22-alpine`, no browser/OS-deps install) and shared hosting (Hostinger Business target in `deploy/HOSTINGER.md`) is very likely incompatible with Chromium + long-running workers. Browser automation is `REQUIRES DEPLOYMENT INFRASTRUCTURE`.
3. **Money is tracked as counts, not cost.** `usage_records.cost_usd` is written as 0 by default in chat/tool paths (no provider price table found); plan token/tool/agent/member limits are enforced, but per-provider cost, browser/integration/storage pricing, invoice generation, and dunning are incomplete/UNVERIFIED.
4. **Tenant isolation is defence-in-depth with a hole by design:** RLS (`nexus_app` role) protects `withTenant` paths, but many services/routes use the owner connection (`dbQuery`/`dbOne`) which bypasses RLS and depend entirely on explicit `org_id` predicates. Correctness is per-query, not structural.
5. **Three overlapping Telegram/delivery implementations** (`deployments.ts`, `delivery.ts`/`delivery-public.ts`, `telegram-center.ts`) all funnel into the central chat runtime but duplicate webhook handling, bot storage, and conversation resolution. Consolidation risk, not absence.
6. **No backup, migration rollback, dead-letter queue, CI, error-reporting, or distributed-worker infrastructure exists in code.** Health endpoints exist; observability is structured logs + audit tables only.
7. **Tests exist but were not run in this audit** (dependencies not installed; installing was forbidden). Several suites are not wired into `package.json`. No test result is claimed anywhere in these reports.

Nothing found is a pure mock in the core paths. The honest exceptions/weak spots are: default "embeddings" are lexical hashed bag-of-words, not semantic; Azure/Bedrock/Vertex/Cohere are catalogued but `implemented:false`; MCP is entirely absent (no matches); Afaan Oromoo (`orm`) Tesseract data is absent though the language is advertised; STT "test provider" does not call the provider.

## 2. Repository map (verified)

| Area | Location | Notes |
|---|---|---|
| Frontend | `src/` (`pages/` 32 pages, `components/`, `lib/api.ts`, `lib/auth.tsx`) | React 19, Vite, TanStack Query, Recharts. Pages exist for admin, billing, delivery, documents, telegram-center, automations, providers, security. No mock-data modules found by search; UI states "Not configured" honestly (landing copy + providers page). |
| API entry | `server/index.ts`, `server/app.ts` | Mounts ~20 routers under `/api/*`, global auth attach + rate limit, CORS `*` on `/api/public` + `/api/v1`, security headers/CSP in production, serves `dist/client`, `/health`, `/api/health/live`, `/api/health/ready`, `/widget.js`. |
| DB | `server/db/index.ts`, `migrate.ts`, `migrations/001–029` (28 files, `022` missing) | Dual driver `pg`→Neon (pool max 10) or PGlite. Migrations auto-run at startup in transactions, tracked in `schema_migrations`. No down/rollback migrations. |
| Services | `server/services/*` (~40 files) | Agents, chat runtime, tools, memory, knowledge, retrieval, embeddings, providers, jobs, usage, integrations, oauth, composio, browser, delivery, deployments, telegram-center/menu, whatsapp, stt, voice, ocr/, workflows, webhooks, billing, payment-providers, admin/admin-console/admin-integrations, organizations, security, auth. |
| AI adapters | `server/services/ai/` (`index, types, catalog, openai, anthropic, gemini`) | 3 native streaming adapters + OpenAI-compatible transport used by many catalog providers. |
| Libs | `server/lib/` | crypto (AES-256-GCM, scrypt), ssrf/http safe fetch, storage (local + hand-written SigV4 S3), rate-limit (in-memory), totp, rbac, cookies, audit, email (Resend), logger, errors, composio client, oauth. |
| Tests | `tests/` (10 suites + fixture) | Custom runner scripts (`tsx tests/*.ts`), not Jest/Vitest. Only 6 wired in `package.json`. |
| Deploy | `Dockerfile`, `render.yaml`, `deploy/HOSTINGER.md`, `scripts/package-hostinger.mjs`, `.env.production.example` | Hostinger target `agents.creovatehq.com` (Neon required, PGlite not for prod per runbook). |

## 3. Phase-by-phase findings

### Phase 2A — Authentication & users — `PARTIALLY IMPLEMENTED` (Better Auth claim: `BROKEN`/misleading)
- App login is **custom auth**, not Better Auth: scrypt passwords (`server/lib/crypto.ts`), cookie sessions (`nexus_session`, SHA-256-hashed tokens in DB), CSRF token = HMAC of session token, lockout, email verification, password reset, TOTP MFA + recovery codes, session list/revoke, invitations (`server/services/auth.ts`, `routes/auth.ts`, `middleware/auth.ts`). No `better-auth` dependency or import anywhere.
- Better Auth appears **only** in `server/services/security.ts`: optional owner creation in Neon Auth via `POST {AUTH_URL}/sign-up/email` during bootstrap when a password + `AUTH_URL`/`NEON_AUTH_BASE_URL` (`server/config.ts`) are present. That is not the application login path. Do not represent Lumo as "Better Auth integrated" for end-user auth.
- Roles: 5 org roles (`owner, admin, agent_manager, member, viewer`) in `server/lib/rbac.ts`; platform-admin flag separate. Org suspension enforced in middleware (`auth.ts:117,182`) with staff-console exception; user suspension checked at login. Email sending is Resend-only and silently `skipped` without a `re_…` key — in current local env that is a configured key (name present; validity `UNVERIFIED`).
- Dev bootstrap endpoint exists but is disabled in production. Production startup refuses to boot without `DATABASE_URL`, `SESSION_SECRET`, `MASTER_KEY`/`ENCRYPTION_KEY`, HTTPS `APP_URL`, `PLATFORM_OWNER_EMAIL`.

### Phase 2B — Multi-tenancy — `PARTIALLY IMPLEMENTED`
- `withTenant({orgId})` (`server/db/index.ts`) opens a transaction, `SET LOCAL ROLE nexus_app`, sets `app.org_id/user_id/is_platform_admin`; FORCE RLS + `tenant_isolation` policies created in `007_rls.sql` and extended later (`organizations`, `plans` read-public, `integrations` read-public, `stt_providers`, `conversation_summaries`, plus loop-created policies for later tables).
- **Risk:** `dbQuery`/`dbOne` run as table owner and bypass RLS. Routes contain almost no `org_id` filters themselves; safety depends on each service query. OCR file reads/downloads (`readDocumentFile`, `deleteDocument`) use owner queries with explicit `org_id` — correct as written, but there is no structural guarantee. Recommend a tenant-isolation test suite against a real DB (see roadmap Stage 1). Cross-tenant safety: `UNVERIFIED` by execution.

### Phase 2C — Database — `PARTIALLY IMPLEMENTED`
- Real Postgres schema: ~80 tables, FKs with cascade/set-null, indexes per migration, pgvector column for chunks. Transactions used in services. Pool: `max:10`, connect timeout 10s, idle 30s.
- Migrations run on every startup; **no rollback/down migrations, no backup code** (no `pg_dump`/backup anywhere in `server/ scripts/ deploy/`), no retention jobs found except memory-retention migration/conversation summaries. Neon PITR/backups would be a Neon platform setting — `UNVERIFIED`, not configured in repo.
- PGlite embedded fallback (`@electric-sql/pglite` + pgvector) is real for dev/single-node; runbook itself says managed Postgres required for production.

### Phase 2D — Security — `PARTIALLY IMPLEMENTED`
Verified in code: AES-256-GCM secret encryption + masked hints; scrypt passwords; hashed session tokens + revocation; CSRF; security headers/CSP; SSRF guard (DNS private-IP block, redirect re-validation in `lib/ssrf.ts`/`http.ts`) with an `SSRF_ALLOW_PRIVATE` bypass switch; webhook HMAC checks (Composio, WhatsApp `X-Hub-Signature-256`, payments, Telegram secret header); audit log writes; login-attempt recording; TOTP MFA.
Gaps: rate limiting is **in-memory fixed-window per process** (no Redis) — ineffective/multiplying behind >1 instance and resets on restart; CORS `*` on public/API-key surfaces; no SIEM/security-event monitoring or error reporting (no Sentry etc. in deps); `SSRF_ALLOW_PRIVATE` must stay unset in prod. Secret storage is DB-encrypted with `MASTER_KEY` — if DB + key leak together, all tenant credentials decrypt. No KMS.

### Phase 3A — AI providers — `IMPLEMENTED BUT NOT CONFIGURED` (per-provider below)
- Native adapters (streaming, tool calls, usage capture, model discovery): OpenAI, Anthropic, Gemini (`server/services/ai/`).
- Via OpenAI-compatible transport (`implemented:true` in `catalog.ts`): xAI, DeepSeek, Mistral, AI21, Groq, Together, Fireworks, Cerebras, OpenRouter, Perplexity, Hugging Face, Ollama, vLLM, LM Studio.
- Honestly unavailable (`implemented:false`, shown "coming soon"): Azure OpenAI, AWS Bedrock (needs SigV4), Google Vertex (needs service-account OAuth), Cohere.
- Catalog model IDs are metadata only — not proof of account access. Custom OpenAI-compatible endpoints + per-org encrypted keys exist (`providers.ts`, incl. a `failover_to` health field; automatic failover during chat was not verified in the traced path — `PARTIALLY IMPLEMENTED`).
- **Structured outputs: `MISSING`** — no `response_format`/`json_schema` handling found in AI layer or chat runtime.
- Usage: provider-reported tokens used when present, estimated fallback otherwise; `cost_usd` defaults 0 (no price table) → cost tracking `PARTIALLY IMPLEMENTED`.

### Phase 3B/3C — Agent builder & runtime — `COMPLETE AND VERIFIED` in code; live `UNVERIFIED`
Traced: builder UI (`agent-builder.tsx`) → agents service (CRUD, instructions, model/temperature/max_tokens/top_p, fallback_model, memory_mode/config, permissions, voice refs) → `agent_versions` snapshots on save → deployments publish/rollback (`delivery.ts: publishDeployment/rollbackDeployment`, restores config only) → chat runtime (`chat.ts`): 5-step tool loop (`MAX_STEPS=5`), SSE streaming, knowledge/memory injection, tool execution via `tool-engine.ts` (schema validation, approval gating), 24h approval pause/resume bound to exact execution args, usage recording, outbound events (`agent.execution.*`, `approval.*`). This is a real runtime, not a chat veneer. Limits: 5 steps hard cap; no structured-output mode; long-running/background agent tasks run via jobs/workflows only.

### Phase 4A — Composio — `IMPLEMENTED BUT NOT CONFIGURED`
Real REST v3.1 client (`lib/composio.ts`), encrypted platform settings in DB with env fallback (`composio-settings-store.ts`), Owner Console config, status only `operational` after live `probeComposioAccess`, webhook HMAC + 10-min replay window (`composio-platform.ts`). No `COMPOSIO_API_KEY` in local env → currently `not_configured` by construction. Toolkit/action discovery, connected accounts, per-tenant execution, logs, revocation are code-present; live operation `UNVERIFIED`.

### Phase 4B — Direct integrations — `IMPLEMENTED BUT NOT CONFIGURED`
Native API-key connectors (`integrations.ts`): Telegram send, Slack webhook, Discord (reuses Slack shape), Notion token search, Stripe balance/customers, WhatsApp Cloud send, Shopify orders, custom REST, outbound webhook. OAuth connectors (`oauth-connectors.ts`): Gmail, Drive, Sheets, Calendar, Outlook/Microsoft 365, Slack, Notion, GitHub, HubSpot — each needs `<PROVIDER>_CLIENT_ID/SECRET` env (none configured locally) + exact redirect URIs. Distinct from Composio-managed tools; do not double-count coverage.

### Phase 4C — Custom integrations / MCP — custom REST/webhook `COMPLETE AND VERIFIED` in code; MCP `MISSING`
Custom REST tools with JSON-schema validation + header templating (`tools.ts`/`tool-engine.ts`), custom webhook endpoints with signing/rotation/delivery log (`webhooks.ts`). **MCP client/server: no implementation, no UI claim found — `MISSING`** (must not be marketed as supported).

### Phase 5 — Browser automation — code `COMPLETE AND VERIFIED`; hosting `REQUIRES DEPLOYMENT INFRASTRUCTURE`; live `UNVERIFIED`
Real Playwright (`browser.ts`, 1,333 lines): chromium/firefox/webkit launch attempts with honest failure message, SSRF-checked navigation incl. route interception, ~40-step runner, extraction/scraping (incl. same-origin crawl within limits), screenshots/downloads to disk, live sessions in an in-memory `Map` per conversation, saved sessions as AES-encrypted `storage_state` in `browser_sessions`, in-process concurrency guard (default 2). Pagination/scheduled-scraping as first-class features: not found beyond workflow `browser` steps + schedules; crawl is bounded same-origin only.
Blocking issue: `Dockerfile` (Alpine) installs **no Playwright browsers or OS libraries**; Hostinger shared Node hosting is not a viable Chromium/worker host. Needs a VPS/container host with `playwright install --with-deps` (or remote browser service).

### Phase 6 — Delivery channels — `PARTIALLY IMPLEMENTED` (code-complete, unconfigured, duplicated)
One runtime, three front doors:
- **New delivery stack** (`delivery.ts` + `routes/delivery-public.ts`): clients, identities, deployments+versions, access channels (`link|whatsapp|telegram|widget`), password/OTP link sessions, onboarding invites, `handleInboundDeliveryMessage`, approvals queue, stats/activity. Private links, OTP, onboarding pages exist (`client-agent.tsx`, `onboard.tsx`).
- **Legacy deployments stack** (`deployments.ts` + `routes/public.ts`): public links, `/widget.js`, Telegram webhook per deployment, API-key `/api/v1` chat. Still mounted and functional in code.
- **Telegram Center** (`telegram-center.ts`): per-org bots, menus/versions, linking, groups, activity — separate bot registry again.
All converge on the central chat/agent runtime (verified by call graph), so cross-channel continuity is architecturally real (same conversations/memory tables), but the duplication is a maintenance/security-review hazard: three webhook surfaces, three bot-token stores. WhatsApp (`whatsapp.ts`): genuine Meta Cloud API adapter — credential verification against Graph API, HMAC webhook verification, send only reports success on Meta message-id, inbound/status parsing. Requires per-channel Meta app/phone/token/secret — `UNVERIFIED` live. Widget: `/widget.js` script + public chat routes exist.

### Phase 7 — Telegram & documents/OCR
**Telegram:** bot connect/validate/webhook register/test/rotate/pause/disconnect, link tokens, user linking, menus, groups, file/media intake, voice→STT hook, delivery receipts (`telegram-center.ts`, `telegram-menu.ts`, `telegram_update_receipts`). `COMPLETE AND VERIFIED` in code; live `UNVERIFIED` (needs bot tokens + public HTTPS webhook).
**OCR pipeline** (`ocr/`, ~3,061 lines + providers): ingest with signature validation + size caps, native extraction (PDF via unpdf, DOCX/XLSX/CSV/text), change-triggered OCR for scanned PDF pages (PDF.js + `@napi-rs/canvas` render), providers: self-hosted Tesseract.js, HTTP external endpoint, AI-vision. QR/barcode via ZXing from real files. Classification (heuristic keywords + optional AI), field/table extraction (native > heuristic merge), extractive summary, language detection (amh/tir Ethiopic scoring, eng/orm Latin scoring), review workflow, Telegram attachment ingest with untrusted-data delimiting for the agent, job-queued async processing with Telegram completion notify. **Gaps:** `orm.traineddata` is **absent** (`server/assets/tessdata/` has only eng/amh/tir) despite Afaan Oromoo being advertised — `orm` OCR via Tesseract is `BROKEN` until data is added (AI-vision/HTTP providers may cover it, UNVERIFIED). No dedicated test fixtures per language beyond `tests/fixtures/ocr-invoice.png`.

### Phase 8 — Workers — `PARTIALLY IMPLEMENTED`
Postgres queue (`jobs.ts`): `FOR UPDATE SKIP LOCKED` claim, attempts+backoff (≤900s), max 3 attempts then status `failed`, progress/cancel fields, 60s schedule+session sweep in the same process. Jobs survive restarts (DB-backed) and duplicates are mitigated at claim layer; OCR adds an in-process per-document lock. **Missing:** dead-letter queue/inspection (failed rows just sit), separate worker process/scale-out (single Node process polls; browser/OCR are CPU-heavy neighbours of the API), worker health endpoint beyond job listing, per-tenant concurrency/resource quotas. Handler registrations: OCR, Telegram fetch, workflows, webhooks, etc.

### Phase 9 — Storage & knowledge — `PARTIALLY IMPLEMENTED`
Storage driver abstraction: local disk under `DATA_DIR/uploads` (keys `orgs/{orgId}/knowledge/…`, documents `orgs/{orgId}/documents/…`) or hand-written SigV4 S3-compatible driver when `S3_BUCKET+S3_ACCESS_KEY_ID+S3_SECRET_ACCESS_KEY` set. **Current local env has `AWS_*` names, which the S3 driver does not read** → effectively local-disk only; object storage `IMPLEMENTED BUT NOT CONFIGURED` (verify bucket/prefix policy). Knowledge: upload/URL/paste ingest, PDF/DOCX/XLSX/CSV/text extraction, 1200-char chunks/200 overlap, pgvector `<=>` retrieval with ILIKE fallback, citations = source/document/chunk labels. **Default embeddings are lexical hashed bag-of-words (not semantic)** (`embeddings.ts`); real embeddings only via OpenAI-compatible providers, normalised to 1536 dims — switching provider invalidates mixed-dimension corpora (handle via re-embed). File deletion, org storage usage (`storage_bytes` records) exist; lifecycle/retention/backup of objects: `MISSING` in code.

### Phase 10 — Billing/usage — `PARTIALLY IMPLEMENTED`
Plans/limits/subscriptions tables + seed plans (`019–021`), usage metering from real `usage_records` (tokens/tools/agents/members/storage/STT), limit enforcement in services, billing overview UI. `changePlan` refuses paid plans without a configured payment provider and refuses direct upgrade when a non-manual provider is set (must use checkout). Payment adapters (`payment-providers.ts`) make real HTTP calls for Stripe/Chapa/Telebirr/CBE Birr (+PayPal type, manual), with HMAC webhook verification, checkout, status, refunds (Stripe). **Missing/UNVERIFIED:** no provider configured → `IMPLEMENTED BUT NOT CONFIGURED`; invoice *generation* from payments (tables exist; generation flow UNVERIFIED — likely manual/admin only), recurring subscription lifecycle/dunning, cost_usd always 0 so margins/profit per tenant are unknowable, browser/integration execution pricing absent.

### Phase 11 — Owner Console — `COMPLETE AND VERIFIED` in code; live `UNVERIFIED`
Platform-admin gated (`requirePlatformAdmin`): org list/detail/patch, suspend/reactivate, user status/admin flag, plans CRUD, manual plan assignment, global agents + platform-disable, platform usage, org deletion queue + purge (two-step `DELETE` confirm), provider health/enable, Composio settings, audit logs, system health (`admin.ts`, `admin-console.ts`, `admin-integrations.ts`, `admin-telegram` UI). Secrets shown masked (`api_key_hint`); no endpoint found returning decrypted tenant credentials to the console. Content exposure: org/agent detail views exist for support — access is audit-logged per service (verify each new endpoint keeps that property). Environment-variable management from console: only provider/Composio/billing settings in DB; true env vars remain host-level (correct).

### Phase 12 — Deployment — `PARTIALLY IMPLEMENTED` / `REQUIRES DEPLOYMENT INFRASTRUCTURE`
Node ≥20.12, single Express process serving API+client+worker; SSE streaming (no WebSocket anywhere — by design). Render blueprint + Hostinger runbook + Dockerfile exist. Blockers: Alpine image lacks Chromium deps; PGlite/local-disk assumptions conflict with multi-instance/hostless filesystems; in-memory rate-limit + live browser sessions + in-process worker all pin the app to one long-lived process; no CI (`/.github/workflows` absent), no deploy rollback (repeat deploy only), no backup automation, no error reporting/monitoring stack. Health/live+ready endpoints exist and are wired (`/health` used by Render).

### Phase 13 — Testing — `PARTIALLY IMPLEMENTED`, **not executed in this audit**
Custom `tsx` suites: `api` (964 lines), `ocr` (700), `delivery` (620), `browser` (494), `composio` (455), `telegram-center` (487), `ai-providers` (255), `document-codes` (112), `db-resilience` (89), `telegram-menu` (70). Wired in `package.json`: `test:api`, `test:ocr`, `test:documents`, `test:telegram`, `test:ai`, `test:db`. **Unwired:** browser, composio, delivery, telegram-menu suites. No `.skip`/todo markers found; composio suite has a live-key branch when `COMPOSIO_API_KEY` present. Classification: API/integration-style against a test DB + unit-ish provider/catalog checks; no load tests, no browser E2E runner config, no multi-tenant isolation suite identified. **Results: `UNVERIFIED` (not run — dependencies not installed and installation was out of scope).**

## 4. Cross-cutting defects & risks (prioritised)

1. **Credential vacuum** — production cannot boot from this env set; every external system is dark. (Config, not code.)
2. **Playwright hosting** — Docker/Hostinger paths will fail at first browser job. (Infra.)
3. **Owner-connection RLS bypass** — tenant safety is convention, not structure. (Security arch.)
4. **Triple Telegram/delivery stacks** — duplicated authz/webhook logic; new fixes must land 3× or drift. (Arch. debt.)
5. **`orm` OCR data missing** while advertised. (Broken claim.)
6. **Zero cost accounting** — `cost_usd=0`; cannot price, margin, or bill by consumption honestly. (Billing.)
7. **No backups/rollback/DLQ/CI/monitoring** — operational maturity gap. (Ops.)
8. **In-memory rate-limit + single-process worker/browser/OCR contention.** (Scale.)
9. **Lexical default embeddings** presented as knowledge search — works, but semantic quality claim would be false. (Product honesty.)
10. **STT provider test is a no-op call** (loads config, marks ok) — false-green diagnostics. (Bug.)
11. **Migration `022` skipped** — harmless if intentional, but verify no lost migration. (Hygiene.)
12. **Better Auth naming risk** — only Neon Auth bootstrap; avoid claiming Better Auth app auth. (Claim hygiene.)

## 5. What to approve next
The roadmap in `LUMO_PRIORITIZED_IMPLEMENTATION_ROADMAP.md` sequences: (1) secrets/hosting/tenant-isolation hardening, (2) AI/cost truth, (3) Composio+OAuth go-live, (4) browser host, (5) delivery consolidation + channel go-live, (6) OCR language completeness, (7) billing completion, (8) production ops. **Stopping here per instructions — no implementation without approval.**
