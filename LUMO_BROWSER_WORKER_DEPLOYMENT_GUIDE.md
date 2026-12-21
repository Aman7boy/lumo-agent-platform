# Lumo Browser Worker — Deployment Guide

Date: 2026-12-21

## 1. Why a separate worker

Hostinger shared hosting runs Node.js but cannot reliably launch Chromium. Lumo therefore keeps the web app, UI, database access and API on Hostinger, and sends browser jobs to a separate worker service over HTTPS.

```
Browser (user) -> Lumo backend on Hostinger -> HTTPS + Bearer token -> Browser worker -> Target website
```

- The backend owns all data: workflow executions, artifacts, extracted rows, encrypted browser account state.
- The worker has no database. It receives storage state in memory, runs Playwright, and returns screenshots/downloads (base64), extractions, logs and results.
- If the worker is down, Lumo reports browser health as unavailable and executions fail with an honest "Browser worker error" message. Nothing pretends to work.

## 2. Worker host requirements

- A Linux host (VPS/container) with Node.js 20+ (tested on Node 24).
- Chromium shared libraries and fonts (`npx playwright install --with-deps chromium`) or `firefox`.
- At least 2 GB RAM for 2 concurrent browser sessions (set `BROWSER_MAX_CONCURRENCY` to fit).
- Outbound HTTPS to target websites. No inbound database access is needed.
- HTTPS reverse proxy (Caddy, Nginx, or the platform's TLS) in front of the worker port. Do not expose plain HTTP to the internet.
- Optional: Xvfb only if you need headed runs or interactive login on the worker. Headless is the default for workflows.

## 3. Install on the worker

```bash
git clone <your-lumo-repo> lumo-worker
cd lumo-worker
npm ci
npx playwright install --with-deps firefox chromium   # add webkit only if needed
```

The worker entry point is `server/worker/browser-worker.ts` (script `npm run worker:browser`). For a built deployment, build first with `npm run build` if you run from `dist`, or run with `tsx` as in the script. Builds copy migrations but the worker never connects to a database.

On minimal Linux containers you may need extra system libraries for the browser (for example `libnss3`, `libatk1.0-0`, `libgbm1`, `libasound2`). `npx playwright install --with-deps` installs these on Debian/Ubuntu. This sandbox needed `LD_LIBRARY_PATH` pointing at `vendor/playwright-libs` for Firefox; a normal VPS does not.

## 4. Worker environment variables

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `BROWSER_WORKER_TOKEN` | yes | none | Shared secret. The worker refuses to start without it. |
| `BROWSER_WORKER_PORT` | no | `4100` | Listen port (put HTTPS proxy in front). |
| `BROWSER_WORKER_HOST` | no | `0.0.0.0` | Listen address. Bind `127.0.0.1` when the proxy runs on the same host. |
| `BROWSER_ENGINES` | no | `chromium,firefox,webkit` | Engines to try, in order. Use only installed ones, e.g. `chromium,firefox`. |
| `BROWSER_HEADLESS` | no | `1` | Headless mode. |
| `BROWSER_MAX_CONCURRENCY` | no | `2` | Concurrent browser sessions on this worker. |
| `BROWSER_MAX_DURATION_MS` | no | `300000` | Maximum run duration. |
| `BROWSER_TIMEOUT_MS` | no | `30000` | Default step timeout. |
| `BROWSER_EXECUTABLE_PATH` | no | none | Custom browser binary. |
| `BROWSER_LAUNCH_ARGS` | no | sandbox flags | Extra Chromium launch args. |
| `NODE_ENV` | no | development | Set `production` on a real worker. `BROWSER_WORKER_STANDALONE=1` lets the shared config load without database or app secrets. |

Generate a token with `openssl rand -hex 32`. Never commit it or put it in a workflow. Use the same value on the backend.

Start the worker:

```bash
NODE_ENV=production BROWSER_WORKER_STANDALONE=1 \
BROWSER_WORKER_TOKEN=<secret> BROWSER_WORKER_HOST=127.0.0.1 BROWSER_WORKER_PORT=4100 \
BROWSER_ENGINES=chromium,firefox npm run worker:browser
```

Use systemd, Docker restart policy, or your process manager so the worker restarts after a crash or reboot. One worker process handles `BROWSER_MAX_CONCURRENCY` runs; start more workers behind separate ports/URLs if you need more.

## 5. Put HTTPS in front

Example Caddyfile:

```
browser-worker.example.com {
  reverse_proxy 127.0.0.1:4100
}
```

Firewall: allow 443 from the internet (or from the Lumo backend only), block 4100 from the internet. Use a long random Bearer token; optionally add IP allowlisting for the Hostinger egress IPs at the proxy.

## 6. Configure the Lumo backend on Hostinger

Add these to hPanel Node.js app environment variables (or the secret manager), then restart the app:

| Variable | Example | Meaning |
| --- | --- | --- |
| `BROWSER_WORKER_URL` | `https://browser-worker.example.com` | Base URL of the worker. No trailing slash needed. |
| `BROWSER_WORKER_TOKEN` | same secret as worker | Sent as `Authorization: Bearer <token>`. |
| `BROWSER_WORKER_TIMEOUT_MS` | `30000` | Timeout for worker requests/health. |
| `BROWSER_ORG_DAILY_RUN_LIMIT` | `500` | Default daily runs per organization. |
| `BROWSER_ORG_MAX_CONCURRENCY` | `1` | Default concurrent runs per organization. |
| `BROWSER_ARTIFACT_RETENTION_DAYS` | `30` | Daily cleanup deletes older artifacts/extractions. |
| `BROWSER_APPROVAL_TTL_HOURS` | `24` | Pending approvals expire after this. |
| `BROWSER_ENGINES` | `chromium,firefox,webkit` | Engines known to the backend (health comes from the worker). |

Keep existing production settings (`DATABASE_URL`, `MASTER_KEY`, `SESSION_SECRET`, `APP_URL`, `PLATFORM_OWNER_EMAIL`). Do not set `SSRF_ALLOW_PRIVATE` in production. Do not set `BROWSER_ALLOW_TEST_SITE` in production.

Per-organization overrides can be set by a platform admin with `PUT /api/admin/browser/limits/:orgId`.

Optional per-organization setting: in Configuration Manager, an organization admin can select "Remote browser worker" (`playwright_worker`) for the `browser_automation` provider and enter the worker URL and token. That overrides the platform default for that organization. A platform admin can instead keep one shared worker through the env vars above.

## 7. Verify the deployment

1. Worker liveness without auth (returns 200):
   `curl -s https://browser-worker.example.com/v1/health/live`
2. Auth is enforced:
   `curl -s -o /dev/null -w "%{http_code}" https://browser-worker.example.com/v1/health` → `401`
3. Worker health with token:
   `curl -s -H "Authorization: Bearer $BROWSER_WORKER_TOKEN" https://browser-worker.example.com/v1/health` → JSON with `status: "available"` and an engine.
4. Backend health: sign in, call `GET /api/browser/health` → `status: "available"`, `runtime.adapter: "playwright_worker"`, `worker.connected: true`.
5. Run a manual workflow that opens a public test page and takes a screenshot. Check the execution and artifact download.
6. Stop the worker. `GET /api/browser/health?probe=1` should show `unavailable` and a new run should fail with a worker error. Start the worker again; health and runs should recover.

## 8. Operations and troubleshooting

- **Worker unavailable**: backend health shows `connected: false` with the fetch error. Check the process, port, proxy and token.
- **401 from worker**: tokens differ or a proxy strips the `Authorization` header.
- **Engine not available**: run `npx playwright install --with-deps <engine>` on the worker and check `BROWSER_ENGINES`.
- **Browser crashes on small VPS**: reduce `BROWSER_MAX_CONCURRENCY` to 1, add swap, install missing system libraries.
- **Timeouts**: increase `BROWSER_WORKER_TIMEOUT_MS` slightly above `BROWSER_MAX_DURATION_MS` if long runs are valid.
- **Logs**: the worker logs structured JSON to stdout. It never logs the token or storage state.
- **Upgrades**: restart the worker after updating code and run `npx playwright install` when Playwright version changes.
- **Cleanup**: run the worker as a non-root user; it keeps no files between runs except Playwright's browser cache. Screenshots/downloads live on the Lumo backend and are deleted by the hourly cleanup job.

## 9. Interactive login on a worker

Interactive login opens a visible browser window and needs a person at a display. A headless worker cannot do that. Two supported options:

1. **Import saved state**: the user signs in with their own browser and exports a Playwright storage state JSON (for example with a small local script), then calls `POST /api/browser/sessions/:id/reconnect` with `{ "storageState": ... }`. The backend encrypts it, sends it to the worker in memory, and verifies it by opening the site.
2. **Headed worker with a remote display**: run the worker on a host with Xvfb/noVNC and review this flow before using it. This was not tested here.

MFA and CAPTCHA are handled by the person during login. Lumo does not bypass them.
