# Browser Automation Architecture — Lumo

## Overview

The existing Automation page (`src/pages/automations.tsx`) is the single interface. There is no separate Playwright dashboard. Browser execution reuses the existing Postgres job worker, workflow engine, tool registry, tenant isolation, credential encryption and session auth. No Supabase/Convex, no second auth system.

```
React Automations page
  ├─ GET /api/browser/health          → real launch probe (cached 60s)
  ├─ GET/POST /api/workflows          → workflow CRUD (browser steps validated)
  ├─ POST /api/workflows/:id/run      → enqueue job (202) ─┐
  ├─ GET /api/workflows/executions    → polling (8s)       │
  ├─ POST /api/workflows/executions/:id/cancel             │
  ├─ GET /api/browser/artifacts...    → screenshots/files  │
  └─ GET /api/browser/sessions...     → encrypted sessions │
                                                           ▼
Postgres job worker (server/services/jobs.ts, SKIP LOCKED claim)
  └─ workflow.run handler → runWorkflow(jobId)
       └─ browser step → runBrowserSteps (server/services/browser.ts)
            └─ Playwright launch (chromium → firefox → webkit, first that
               actually loads a probe page) → isolated BrowserContext
               → steps → artifacts/extraction rows + files
               → uploads/browser/<orgId>/<executionId>/

AI agent (chat loop, assigned tools only)
  └─ executeTool → runBuiltin browser_* → runAgentBrowserAction
       └─ live browser per org+conversation (TTL-purged), or
          browser_execute_workflow → queued workflow run
```

## Components

| Component | File | Role |
|---|---|---|
| Engine probe/health | `server/services/browser.ts` `probeEngine`/`browserHealth` | Real launch + page-title check; honest availability |
| Executor | `runBrowserSteps` | Isolated context, SSRF route guard, deadline/cancel checks, concurrency slots, guaranteed cleanup |
| Step actions | `executeStep` | Navigation, interaction, inspection, extraction, screenshot, download, upload, restricted JS |
| Live sessions | `getLiveSession`/`closeLiveSession`/`purgeExpiredLiveSessions` | One browser per org+conversation for agent tools |
| Scraper | `scrapeUrls` | Real-browser same-origin crawl, page-limited, structured extraction |
| Saved sessions | `browser_sessions` table + `createBrowserSession`/`verifyBrowserSession` | AES-256-GCM encrypted storage state; verify = real browser open |
| Artifacts | `browser_artifacts`, `browser_extracted_data` | Screenshots, downloads, extraction JSON; tenant-scoped files |
| Workflow engine | `server/services/workflows.ts` | `browser` step type, validation, job linkage, cancel polling, incremental logs, `cancelled`/`timed_out` |
| Tool registry | `server/services/tool-engine.ts` (`runBuiltin`) | 32 seeded `browser_*` tools; approval flags on interaction/download/workflow tools |
| HTTP API | `server/routes/browser.ts` | Health, sessions, artifacts, extracted (JSON/CSV export) |
| UI | `src/pages/automations.tsx` | Dashboard (real DB metrics), builder, executions + detail modal, sessions tab |

## Execution lifecycle

1. `POST /api/workflows/:id/run` enqueues a job; returns 202 with the execution.
2. Worker claims the job (`SKIP LOCKED`), creates the execution row (status `running`, `job_id` set).
3. Browser step calls `runBrowserSteps` with `isCancelled` (polls job progress) and `onProgress` (incremental log writes).
4. Engine pick: cached choice re-probed; else each configured engine probed with a real launch + `data:` page. Unavailable engines are reported, never faked.
5. Context created (1280×800, `acceptDownloads`), document requests re-validated through `assertBrowserUrl` (redirects and popups included).
6. Steps execute in order; outputs keyed by `outputVariable`; screenshots/downloads/extraction persisted per org.
7. Deadline exceeded → `timed_out`; cancel → `cancelled`; step error → `failed` (with engine + browserSteps in the log entry). Context + browser always closed; concurrency slot released.
8. Saved-session state persisted only on success.

## Agent tools

Seeded as system builtins in migration 027 (32 tools): open/navigate/reload/back/forward/close, click/fill/type/select/check/press/hover/scroll, title/url/text/html/links/tables/metadata/element-attributes/visible/screenshot, upload/download, scrape, execute_workflow/status/result/cancel. Registration does **not** grant access: agents only receive tools assigned via existing `agent_tools`. Tool-test endpoint (`POST /api/tools/:id/test`) exercises the same `executeTool` path with `approved:true` as the explicit test surface — verified in `tests/browser.test.ts`.

## Scheduling (honest status)

Existing infrastructure: `runDueSchedules` supports `intervalMinutes` only, swept by the job worker every 60s. Manual, agent-triggered (`browser_execute_workflow`) and webhook triggers exist through the workflow system. **Not implemented**: daily/weekly/monthly schedules, timezone-aware next-run computation, retry policies beyond existing job retries. The UI exposes interval scheduling only.

## Data model (migration 027)

- `workflow_steps.type` CHECK extended with `browser`; `workflow_executions.status`/`workflows.last_status` extended with `cancelled`, `timed_out`; `workflow_executions.job_id`.
- `browser_sessions(id, org_id, user_id, name, origin, storage_state_enc, status, last_verified_at, expires_at, ...)` — RLS tenant isolation; encrypted at rest; list API returns metadata only.
- `browser_artifacts(..., kind screenshot|download|extraction, file_path, mime_type, size_bytes, data)`.
- `browser_extracted_data(..., output_variable, kind, data JSONB)`.

## Configuration

`config.browser` (`server/config.ts`): `BROWSER_ENABLED`, `BROWSER_ENGINES` (default `chromium,firefox,webkit`), `BROWSER_EXECUTABLE_PATH`, `BROWSER_HEADLESS`, `BROWSER_MAX_DURATION_MS`, `BROWSER_DEFAULT_TIMEOUT_MS`, `BROWSER_MAX_STEPS`, `BROWSER_MAX_PAGES`, `BROWSER_MAX_DOWNLOAD_BYTES`, `BROWSER_MAX_CONCURRENCY`, `BROWSER_SESSION_TTL_MINUTES`, `BROWSER_ALLOW_TEST_SITE` (tests only), `BROWSER_LAUNCH_ARGS`.
