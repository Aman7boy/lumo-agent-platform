# Automation Test Report — Real Playwright Execution

Date: 2026-12-12. All results below were produced by actually running the commands shown. No mocked browser, no simulated results.

## Environment

- Ubuntu sandbox, Node v24.22.1, kernel `4.19.0-gvisor` (gVisor).
- Playwright `^1.66.0`; binaries in `~/.cache/ms-playwright` (`chromium-1259`, `chromium_headless_shell-1259`, `firefox-1586`).
- System libraries extracted without root to `/tmp/pwlibs/root/usr/lib/x86_64-linux-gnu`, passed via `LD_LIBRARY_PATH`.
- **Chromium cannot load pages in this sandbox**: the gVisor kernel kills the renderer on navigation (exit 134/133, crashpad `incorrect payload size 0`, `/proc/self/maps` parse failures) despite 0 missing libraries and flags `--single-process --no-zygote --disable-dev-shm-usage --disable-gpu --no-sandbox`. `--version` and `--dump-dom about:blank` work. The health probe therefore truthfully reports Chromium unavailable.
- **Firefox 162.0 works fully** (navigation, title, extraction, screenshots) and is the verified engine in this VM. Chromium remains the preferred first engine on a normal host.

## Browser suite — `tests/browser.test.ts`

Command (restart-proof form; needs the libs in `PLAYWRIGHT_DEPLOYMENT_GUIDE.md`):

```
LD_LIBRARY_PATH=/tmp/pwlibs/root/usr/lib/x86_64-linux-gnu BROWSER_ENGINES=firefox,chromium timeout 280 npx tsx tests/browser.test.ts
```

The suite starts a controlled local test site (catalog with 3 products, form, table, dynamic page, download endpoint, 404), spawns the real API server on a temp PGlite DB (`BROWSER_ALLOW_TEST_SITE=1`, `SSRF_ALLOW_PRIVATE=1`, `JOBS_POLL_MS=400`), creates a 21-step browser workflow through the API, runs it through the real job worker, then exercises agent tools through `POST /api/tools/:id/test` (the same `executeTool` path the chat agent uses).

Final run output (tail):

```
Test site: http://127.0.0.1:50273
  PASS server boots with migrations applied
  PASS owner logged in
  PASS health endpoint responds — status=200
  PASS browser engine actually available (real launch probe) — firefox 162.0
     engines=[{"engine":"firefox","available":true,"version":"162.0"},
              {"engine":"chromium","available":false,"error":"probe page title mismatch: "}]
  PASS workflow created via API — status=201
  PASS workflow run queued — status=202
  PASS execution finished — status=success
  PASS execution succeeded
  PASS browser step logged with engine — ["firefox"]
  PASS all browser steps ok — 21/21
  PASS extracted 3 real products — [{"name":"Widget Alpha","price":"$19.99"},
        {"name":"Widget Beta","price":"$29.50"},{"name":"Gadget Gamma","price":"$42.00"}]
  PASS product names extracted / prices extracted ($19.99, $29.50, $42.00)
  PASS page text extracted
  PASS links extracted
  PASS table extracted — [[["SKU","Price"],["A1","10"],["B2","20"]]]
  PASS screenshot artifact recorded per step
  PASS download artifact recorded per step
  PASS artifacts listed for execution — 7 artifacts
  PASS screenshot artifact exists — 7528 bytes, PNG download through API OK
  PASS downloaded file content is real — FAKE INVOICE CONTENT 12345
  PASS extracted data rows stored — 4 rows
  PASS failed navigation/assertion reported as failure (not fake success) — status=failed
  PASS timeout execution marked timed_out or failed honestly — status=failed
  PASS long run is running before cancel — status=running
  PASS cancel endpoint accepted — status=200
  PASS execution stopped as cancelled — status=cancelled
  PASS browser_open tool registered (system builtin)
  PASS browser tools registered in tool registry — 32 tools
  PASS agent browser_open executed via tool engine — engine=firefox, url=http://127.0.0.1/
  PASS agent extracted 3 products via browser tool — Widget Alpha $19.99, Widget Beta $29.50, Gadget Gamma $42.00
  PASS agent product prices are real
  PASS agent get_page_title returned real title — detail "Title: Test Site"
  PASS agent browser_close executed
  PASS browser_scrape_url returned structured page data
  PASS tenant B cannot list tenant A artifacts — 0 leaked
  PASS tenant B cannot download tenant A screenshot — status=404
  PASS tenant B cannot read tenant A execution detail — status=404
  PASS unauthenticated health request rejected — status=401
  PASS session list does not expose secrets — {"sessions":[]}
  PASS browser artifacts stored under test data dir

Browser tests: 50 passed, 0 failed
```

Earlier failing iterations (kept for honesty): `download.suggestedFilename(...).catch is not a function` (fixed — `suggestedFilename()` is synchronous), `page.evaluate: __name is not defined` (fixed — page helpers passed as strings), `unterminated regular expression literal` / `'' string literal contains an unescaped line break` (fixed — backslash escapes removed from page-side strings; price scan rewritten without regex literals), agent product extraction empty (fixed — agent steps now always capture outputs under stable keys), `Unknown browser action: get_page_title` (fixed — aliases added).

## Regression suite — `tests/api.test.ts`

Command: `timeout 280 npx tsx tests/api.test.ts`
Result: **163 passed, 0 failed** (includes workflow create/run/log, RLS tenant isolation, auth, platform console).

## TypeScript

- `npx tsc -p tsconfig.json --noEmit` → exit 0
- `npx tsc -p tsconfig.client.json --noEmit` → exit 0

## Dev server / UI check

`npm run dev` proxy health `GET /api/health/live` → 200. In the full browser, signed in and opened Automations: page renders real DB metrics (0 automations), tabs (Automations/Executions/Browser sessions), and the health badge truthfully reported **"Browser engine unavailable on this host"** (chromium/firefox/webkit not available) because that pre-existing preview process runs without the Playwright library path — no fake green status. The New automation builder opened with the workflow form and browser-step editor (action list: open url, click, fill, type, select option, check, press, hover, scroll, wait for selector, submit, extract text/links/tables/products/page, screenshot, download file, reload, go back, assert title) plus Add browser step. I did not run a live automation from that preview process (its engine is unavailable by the probe); the verified path is the test suite above.

## Coverage vs required test list

| Required | Status |
|---|---|
| Launch real browser | PASS (Firefox; Chromium blocked by sandbox kernel — reported honestly) |
| Open site / navigate / title / text | PASS |
| Click, fill, select, check, submit form | PASS |
| Wait for dynamic content | PASS (`wait_for_selector` on `/dynamic`) |
| Extract table / links | PASS |
| Screenshot (real PNG via API) | PASS (7,528 bytes) |
| Download file (content verified) | PASS (`FAKE INVOICE CONTENT 12345`) |
| Failed navigation reported | PASS |
| Timeout reported | PASS |
| Cancel stops execution | PASS |
| Browser cleanup | PASS (context/browser closed in `finally`; live sessions purge) |
| API-created workflow → worker → steps → logs | PASS |
| Tenant isolation / unauthorized / secret non-exposure | PASS |
| Agent end-to-end (open → extract 3 products → prices) | PASS via tool-test endpoint (`executeTool` path) |
| Live external website | NOT TESTED (no live credentials/guaranteed egress in sandbox) |
| LLM-driven chat selection of browser tools | Implemented (registry + prompt guardrail); not exercised with a live LLM key in this run |
