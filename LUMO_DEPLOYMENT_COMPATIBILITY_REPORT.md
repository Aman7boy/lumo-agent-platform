# Lumo — Deployment Compatibility Report

## What the app demands from its host
Node ≥20.12 (runbook), one long-lived Express process serving API + built SPA + SSE streaming + in-process job poller + OCR (WASM/PDF render) + Playwright Chromium; writable persistent disk for uploads (or S3); outbound HTTPS to many APIs; public HTTPS URL for Telegram/WhatsApp/OAuth/Composio webhooks; env secrets; Neon Postgres (prod). No WebSocket needed (SSE). Graceful SIGTERM/SIGINT shutdown handlers exist.

## Option A — Hostinger Business shared Node (`agents.creovatehq.com`, per `deploy/HOSTINGER.md`)
- Runbook is careful (isolation from `creovatehq.com`, manual hPanel steps because Hostinger API integration is read-only). Neon required; `DATA_DIR` outside web root.
- **Verdict: PARTIALLY COMPATIBLE for API/UI/chat/OCR-light; NOT COMPATIBLE for Playwright.** Shared Node hosts typically cannot install Chromium system libs, cap memory/CPU (Tesseract + PDF rendering + browser compete), and may kill/reap long-lived worker behaviour. Browser automation must be disabled or moved off-host there. Live status on Hostinger: UNVERIFIED (not probed).
- Risks: process restarts wipe in-memory rate-limit + live browser sessions (jobs in DB survive); upload disk quotas; single instance only (fits current architecture).

## Option B — Docker (`Dockerfile`, node:22-alpine)
- Build: `npm ci`, `vite build && tsc && copy-migrations`, runtime `npm ci --omit=dev`, `DATA_DIR=/data`, port 4000.
- **Defect: Alpine image installs no Playwright browsers/OS dependencies** → browser features fail at first launch with the code's honest "no Playwright browser binary launched" error. Fix requires Debian-slim base + `npx playwright install --with-deps chromium` (or remote browser grid) — deployment change, needs approval. Everything else is container-clean. Status: REQUIRES DEPLOYMENT INFRASTRUCTURE (browser), else IMPLEMENTED BUT NOT CONFIGURED.

## Option C — Render (`render.yaml`)
- Web service, starter plan, health `/health`, persistent disk `/var/data` 10GB, env sync:false secrets. Coherent with code (`DATA_DIR=/var/data`). Same Playwright caveat (needs custom image/deps; starter RAM likely too small for concurrent Chromium+OCR). Status: IMPLEMENTED BUT NOT CONFIGURED (no evidence Render env is populated; UNVERIFIED).

## Option D — VPS / container host with real Chromium (recommended for full feature set)
Debian/Ubuntu VM or Fly/Coolify-class host: Node 22, Playwright deps installed, ≥2–4GB RAM headroom for browser+OCR, persistent volume or S3, reverse proxy (Caddy/Nginx) TLS. Allows later split: API process + worker process (same image, `JOBS_ENABLED` separation if supported by config) and horizontal thinking. Status: REQUIRES DEPLOYMENT INFRASTRUCTURE.

## Cross-cutting compatibility notes
- **HTTPS/domain:** mandatory in prod config (`APP_URL` https). All webhook/OAuth registrations must match exactly; changing domain later breaks Telegram/WhatsApp/OAuth/Composio subscriptions.
- **Streaming:** SSE over proxies — disable response buffering/`proxy_buffering off` for `/api/*` chat streams or replies appear batched; long timeouts for OCR webhook inline window (60s default, then background+notify).
- **Health/readiness:** `/health`, `/api/health/live`, `/api/health/ready` exist; point platform probes there.
- **Migrations at boot:** every start auto-migrates — ensure DB user can DDL; test migrations on a Neon branch first; no rollback path (see security audit).
- **Secrets:** `MASTER_KEY` must be identical across restarts/redeploys; store in host secret manager; loss = rotate every tenant credential.
- **Backups:** none in repo. Minimum: Neon PITR enabled + periodic `pg_dump` to object storage + DATA_DIR/S3 versioning; restore drill before launch. UNVERIFIED today.
- **CI/CD & rollback:** MISSING (no workflows). Manual artifact deploy (`package:hostinger`) is the documented path; rollback = redeploy previous artifact + DB forward-fix only.
- **Resource limits to set:** upload `DATA_DIR` disk quota/alerts, job concurrency, browser concurrency (default 2 in-process), OCR timeouts (`OCR_TIMEOUT_MS` 120s default).
