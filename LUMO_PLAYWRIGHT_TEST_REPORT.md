# Lumo Playwright — Test Report

Date: 2026-12-21
Environment: Linux sandbox (gVisor), Node v24.22.1, Playwright Firefox 162.0 (`firefox-1586`), PGlite (embedded Postgres) for each test server. Real browser execution only; no mocks for browser steps.

## 1. Commands run

```bash
npm run typecheck          # tsc server + client
npm run build              # server + client build

LD_LIBRARY_PATH=$PWD/vendor/playwright-libs BROWSER_ENGINES=firefox,chromium \
  npx tsx tests/browser-engine.test.ts   # new suite

LD_LIBRARY_PATH=$PWD/vendor/playwright-libs BROWSER_ENGINES=firefox,chromium \
  npx tsx tests/browser.test.ts          # existing suite (regression)
```

The `LD_LIBRARY_PATH` is needed only in this sandbox for Firefox system libraries.

## 2. Results

| Check | Result |
| --- | --- |
| `npm run typecheck` | Pass (server + client) |
| `npm run build` | Pass (client bundle + server + migrations copied) |
| `tests/browser-engine.test.ts` | **73 passed, 0 failed** |
| `tests/browser.test.ts` (existing) | **50 passed, 0 failed** |

## 3. What was verified with real Playwright (new suite)

Test setup: a local test website started on `127.0.0.1` with a product catalog page, a search form that navigates to a result page, a data table, and a download link. Two servers were started: one local-engine instance, and one instance pointed at a separately spawned browser worker process (authenticated with a token). Test-only flags `SSRF_ALLOW_PRIVATE=1` and `BROWSER_ALLOW_TEST_SITE=1` were used so the browser could reach the local test site.

### Browser health
- Local server boots; health reports `available` with engine `firefox 162.0`.
- Worker-backed server reports `playwright_worker` adapter, worker connected, engine `firefox`.

### Websites and domain allowlist
- Register, list, update websites. Website pointing at `169.254.169.254` rejected (400).
- Website list shows session status (`no_account` → `connected`) and allowlist.
- Workflow on a website allowing only `example.com` cannot open the test site: fails with "not in the allowed domains".
- Workflow on a site allowing `127.0.0.1` cannot open `localhost` on the same port: fails (hostname mismatch).
- Workflow inside the allowlist opens the page and extracts the table successfully.

### Browser accounts (multiple per website)
- Two accounts created for the same website with labels; list shows safe metadata only (no `storage_state_enc`, no `storageState`); new accounts are `pending` with no saved state.
- Workflow using an authorized account runs and the execution records `browser_account_id`.
- Disconnect sets `revoked`; verify then returns 400.
- Reconnect with imported storage state verifies in a real Firefox, becomes `active`, updates website session status to `connected`.
- Account deleted.
- Tenant B cannot list, edit, or verify tenant A websites and accounts (0 leaked, 404).

### Scheduling
- Daily 09:30 `America/New_York` → next run `2026-12-22T14:30:00.000Z` = 09:30 local.
- Weekly Monday/Wednesday 08:00 `Europe/Berlin` → next run Wednesday 08:00 local.
- Monthly day 31 at 10:15 UTC → `2026-12-31T10:15:00.000Z`.
- Invalid timezone → 400.
- Pause clears `nextRunAt`; resume recomputes it.

### Approvals
- Workflow with `open_url`, `fill`, `select_option`, `check`, `submit`, `assert_text` pauses at `waiting_for_approval`; approval row has action `submit` and a reason; log shows the gate.
- Another tenant cannot approve (404).
- Approve → same execution resumes and completes; 6/6 browser steps ran; result text contains "You searched successfully."
- Approval is decided once; pending count returns to 0.
- Delete-like click (`#delete Delete record`) triggers approval with reason; reject cancels the execution and no browser step runs.

### Overview metrics
- Real counts: total automations 9, completed 3, failed 2, scheduled 3.
- Usage: runs today 6, daily limit 200, artifact count and bytes; recent activity non-empty; pending approvals 0.

### Browser worker service
- Worker starts; unauthenticated request → 401; wrong token → 401; correct token → health `available`, `firefox 162.0`.
- Workflow through worker extracts 3 products (`Widget Alpha $19.99`, `Widget Beta $29.50`, `Gadget Gamma $42.00`), a table (`A1`, `B2`), a screenshot and a downloaded file.
- Backend persisted 4 artifacts; step results link artifact ids; screenshot downloads as a 17,104-byte PNG; download text contains `WORKER INVOICE CONTENT 98765`; 2 extraction rows stored in backend DB.
- Agent tools via `/api/tools/:id/test`: `browser_open` (worker, firefox), `browser_extract_products` (3 products), `browser_close` — all succeeded.
- Tenant isolation for worker artifacts (0) and executions (404).

### Worker disconnection and recovery
- Worker killed → backend health `unavailable`, worker `connected: false`; new run fails with "Browser worker error: fetch failed" in about 0.5 s.
- Worker restarted → health `available`; recovery workflow with `open_url` + `assert_title` succeeds.

## 4. Existing browser suite (regression)

`tests/browser.test.ts`: 50 passed, 0 failed. Covers engine health, navigation, extract, form, download/upload, screenshots, error honesty, timeouts, and prior security checks.

## 5. Not tested / not verified

- **Chromium and WebKit**: Chromium did not start in this gVisor sandbox; only Firefox was available. The health checks and tests therefore prove Firefox. Verify other engines on the chosen worker/VPS.
- **Interactive manual login with headed browser + MFA**: needs a display; not exercised end to end.
- **Real third-party sites, real merchant/CRM portals, Google Sheets/Drive steps, Composio tools**: not tested here; only the local test site was used.
- **Webhook/event trigger live delivery**: existing workflow trigger code was not re-tested in this suite.
- **Automation UI**: typecheck and production build passed, but the page was not opened in a browser for a visual/click-through review.
- **Production deployment**: none performed.
