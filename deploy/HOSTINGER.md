# Lumo → Hostinger Business (`agents.creovatehq.com`)

> **Scope:** create one independent Node.js website for `agents.creovatehq.com`.
> Never edit `creovatehq.com`, `www.creovatehq.com`, its document root, its
> environment, its database, its DNS records, or its Node.js settings.

Verified account state (read-only Hostinger API, 2026-11-23):

| Item | Value |
| --- | --- |
| Hosting plan | `Business Web Hosting`, order `1009903014`, `hostinger_business_v3`, active |
| Domain | `creovatehq.com`, active, ID `33776862` |
| Existing website | `creovatehq.com`, `website_type: nodejs`, root `/home/u976061509/domains/creovatehq.com/public_html` |
| Hosting user | `u976061509` |
| Orders | 1 (`1009903014`) |
| VPS | none |

The Hostinger integration is **read-only** for this account: it can list
subscriptions/domains/websites/orders, read DNS, validate DNS, and generate free
subdomains. It has **no** endpoint to create a hosted subdomain, apply DNS,
create/configure a Node.js app, upload files, set env vars, or issue SSL.
Those steps below are therefore manual in hPanel.

---

## 0. Before you start (isolation guardrails)

- Do **all** work under `agents.creovatehq.com`; never open or save into
  `/home/u976061509/domains/creovatehq.com`.
- Do not edit any existing DNS record. A new subdomain record is additive.
- Do not change nameservers, email (MX/TXT), or `www`.
- After each step, verify `https://creovatehq.com` still returns 200.

---

## 1. Prepare the artifact locally

```bash
npm ci
npm run package:hostinger
```

Creates `artifacts/lumo-hostinger.tar.gz` containing `dist/`, `package.json`,
`package-lock.json`, `.env.production.example`, and `DEPLOY-README.txt`.
`dist/` includes the compiled server, built client, and SQL migrations.

---

## 2. Create the subdomain (hPanel)

1. hPanel → **Websites** → **Add website** (or **Subdomains** while
   `creovatehq.com` is selected).
2. Choose **Subdomain**, enter `agents`, domain `creovatehq.com`.
3. Document root should be
   `/home/u976061509/domains/agents.creovatehq.com/public_html`.
4. Create. Hostinger adds the single required DNS record automatically because
   the domain uses Hostinger nameservers. Do **not** add a second record for the
   same host.
5. Verify: after propagation, `dig +short agents.creovatehq.com` returns
   Hostinger's edge target and `https://creovatehq.com` is unchanged.

> If hPanel offers only "Add website → Node.js", choose that; the subdomain is
> created in the same flow.

---

## 3. Create the Node.js application (hPanel)

1. hPanel → **Websites** → `agents.creovatehq.com` → **Advanced** → **Node.js**
   (or **Node.js** in the website dashboard).
2. **Create application**:
   - Node.js version: **22** (if 22 is unavailable, use the highest offered and
     report it; the app requires >= 20.12).
   - Application root: the subdomain folder (ideally a non-public
     `.../agents.creovatehq.com/app`; startup file must be reachable from it).
   - Application URL: `agents.creovatehq.com`.
   - Application startup file: `dist/server/index.js`.
3. Upload the artifact contents to the application root (File Manager or SFTP),
   then run **NPM install** in hPanel, or over SSH:
   ```bash
   cd ~/domains/agents.creovatehq.com/app
   npm ci --omit=dev
   ```
4. Restart the application.

Do not point the application root at `public_html` of `creovatehq.com`.

---

## 4. Environment variables

Create `.env` in the application root (chmod 600) from
`.env.production.example`, or use hPanel's environment-variable UI if present.

Required:

| Variable | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `PORT` | the port hPanel assigns (often `3000`) |
| `APP_URL` | `https://agents.creovatehq.com` |
| `DATA_DIR` | absolute path outside `public_html`, e.g. `/home/u976061509/domains/agents.creovatehq.com/data` |
| `MASTER_KEY` | `openssl rand -base64 32` |
| `SESSION_SECRET` | `openssl rand -base64 48` |
| `RESEND_API_KEY` | optional |

Generate secrets on your own machine; paste only into the server env UI/file.

Persistent paths created automatically under `DATA_DIR`:
`pg/` (PGlite), `uploads/`, `.dev-secrets.json` (dev only).

---

## 5. SSL / HTTPS

hPanel → `agents.creovatehq.com` → **Security** → **SSL** → install the free
certificate (Auto SSL). Wait for `Active`, then force HTTPS. This does not
affect the certificate of `creovatehq.com`.

---

## 5b. Managed Postgres (required for this deployment)

The approval decision is managed Postgres via `DATABASE_URL`, so PGlite is not
used and the single-process constraint disappears.

Neon is the selected provider because it supports `pgvector` and `citext` on
every plan and its project owner role is a member of `neon_superuser`, which
allows the `CREATE ROLE nexus_app` statement in migration 007. Supabase Pro is
a compatible alternative.

1. Create a Neon project (region closest to the Hostinger data centre; EU is
   usually best for `creovatehq.com`).
2. In **Connect**, copy the **pooled** connection string, e.g.
   `postgresql://user:pass@ep-xxx-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require`.
3. Put it in the server's `DATABASE_URL` (hPanel env UI or `.env`, chmod 600).
   Do **not** paste it into chat or commit it.
4. Before the first app start, run migrations once over SSH using the
   **direct** (non-pooler) URL, so DDL and `CREATE ROLE` definitely run outside
   PgBouncer transaction pooling and concurrent processes cannot race:
   ```bash
   cd ~/domains/agents.creovatehq.com/app
   DATABASE_URL='<direct-url-without--pooler>' node dist/server/db/migrate.js
   ```
   Expect nine `migration applied` lines. Re-running is a no-op. Keep the
   **pooled** URL as the app's `DATABASE_URL`.
5. Confirm the role and extensions in the Neon SQL editor:
   ```sql
   SELECT rolname FROM pg_roles WHERE rolname = 'nexus_app';
   SELECT extname FROM pg_extension WHERE extname IN ('vector','citext');
   ```

Cost: Neon Launch is usage-based, roughly **$15–22/month** for a small
always-on database (0.25 CU + 1–5 GB storage). This is an external paid service
and is only created with your approval.

## 6. Background processing on shared hosting

- Telegram replies are computed **inside the webhook request**
  (`POST /api/public/telegram/:deploymentId`), so they work without a worker.
- The in-process worker (`JOBS_ENABLED`) drains the `jobs` table for knowledge
  processing, scheduled workflows, and webhook retries.
- Hostinger shared hosting may suspend an idle Passenger app. Add a **Cron Job**
  (hPanel → Advanced → Cron Jobs) every minute:
  ```
  curl -fsS https://agents.creovatehq.com/health >/dev/null
  ```
  This wakes the app so the worker resumes. Jobs are persisted in the database,
  so nothing is lost, but cadence is best-effort.
- With managed Postgres, more than one Passenger process is safe for the
execution engine (each process has its own pool); keep the cron in place so at
least one process is warm.

---

## 7. Post-deploy verification

Run after the app reports healthy:

```bash
curl -fsS https://agents.creovatehq.com/health
curl -fsS -o /dev/null -w '%{http_code}\n' https://creovatehq.com
curl -fsS -o /dev/null -w '%{http_code}\n' https://www.creovatehq.com
```

Then in the browser: register, log in/out, create a business, create an agent,
save settings, connect an AI provider, connect a Telegram bot (webhook
registers automatically), send a Telegram message, upload a voice note,
confirm conversation history, and confirm a second business cannot read the
first business's records. Restart the app and confirm data persists.

Record actual results; do not mark a check passed unless observed.
