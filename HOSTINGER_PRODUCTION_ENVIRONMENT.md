# Hostinger Production Environment — Lumo

Target: `https://agents.creovatehq.com`. Enter these in the NEW Lumo Node.js app's env settings (or `.env` in its app root, mode 600). Never enter them on the main site's app. No secret values are printed here.

## Required — production refuses to start without these

Gate: `server/index.ts` (production) + `server/config.ts` (`loadSecrets`). Missing any one = exit with an error listing names.

| Variable | Enter | Why / rule |
|---|---|---|
| `NODE_ENV` | `production` | Turns on the gate, secure cookies, static frontend serving |
| `PORT` | Port hPanel assigns to this app (often `3000`) | Do not copy local `4000`. Use hPanel's port field/value |
| `HOST` | `0.0.0.0` unless hPanel says otherwise | Listen address (`config.host`) |
| `APP_URL` | `https://agents.creovatehq.com` | Must be HTTPS. Used for cookies, OAuth callbacks (`/api/integrations/oauth/callback`), Telegram/store links via request origin in prod |
| `DATABASE_URL` | Neon pooled string with `sslmode=require` | Real Postgres. Empty = falls back to embedded PGlite file DB — do NOT use that in production |
| `MASTER_KEY` | `openssl rand -base64 32` (generate once) | AES key for stored provider/OAuth/Composio secrets. Changing it later breaks existing encrypted rows |
| `SESSION_SECRET` | `openssl rand -base64 48` (generate once) | Signs login sessions. Changing it logs everyone out |
| `PLATFORM_OWNER_EMAIL` | Your owner email, lowercase | Production gate requires it. Account must already exist; bootstrap promotes it explicitly, never on signup |

Notes:
- `MASTER_KEY` alternative name `ENCRYPTION_KEY` is also accepted by the code. Use `MASTER_KEY` only. Do not set both.
- In development (not production) missing secrets auto-generate into `DATA_DIR/.dev-secrets.json`. That fallback never runs with `NODE_ENV=production`. A green local start proves nothing about these values.

## Strongly recommended

| Variable | Enter | Why |
|---|---|---|
| `DATA_DIR` | Absolute path outside `public_html`, e.g. `/home/u976061509/domains/agents.creovatehq.com/data` | Uploads (`DATA_DIR/uploads`) and any file fallback live here. Must persist across restarts/redeploys. Confirm the real path in hPanel |
| `JOBS_ENABLED` | `true` | In-process background worker (knowledge processing, scheduled workflows, retries) |
| `JOBS_POLL_MS` | `1500` (or leave unset) | Worker poll interval |
| `SSRF_ALLOW_PRIVATE` | `0` or leave unset | Never enable on a public server |
| `RESEND_API_KEY` | Production Resend key (starts with `re_`) | Email. Sender is `no-reply@<brand domain>` in code — that domain must be verified in Resend, or sends fail. Restart app after changing |

## Optional — set only if you use the feature

| Variables | Use when |
|---|---|
| `COMPOSIO_API_KEY`, `COMPOSIO_BASE_URL`, `COMPOSIO_WEBHOOK_SECRET` | Composio fallback. Preferred: Owner Console → System Settings → Integrations → Composio (DB value wins over env). Restart after env change |
| `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, `MICROSOFT_*`, `SLACK_*`, `NOTION_*`, `GITHUB_*`, `HUBSPOT_*` | Each pair enables that direct OAuth Connect flow. Leave empty to keep it unavailable. Register redirect `https://agents.creovatehq.com/api/integrations/oauth/callback` with each provider you enable |
| `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_REGION`, `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | S3-compatible file storage. Without bucket+key+secret, files stay on local disk under `DATA_DIR`. The code reads ONLY `S3_*` names — local `AWS_*` names in your dev files are ignored by this app |
| `AUTH_URL` or `NEON_AUTH_BASE_URL` | Owner-bootstrap sign-up helper only. Not login. Optional |
| `BROWSER_ENABLED`, `BROWSER_ENGINES`, `BROWSER_EXECUTABLE_PATH`, `BROWSER_HEADLESS` | Browser automation tuning. On shared hosting expect engines unavailable (see Compatibility Report). Keep defaults |
| `OCR_HTTP_URL`, `OCR_HTTP_KEY`, `OCR_HTTP_LANGUAGES`, `OCR_HTTP_FORMATS`, `OCR_HTTP_TIMEOUT_MS`, `OCR_HTTP_LABEL`, `OCR_TIMEOUT_MS`, `OCR_WEBHOOK_TIMEOUT_MS`, `OCR_PDF_RENDER_SCALE`, `TESSDATA_DIR`, `TESSERACT_CACHE_DIR` | External OCR endpoint / tuning. Optional |
| `SESSION_TTL_DAYS` (30), `MAX_UPLOAD_MB` (25), `RATE_LIMIT_WINDOW_MS` (60000), `RATE_LIMIT_MAX` (240), `AUTH_RATE_LIMIT_MAX` (20), `EMBEDDING_DIM` (1536), `LOG_LEVEL` (info), `RAG_CHUNK_SIZE`/`RAG_CHUNK_OVERLAP`/`RAG_TOP_K` | Tuning only; defaults in `server/config.ts` are safe. Do not change `EMBEDDING_DIM` after data exists |
| `WHATSAPP_GRAPH_VERSION`, `TELEGRAM_API_BASE`, `TELEGRAM_WEBHOOK_SYNC` | Advanced messaging overrides. Defaults are fine |
| `DB_APP_ROLE` | Defaults to `nexus_app`. Change only if you changed the DB role name |

## Do NOT set in production

- `JWKS_URL` / Better Auth values — no code reads them. Login is cookie sessions (see Compatibility Report).
- `DATABASE_URL_POOLED`, `DATABASE_URL_UNPOOLED`, `NEON_BRANCH*` — app reads only `DATABASE_URL`.
- `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL_S3`, `AWS_REGION` — app reads `S3_*` only.
- `GOOGLE_VISION_API_KEY`, `OCR_API_KEY`, `SEGALE_AI_API_KEY`, `NEON_API_KEY` — no app code reads these names. (`NEON_API_KEY` is ops-only.)
- Any `VITE_*`, `CLIENT_PORT`, `VITE_INTERNAL_PORT`, `API_PROXY_TARGET`, preview-host vars, `DEV_BOOTSTRAP`, `BROWSER_ALLOW_TEST_SITE` — dev/test only. `DEV_BOOTSTRAP` is hard-disabled in production regardless.
- Any `localhost` URL. `APP_URL` must be the public HTTPS host.

## AI provider keys (no env vars exist)

There is no env-based OpenAI/Anthropic/Gemini key in app code. Each workspace's provider keys are entered in the Lumo Providers UI and stored encrypted in the database with `MASTER_KEY`. After first sign-in, add one provider per workspace in the UI. Putting provider keys in hPanel env vars will do nothing.

## Cookies / HTTPS (verified in code)

- Production: cookie `nexus_session` with `Secure` + `SameSite=Lax` (`server/config.ts`). Requires HTTPS (`APP_URL=https://...` + SSL installed). Behind Hostinger's proxy, `trust proxy` is set in `server/app.ts`.
- `PREVIEW_ORIGIN` (SameSite=None mode) is a dev-preview feature. Do not set it in production.

## After changing values

Restart the Lumo Node.js app. Email config and storage driver are read once at boot. Composio DB settings refresh automatically; env-fallback changes need restart. Never rotate `MASTER_KEY` without a re-encryption plan.
