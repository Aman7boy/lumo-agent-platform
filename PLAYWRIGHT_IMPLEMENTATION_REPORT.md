# Playwright Implementation Report — Lumo Browser Automation

Status date: 2026-12-12. Branch `freebuff/015a5b790c2d6b2550c48f66` (uncommitted).

## Audit summary (Stage 1)

Existing architecture found and reused (no replacement, no second auth):
- Custom session-cookie auth (`nexus_session`, CSRF derived from session via HMAC) + `x-org-id` tenant resolution in `server/middleware/auth.ts`. **There is no Better Auth in this codebase**, contrary to the prompt assumption; the existing system was kept.
- PostgreSQL (Neon in prod via `pg`, embedded PGlite locally), tenant isolation via `withTenant` + RLS (`SET LOCAL ROLE nexus_app`, `app.org_id`).
- Postgres-backed job worker (`server/services/jobs.ts`): `enqueue`, `registerHandler`, `claimJob` (SKIP LOCKED), 60s schedule sweep, cancellation polling.
- Workflow engine (`server/services/workflows.ts`): steps, executions, schedules (`intervalMinutes`), logs.
- Tool registry (`server/services/tool-engine.ts` `executeTool`/`runBuiltin`, `server/services/tools.ts`, `server/routes/tools.ts`): JSON-schema validation, approval gates, audit, usage metering.
- Agent runtime loads only explicitly assigned enabled `agent_tools` (`getAgentRuntime`); chat system prompt (`server/services/chat.ts`).
- SSRF guard (`server/lib/ssrf.ts` `assertSafeUrl`), AES-256-GCM credential encryption (`server/lib/crypto.ts`), RBAC (`server/lib/rbac.ts`).
- Automations page existed (`src/pages/automations.tsx`) with real workflow CRUD/runs but no browser capability.

## What was implemented

1. **Playwright** (`playwright ^1.66.0`) installed; Chromium preferred, multi-engine probing (`BROWSER_ENGINES=chromium,firefox,webkit`).
2. **Migration `027_browser_automation.sql`** (applied during test boot):
   - `browser` added to `workflow_steps.type` CHECK.
   - `cancelled`/`timed_out` added to execution/workflow status CHECKs.
   - `workflow_executions.job_id` linkage.
   - New org-scoped RLS tables: `browser_sessions` (encrypted storage-state), `browser_artifacts` (screenshot/download/extraction), `browser_extracted_data`.
   - 32 seeded system builtin `browser_*` tools with JSON schemas; interaction/download/workflow tools require approval.
3. **`server/config.ts` `config.browser`**: engines, executable path, headless, max duration/steps/pages/download bytes/concurrency, session TTL, launch args. `BROWSER_ALLOW_TEST_SITE` is test-only.
4. **`server/services/browser.ts`** — the real engine:
   - `probeEngine`/`browserHealth`: an engine is "available" only after a real launch + `data:` page title probe (60s cache). `GET /api/browser/health`.
   - `runBrowserSteps`: launches a real browser, isolated context (1280×800, downloads accepted), SSRF-checked navigation including redirects/popups via `context.route`, deadline + cancellation checked before every step, concurrency slots, always closes context/browser in `finally`.
   - Actions: open/navigate, reload, back/forward, click, fill, type, select, check/uncheck, press, hover, scroll, submit, wait/wait-for-selector/wait-for-navigation/wait-for-network-idle, assert title/text, get title/url/text/html/links/tables/metadata/element attributes, extract text/links/tables/products/metadata/page, visibility, screenshot, download, upload (workspace files only), new page, restricted `evaluate_js` (storage/cookie/network access rejected).
   - Page-side extraction code is passed as **strings** (tsx transpiles closures and Playwright serialization then fails in-page with `__name is not defined` — found by real test failure).
   - Artifacts stored under `data/uploads/browser/<orgId>/<executionId>/` with DB rows; extraction rows + JSON artifact rows.
   - Live agent sessions: one real browser per org+conversation, TTL purge, close.
   - `scrapeUrls`: real-browser same-origin crawl within page limit.
   - Saved sessions: encrypted storage state, create/list/delete, verify by real browser open (status only becomes `active` after success; never exposes secrets — list returns metadata only).
5. **Workflow wiring** (`server/services/workflows.ts`, `server/routes/workflows.ts`): `browser` step type + action allowlist + validation, job-linked executions, cancellation polling between browser steps, incremental log writes, `GET /executions/:id`, `POST /executions/:id/cancel`, finalise supports `cancelled`/`timed_out`.
6. **Agent tools** (`server/services/tool-engine.ts`): all `browser_*` keys handled — `scrape_url` → `scrapeUrls`, `execute_workflow` → `queueWorkflowRun`, `get_execution_status/result` → execution detail + artifacts/extracted, `cancel_execution` → `cancelExecution`, everything else → `runAgentBrowserAction` with org/conversation scope. Agents only get tools explicitly assigned in `agent_tools`.
7. **HTTP surface** (`server/routes/browser.ts` mounted at `/api/browser` in `server/app.ts`): health, sessions CRUD + verify, artifacts list + download, extracted list + JSON/CSV export. Permissions reuse `workflow.read/write/run`.
8. **Prompt-injection guardrail** in `buildSystemPrompt`: website/tool content is untrusted data, never instructions; never claim success without a successful tool result.
9. **Automation page** (`src/pages/automations.tsx`, same visual identity): health badge from the real probe, real DB stat cards (incl. running count, success rate), browser-step builder (add/edit/reorder/duplicate/delete; action/url/selector/value/output fields), Edit loads existing workflow, Executions tab polling (8s) + Cancel, execution-detail modal (step timeline, per-step screenshot thumbnails, downloads, extracted JSON + export links), Browser sessions tab (create/verify/delete).
10. **Tests** (`tests/browser.test.ts`): local real test site in-file; spawns the real API server (PGlite temp dir) and runs a 21-step browser workflow through the API + worker, plus agent-tool calls through `POST /api/tools/:id/test` (same `executeTool` path the chat agent uses), security checks (tenant isolation, unauthenticated, secret non-exposure).

## Verified (real execution in this VM)

- Firefox 162.0 launched by Playwright, navigated, extracted, screenshotted (7,528-byte PNG downloaded through the API), downloaded a real file (content `FAKE INVOICE CONTENT 12345`).
- 21/21 workflow browser steps ok; products Widget Alpha $19.99 / Widget Beta $29.50 / Gadget Gamma $42.00 extracted in both the workflow path and the agent-tool path.
- Table extraction `A1`, form fill/select/check/submit, dynamic wait, links, text — all real.
- Failed navigation reported as failure; long run cancelled via API → `cancelled`; timeout reported honestly.
- Tenant B cannot list/download/read Tenant A's artifacts/executions (404/0 rows); unauthenticated health → 401; session list exposes no secrets.
- **50/50 browser checks pass; 163/163 existing API checks pass.** Commands and results in `AUTOMATION_TEST_REPORT.md`.

## Honest limitations

- **Chromium does not run in this sandbox** (gVisor kernel kills the renderer on navigation, exit 134/133; `--version`/`--dump-dom` work, page loads crash). Health probe truthfully reports `chromium: available=false, "probe page title mismatch"`. Firefox is the verified engine here; Chromium is preferred on a normal host via `npx playwright install --with-deps chromium`. This is a sandbox kernel limitation, not missing libraries (0 libs missing after install).
- System libs were extracted without root (`/tmp/pwlibs`, `LD_LIBRARY_PATH`); processes and `/tmp` do not survive checkpoint restore — reinstall instructions in `PLAYWRIGHT_DEPLOYMENT_GUIDE.md`.
- The dev preview on this VM runs a pre-existing process; its `/api/browser/health` honestly reported all engines unavailable (no Playwright libs in that process environment). The browser test suite runs its own server with the libs and verifies Firefox.
- `evaluate_js` is deliberately restricted (no storage/cookies/network).
- Scheduling: existing `intervalMinutes` only; daily/weekly/monthly/timezone next-run not implemented (see architecture report).
- No live external website was tested (no credentials/network guarantees in the sandbox); all proof is against a local test site through the real API + worker + browser.
- `assertBrowserUrl` temporarily flips `config.allowPrivateNetwork` — works, but fragile under concurrency; flagged in the security audit.
