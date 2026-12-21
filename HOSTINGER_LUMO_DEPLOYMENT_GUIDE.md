# Hostinger Lumo Deployment Guide

Target: `https://agents.creovatehq.com` — a NEW, separate Node.js Web App.
Status: preparation only. Nothing is deployed. Wait for your approval before any step below.

> Note: an older file `deploy/HOSTINGER.md` in this repo uses the host `agent.creovatehq.com` (singular). This guide and your latest instruction use `agents.creovatehq.com` (plural). Use the plural host everywhere below. Do not mix the two.

## 0. Protect the main website (read first)

- Your main site `creovatehq.com` already resolves and serves its own site. Do not touch it.
- Never edit: its files, its `public_html`, its DNS records, its SSL, its Node.js app, its env vars.
- Lumo gets its own subdomain, its own app root, its own env vars, its own database connection.
- After each step below, open `https://creovatehq.com` and confirm it still loads normally.

## 1. What Lumo is (from the repo)

- One app. One repo. Not a monorepo. One `package.json` at the root. No pnpm workspace.
- Frontend: React 19 in `src/` (Vite build).
- Backend: Express 4 in `server/` (TypeScript, compiled to `dist/server/`).
- Shared code: `shared/` (brand, types). Build output: `dist/client/` (frontend) + `dist/server/` (backend).
- One process serves both: on `GET /health` and `/api/*` it runs the API; in production it also serves the built frontend from `dist/client/` with SPA fallback (any non-API path returns `index.html`). See `server/app.ts`.
- Database: PostgreSQL via `pg` Pool when `DATABASE_URL` is set. Without it, a local embedded PGlite file DB under `DATA_DIR/pg`. Production must use managed Postgres (Neon). See Compatibility Report.
- Login: the app's own cookie sessions (scrypt passwords, `SESSION_SECRET`, `MASTER_KEY` encryption). There is no Better Auth package in this repo. Do not set up Better Auth for this deploy.

## 2. Create the subdomain and app in hPanel (manual — I cannot do this for you)

My Hostinger tools can only read websites and DNS. They cannot create a website, upload files, set env vars, or restart an app. You must do this in hPanel.

1. hPanel → Websites → Add website (or Subdomains under `creovatehq.com`).
2. Type: Subdomain. Name: `agents`. Domain: `creovatehq.com`.
3. Document root: `/home/u976061509/domains/agents.creovatehq.com/public_html` (confirm the user folder in hPanel if it differs).
4. Create it. Hostinger adds the DNS record automatically (domain uses Hostinger nameservers). Do not add DNS records by hand if hPanel already did.
5. Wait until `agents.creovatehq.com` resolves (check with the commands in §7). The main site must still work.

If hPanel offers only "Add website → Node.js", use that flow. The subdomain is created in the same flow.

## 3\.

| Field in hPane | Enter exactly |
| --- | --- |
| Node.js version | 22 (if 22 is not offered, pick the highest offered and tell me) |
| Application URL | `agents.creovatehq.com` |
| Application root | a separate folder, e.g. `/home/u976061509/domains/agents.creovatehq.com/app` — NOT the main site root, NOT `creovatehq.com/public_html` |
| Application startup file | `dist/server/index.js` |
| Package manager / install | npm (this repo has `package-lock.json`; there is no pnpm lockfile) |

hPanel → Websites → `agents.creovatehq.com` → Advanced → Node.js → Create application:

| Field in hPanel | Enter exactly |
|---|---|
| Node.js version | 22 (if 22 is not offered, pick the highest offered and tell me) |
| Application URL | `agents.creovatehq.com` |
| Application root | a separate folder, e.g. `/home/u976061509/domains/agents.creovatehq.com/app` — NOT the main site root, NOT `creovatehq.com/public_html` |
| Application startup file | `dist/server/index.js` |
| Package manager / install | npm (this repo has `package-lock.json`; there is no pnpm lockfile) |

Two install modes — pick ONE and be consistent:

- Mode A (build on Hostinger): upload the source (without `node_modules`, `dist`, `.git`), then in hPanel run install + build: `npm ci` then `npm run build`. Startup file stays `dist/server/index.js`.
- Mode B (prebuilt package, recommended): upload `artifacts/lumo-hostinger.tar.gz` contents to the app root, then run `npm ci --omit=dev`. The tar already contains `dist/`, `package.json`, `package-lock.json`, `.env.production.example`. Rebuild it any time with `npm run package:hostinger`.

Do not upload `node_modules` from your laptop. Do not upload `.env.local`. Do not upload `data/`.

## 4. Set production environment variables

In the Node.js app's env settings (or a `.env` file in the app root, permissions 600). Full list with rules: see `HOSTINGER_PRODUCTION_ENVIRONMENT.md`. Minimum to start:

- `NODE_ENV=production`
- `PORT=` the port hPanel assigns (often 3000 — use hPanel's port, not 4000)
- `APP_URL=https://agents.creovatehq.com`
- `DATABASE_URL=` pooled Neon string with `sslmode=require` (see §5)
- `MASTER_KEY=` generate once: `openssl rand -base64 32`
- `SESSION_SECRET=` generate once: `openssl rand -base64 48`
- `PLATFORM_OWNER_EMAIL=` your owner email
- `DATA_DIR=` absolute path outside `public_html`, e.g. `/home/u976061509/domains/agents.creovatehq.com/data`

Save `MASTER_KEY` in your password manager. If you ever change it, all stored encrypted secrets (AI provider keys, OAuth tokens, Composio key) become unreadable.

## 5. Database (Neon) — do this side step yourself

1. Create a Neon project (EU region is usually closest). Enable pgvector.
2. Copy the pooled connection string into `DATABASE_URL`.
3. Before first start, run migrations once with the direct (non-pooler) URL:
   `DATABASE_URL='<direct-url>' node dist/server/db/migrate.js`
4. Keep the pooled URL as the app's `DATABASE_URL` afterwards.
5. Do not use Hostinger's shared MySQL/PostgreSQL for this app unless you have verified pgvector + citext + role creation. Neon is the verified path in `deploy/HOSTINGER.md`.

The app also runs migrations automatically on every start (`initDb` + `runMigrations` in `server/index.ts`). The manual step above is only to avoid pooler/DDL races on first deploy.

## 6. SSL / HTTPS

hPanel → `agents.creovatehq.com` → Security → SSL → install the free certificate (Auto SSL). Wait for Active, then force HTTPS. This does not affect the main site's certificate.

Why it matters: `APP_URL` must be HTTPS or production mode refuses to start. Login cookies are `Secure` + `SameSite=Lax` in production (`server/config.ts`). Without SSL, login will not stick.

## 7. Start, keep-warm, verify

1. Restart the Node.js app in hPanel.
2. Add a cron job every minute (hPanel → Advanced → Cron Jobs) so an idle shared app wakes up:
   `curl -fsS https://agents.creovatehq.com/health >/dev/null`
3. Verify (record real results, do not assume):
   - `curl -fsS https://agents.creovatehq.com/health` → JSON `status: ok`, `database: ok`
   - `curl -fsS https://agents.creovatehq.com/api/health/ready` → 200
   - `curl -s -o /dev/null -w "%{http_code}" https://creovatehq.com` → 200 (main site untouched)
4. In a browser: open `https://agents.creovatehq.com`, register, log in/out, create a workspace and an agent, restart the app, confirm data persists.

## 8. Known limits on Hostinger shared (do not promise these)

- Playwright/Chromium browser automation: expect unavailable on shared hosting (no browser system libraries, no install rights). The app reports this honestly; agents that need a real browser need a separate worker host.
- Background worker: runs inside the same process (`setInterval` poll). If Hostinger suspends an idle app, jobs pause until the next request/cron wake. Jobs are saved in the database, so they resume; they are not real-time.
- Long agent replies stream over SSE (server-sent events) with a 300s request timeout in code. If Hostinger's proxy cuts idle/long responses sooner, long replies may end early. Test one long reply after deploy.
- File uploads go to `DATA_DIR/uploads` (local disk) unless you set the `S3_*` variables. Confirm `DATA_DIR` survives restarts/redeploys in hPanel.
- OCR: built-in Tesseract works from vendored data if present; heavy PDF work is CPU-bound on shared limits. External OCR endpoint is optional configuration.

Details and evidence: `HOSTINGER_COMPATIBILITY_REPORT.md`.

## 9. Rollback

- Stop/delete only the `agents` Node.js app. The main site is a different app and is not affected.
- DNS: remove only the `agents` subdomain record if you created one by hand. Never edit existing main-site records.
- Database: Neon data is separate. Deleting the app does not delete Neon.
