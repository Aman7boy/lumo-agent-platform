# Lumo Playwright Automation — Implementation Report

Date: 2026-12-21

## 1. Summary

Lumo already had a Playwright foundation (engine probing, a `browser` workflow step, 32 seeded `browser_*` agent tools, browser session and artifact tables). That foundation was kept and upgraded into a multi-tenant browser automation platform:

- Registered websites with domain allowlists and strict SSRF checks.
- Multiple named browser accounts per website with verify, reconnect, disconnect, delete, and interactive login endpoints.
- Real workflows with timezone-aware recurring schedules stored in the database.
- Approval gate for sensitive browser actions (submit, send, publish, pay, delete, and similar), with pause and resume of the same execution.
- A separate authenticated browser worker service for Hostinger shared hosting, where Chromium cannot run.
- Per-organization quotas and concurrency limits, hourly cleanup, admin monitoring, and an upgraded Automation dashboard.

All checks and tests ran on real Playwright Firefox 162.0. Chromium does not start in this sandbox (gVisor), so Chromium and WebKit are not verified here.

## 2. Existing features reused

- Node.js + Express backend, React + Vite frontend, Neon PostgreSQL (PGlite for tests).
- Authentication, organizations, RBAC permissions, CSRF, audit log.
- Background job queue (`jobs` table + polling worker) and persistent `workflows`, `workflow_executions`, `tools`, `browser_sessions`, `browser_artifacts`, `browser_extracted_data`.
- Composio and Google Workspace integrations (not changed).
- Environment Configuration Manager and provider catalog.
- Playwright engine selection/probing, workflow `browser` step, agent browser tools, artifact download and extraction endpoints.
- Existing browser test suite (`tests/browser.test.ts`, 50 checks) still passes unchanged.

## 3. New features implemented

### Websites
- `browser_websites` table: name, URL, category, login requirement, default account, default timeout, allowed domains, instructions.
- CRUD API and UI panel. Session status comes from the linked accounts (`no_account`, `pending_login`, `connected`, `expired`).

### Browser accounts
- Accounts belong to one organization and optionally one website. Several accounts can exist for the same website.
- Fields: name, account label, website, origin, login URL, status (`pending`, `active`, `expired`, `revoked`), expiry, last error, last verified time.
- Actions: create, verify, reconnect (with optional imported storage state), disconnect (clears encrypted state), delete, and interactive login start/complete/cancel.
- Storage state is encrypted with AES-256-GCM (`MASTER_KEY`). API responses expose only metadata and a `hasSavedState` boolean.

### Action library
The browser step engine supports 58 action names (including aliases), for example:
- Navigation: `open_url`, `go_back`, `go_forward`, `reload`, `new_page`, `wait_for_navigation`, `wait_for_selector`, `wait_for_network_idle`.
- Interaction: `click`, `fill`, `select_option`, `check`, `uncheck`, `press`, `hover`, `scroll`, `upload_file`, `download_file`, `submit`.
- Extraction: `extract_text`, `extract_html`, `extract_links`, `extract_tables`, `extract_products`, `extract_metadata`, `screenshot`.
- Assertions: `assert_title`, `assert_text`, `is_visible`.
- Restricted `evaluate_js` single-expression mode.

Sensitive-action detection is in `server/services/workflows.ts` (`sensitiveBrowserAction`): `submit` always needs approval; `click`, `press`, `select_option` and typed submit need approval when the selector/label matches keywords such as send, publish, submit, pay, purchase, buy, order, checkout, delete, remove, confirm, transfer, share, apply; a step can also set `requiresApproval: true`.

### Scheduling
- `server/services/schedule.ts` computes the next run for interval, daily, weekly (days of week) and monthly (day of month) schedules with IANA time zones using `Intl`.
- `next_run_at` is stored on the workflow row. The job queue reads due rows, so schedules survive restarts. Pause clears `next_run_at`; resume recomputes it.
- Legacy `intervalMinutes` schedules still work.
- Triggers already supported: manual, schedule, webhook (public token URL), event, agent-requested.

### Approvals
- Pausing a run stores `waiting_for_approval`, creates a `browser_approvals` row, records `resume_state`, adds a notification and audit entry.
- Approve queues the same execution with the approved step id; the run resumes at that step and does not ask again.
- Reject marks the approval rejected and cancels the execution without running the browser.
- Approvals expire after `BROWSER_APPROVAL_TTL_HOURS`.

### Worker service
- `server/worker/browser-worker.ts`: standalone Express service.
  - Requires `BROWSER_WORKER_TOKEN`; refuses to start without it.
  - Bearer token checked with constant-time compare; missing/wrong token gets 401.
  - Endpoints: `GET /v1/health/live`, `GET /v1/health`, `POST /v1/run`, `POST /v1/agent-action`, `POST /v1/scrape`.
  - Holds storage state only in memory, uses no database.
  - Returns inline artifacts (base64) and extractions; the backend stores them.
- Backend dispatches workflow runs and agent browser tools to the worker when `BROWSER_WORKER_URL` is set, or when an organization selects the `playwright_worker` provider adapter.

### Monitoring, limits, cleanup
- `GET /api/browser/overview`: real counts for automations, scheduled, running, completed, failed, pending approvals, usage (today/month, artifacts), recent activity.
- Per-org limits table `browser_org_limits` (max concurrent, daily run limit, max duration) with defaults from env.
- Hourly `browser.cleanup` job removes old artifacts and extracted rows, deletes files, and marks expired accounts.
- Admin: `GET /api/admin/browser/status`, `PUT /api/admin/browser/limits/:orgId`.
- UI selects automation accounts explicitly in the builder (`websiteId` + `sessionId`).

### Security changes
- `assertPublicUrl` always blocks private, loopback, link-local and metadata addresses, even when `SSRF_ALLOW_PRIVATE=1`.
- `assertBrowserUrl` checks scheme, SSRF rules, and the website's allowed domains (exact host match or subdomain of an allowed domain) on every navigation and redirect.
- Interactive login opens a headed browser only on a host with a display; on a worker deployment the API says so instead of pretending it works.
- No CAPTCHA/MFA bypass was added. No financial transaction runs without approval.

## 4. Database changes

Migration `server/db/migrations/036_browser_platform.sql`:
- New tables: `browser_websites`, `browser_approvals`, `browser_org_limits` (with RLS policies and grants).
- `browser_sessions`: added `website_id`, `account_label`, `login_url`, `last_error`, `login_started_at`; status now allows `pending`.
- `workflows`: added `next_run_at` + index.
- `workflow_executions`: added `user_id`, `agent_id`, `browser_account_id`, `resume_state`; status values extended (`queued`, `waiting_for_approval`, `waiting_for_user`, ...).
- `tools`: optional `websiteId` and `accountId` fields added to the seeded `browser_*` tool schemas.

## 5. New API endpoints

Browser (`/api/browser`):
- `GET /overview`
- `GET|POST /websites`, `GET|PATCH|DELETE /websites/:id`
- `PATCH /sessions/:id`, `POST /sessions/:id/verify`, `POST /sessions/:id/reconnect`, `POST /sessions/:id/disconnect`
- `POST /sessions/:id/login/start|complete|cancel`

Workflows (`/api/workflows`):
- `GET /approvals`, `POST /approvals/:id/approve`, `POST /approvals/:id/reject`

Admin (`/api/admin`):
- `GET /browser/status`, `PUT /browser/limits/:orgId`

Worker (separate service): `GET /v1/health/live`, `GET /v1/health`, `POST /v1/run`, `POST /v1/agent-action`, `POST /v1/scrape`.

## 6. Agent tools

The 32 seeded `browser_*` tools are unchanged and now run through the worker when configured. Browser tools accept optional `websiteId` and `accountId`. Workflow runs, agent browser actions and scrapes use the organization's authorized account and website allowlist.

## 7. Worker deployment requirements

See `LUMO_BROWSER_WORKER_DEPLOYMENT_GUIDE.md`. In short: a Node host that can run Playwright browsers, `BROWSER_WORKER_TOKEN`, HTTPS in front, and `BROWSER_WORKER_URL` + `BROWSER_WORKER_TOKEN` on the Lumo backend. Hostinger shared hosting runs only the backend and UI.

## 8. Environment configuration

New settings: `BROWSER_WORKER_URL`, `BROWSER_WORKER_TOKEN`, `BROWSER_WORKER_TIMEOUT_MS`, `BROWSER_ORG_DAILY_RUN_LIMIT`, `BROWSER_ORG_MAX_CONCURRENCY`, `BROWSER_ARTIFACT_RETENTION_DAYS`, `BROWSER_APPROVAL_TTL_HOURS`, plus existing `BROWSER_*` engine settings. The Configuration Manager catalog now includes the `playwright_worker` adapter with `workerUrl`, secret `workerToken`, `sessionTtlMinutes`, `screenshotRetentionDays`; the connection test calls `/v1/health` with the token. Organization users cannot read platform worker secrets.

## 9. Tests executed

- `npm run typecheck` (server + client): pass.
- `npm run build`: pass.
- `tests/browser-engine.test.ts` (new, real Firefox): 73 passed, 0 failed.
- `tests/browser.test.ts` (existing, real Firefox): 50 passed, 0 failed.

Details: `LUMO_PLAYWRIGHT_TEST_REPORT.md`.

## 10. Remaining limitations

- Chromium and WebKit were not verified in this sandbox; only Firefox 162.0 launched. The host/worker must run `npx playwright install` for the engines it needs and test health there.
- Interactive manual login (headed browser + MFA) needs a display (for example Xvfb) or a person's own browser exporting storage state. It cannot open a window on a headless worker. It was not exercised end to end here.
- Live third-party websites, real merchant/CRM portals, and OAuth/Composio flows were not tested; tests used a local test site under explicit test flags.
- No production deployment or infrastructure change was done. Hostinger needs the worker service provisioned by the operator.
- The Automation UI was typechecked and built, but no browser UI walkthrough was done in this environment; check it in a real browser after deploy.
- Schedules are processed by the polling job queue (default poll interval); a run may start a few seconds after its `next_run_at`.
- No CAPTCHA solving. A person must handle challenges through the login/approval flow.
