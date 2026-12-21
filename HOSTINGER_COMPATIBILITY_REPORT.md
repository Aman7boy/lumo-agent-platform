# Hostinger Compatibility Report — Lumo

Target: `https://agents.creovatehq.com` on Hostinger Business shared hosting, Node.js 22.
Method: repo inspection only (2026-12-13). Nothing was deployed. Hostinger-side limits marked UNVERIFIED where I could not test them from here.

## Verdict in one paragraph

Lumo's core web app (React frontend + Express API + Neon Postgres + SSE chat) fits a Hostinger Node.js Web App. Three parts do NOT fit shared hosting well and must not be promised: (1) Playwright browser automation, (2) always-on background work (it runs in-process and sleeps when the app sleeps), (3) long/heavy jobs under shared CPU/time limits. Those need a separate worker host later. The main website is a different app; this plan never touches it.

## Component-by-component

| Component | Needs | Hostinger shared | Verdict |
|---|---|---|---|
| Node.js 22 | `engines >=20.12.0` | Node 22 offered by hPanel (verify in your panel) | COMPATIBLE |
| npm install | `package-lock.json` present | npm available; pnpm NOT used by repo (no pnpm lockfile/workspace) | COMPATIBLE with npm. Do not force pnpm |
| React 19 + Vite 8 | Build to `dist/client` | Build-time only; runtime serves static files via Express | COMPATIBLE |
| Express 4 API | Long-lived HTTP server on `PORT` | Node.js Web App model fits | COMPATIBLE |
| SPA routing | Fallback to `index.html` | Implemented in `server/app.ts` (production static + catch-all excluding `api|health|widget.js`) | COMPATIBLE, no hPanel rewrite needed |
| SSE streaming chat | `text/event-stream` responses (`server/routes/agents.ts`, `server/routes/public.ts`); server `requestTimeout 300s` | Proxy buffering/timeouts are Hostinger-side settings | PARTIAL — must test one long reply after deploy. No WebSocket/`ws`/`socket.io` in repo, so no WS upgrade needed |
| PostgreSQL + pgvector | `pg` Pool via `DATABASE_URL`; migrations need `vector`, `citext`, role `nexus_app` | Use external Neon (pooled URL + `sslmode=require`). Do not assume Hostinger DB has pgvector | COMPATIBLE via Neon. UNVERIFIED until Neon project exists |
| Embedded PGlite fallback | File DB under `DATA_DIR/pg` | Works locally; single-connection, file-bound | NOT for production. Set `DATABASE_URL` always |
| Auth | Own cookie sessions: scrypt passwords (`server/services/auth.ts`), `nexus_session` cookie, `SESSION_SECRET`, `MASTER_KEY` encryption (`server/lib/crypto.ts`). No Better Auth package in `package.json` | Plain HTTP app + HTTPS cookies | COMPATIBLE. Do not set up Better Auth/JWKS for this deploy |
| HTTPS cookies | `Secure` + `SameSite=Lax` in production (`server/config.ts`); `trust proxy` on | Needs valid SSL on subdomain + `APP_URL=https://...` | COMPATIBLE after SSL install |
| Playwright / Chromium | Browser binaries + OS libs (libnss3, libgtk, etc.), launched via `playwright` (`server/services/browser.ts`) | Shared hosting: no system-package installs, limited `/dev/shm`, process limits. Chromium rarely launches here | NOT COMPATIBLE on shared. Expect `unavailable` in `/api/browser/health`. Needs separate worker/VPS/container host |
| Background worker | In-process `setInterval` poll (`server/services/jobs.ts`, `JOBS_ENABLED`, `JOBS_POLL_MS`) | Runs only while app process is awake. Idle shared apps sleep | PARTIAL — jobs persist in DB and resume on wake; add 1-min cron to `/health`. Not real-time. Separate worker if timing matters |
| Scheduled workflows | Same in-process worker | Same sleep caveat | PARTIAL (same as worker) |
| Long-running jobs (agent runs, OCR, PDF render) | CPU + up to 5-min browser/agent timeouts in code | Shared CPU caps + proxy timeouts (**UNVERIFIED** values on your plan) | PARTIAL — short jobs fine; long/heavy jobs may be cut. Test after deploy |
| Persistent files | `DATA_DIR/uploads` local disk by default; optional S3 via `S3_*` (`server/lib/storage.ts`) | Local disk persists only if folder survives redeploys/restarts in hPanel | PARTIAL — verify persistence after one restart. S3 removes this risk |
| OCR (Tesseract) | Vendored tessdata copied at build; `@napi-rs/canvas` PDF render | Native deps (`canvas`) must install/build on server in Mode A; prebuilt Mode B avoids server build | PARTIAL — prefer Mode B prebuilt package. Heavy scans are CPU-bound |
| Email (Resend) | `RESEND_API_KEY`, verified sender domain | Outbound HTTPS only | COMPATIBLE after domain verification. Send path UNVERIFIED until a test mail arrives |
| Composio / OAuth integrations | Outbound HTTPS; Composio key env-fallback or DB-stored; OAuth pairs `GOOGLE_*` etc. | HTTPS only; callback host is `APP_URL` | COMPATIBLE. Register `https://agents.creovatehq.com/api/integrations/oauth/callback` per provider enabled |
| AI providers | Keys stored encrypted in DB per workspace (no env keys in code) | Outbound HTTPS to provider APIs | COMPATIBLE. Add keys in UI after sign-in; env keys do nothing |
| Cron / keep-warm | hPanel Cron Jobs → `curl /health` each minute | Supported on Business shared (verify menu exists in your panel) | COMPATIBLE as wake-up only; cron does not run app code directly |

## Hostinger facts used (and their limits)

- Prior read-only API check (2026-11-23, in `deploy/HOSTINGER.md`): one Business plan, existing `creovatehq.com` Node.js website. My tools are read-only for Hostinger: they cannot create sites, upload, set env vars, or restart apps. All creates below are manual hPanel steps.
- `agents.creovatehq.com` did not resolve in DNS checks during inspection. It must be created first (see Deployment Guide §2). `creovatehq.com` resolves and serves the main site — that reachability check must stay 200 after every step.
- Exact shared-hosting caps (inode/CPU/memory/request timeout/proxy buffer) for your plan: **UNVERIFIED** from here. The report therefore marks time/CPU-sensitive items PARTIAL, not PASS.

## What needs a separate host later (do not promise on shared)

1. Playwright browser automation → VPS/container with `npx playwright install` + OS deps, or a browser service. Keep `BROWSER_*` defaults meanwhile; UI will honestly report unavailable.
2. Always-on worker / strict schedules → same separate host running only the worker, or a job queue service. Shared + cron-wake is best-effort only.
3. Very long agent/OCR jobs → separate host if Hostinger proxy/CPU cuts them in post-deploy tests.

## Pre-deploy checklist (from repo facts only)

- [ ] Subdomain `agents` created; DNS resolves; main site still 200.
- [ ] Neon project created; pooled `DATABASE_URL` ready; direct URL ready for one-time migrations.
- [ ] `MASTER_KEY` + `SESSION_SECRET` generated once and saved in password manager.
- [ ] Mode A or B build chosen (B recommended). `artifacts/lumo-hostinger.tar.gz` rebuilt if code changed (`npm run package:hostinger`).
- [ ] Env vars entered per `HOSTINGER_PRODUCTION_ENVIRONMENT.md` (required set complete, incl. `PLATFORM_OWNER_EMAIL`).
- [ ] SSL Active for `agents.creovatehq.com`; `APP_URL=https://agents.creovatehq.com`.
- [ ] After start: `/health` ok, `/api/health/ready` 200, login works, one AI provider test in UI, one long SSE reply tested, restart persistence tested, main site still 200.

## Evidence pointers

- Scripts/entry: `package.json` (`build`, `start`, `package:hostinger`), `server/index.ts`, `server/app.ts`.
- Config/secrets/cookies: `server/config.ts`. DB: `server/db/index.ts`, `server/config.ts` (`DATABASE_URL`, PGlite fallback).
- Worker: `server/services/jobs.ts`. Browser: `server/services/browser.ts`. Storage: `server/lib/storage.ts`.
- SSE: `server/routes/agents.ts`, `server/routes/public.ts`. Static/SPA: `server/app.ts` (production block).
- Older runbook with singular host `agent.creovatehq.com`: `deploy/HOSTINGER.md` — superseded on host spelling only; its Neon/migration/cron advice still applies.
