# Lumo — External Services & Credentials Checklist

Rule: values are never written in reports/repo. Store in host env / Owner Console (encrypted) only. "Present locally" = env-var NAME seen in `.env.local` (validity UNVERIFIED; no live call made).

## Must-have to boot & operate (production)
| Var / asset | Purpose | Present locally (name) | Action |
|---|---|---|---|
| `DATABASE_URL` (+ pooled) | Neon Postgres | YES (name) | Confirm pooled string, `sslmode=require`, branch = prod. UNVERIFIED reachability. |
| `DATABASE_URL_UNPOOLED` | Migrations/admin ops | YES (name) | Keep for migrate sessions. |
| `MASTER_KEY` | AES-256-GCM all stored secrets; **losing/rotating orphans every credential** | NO | Generate `openssl rand -base64 32`; back up offline. |
| `SESSION_SECRET` | Cookie/CSRF security | NO | Generate `openssl rand -base64 48`. |
| `APP_URL` | HTTPS public origin: cookies, webhooks, links, OAuth redirects | NO | Set final domain before registering any OAuth/webhook. |
| `PLATFORM_OWNER_EMAIL` | Owner bootstrap (startup gate) | NO | Set + run bootstrap once; verify login + MFA enrol. |
| `NODE_ENV=production`, `PORT`, `HOST` | Runtime | — | Host-assigned port on Hostinger. |
| `DATA_DIR` | uploads (+PGlite dev) outside web root | NO | Persistent path; required if local-disk storage. |
| `RESEND_API_KEY` + sending domain | Verify/reset/OTP/invite email | YES (name; `re_…` format required else mail silently skipped) | Verify domain SPF/DKIM; send test. UNVERIFIED live. |

## AI / voice / OCR providers (per-org keys stored encrypted in DB; platform needs none by default)
| Service | Credential | Present | Notes |
|---|---|---|---|
| OpenAI / Anthropic / Gemini | API key per org provider | NO | Native adapters. |
| xAI, DeepSeek, Mistral, AI21, Groq, Together, Fireworks, Cerebras, OpenRouter, Perplexity, Hugging Face | API key per org | NO | OpenAI-compatible transport. |
| Ollama/vLLM/LM Studio | Reachable base URL (+optional key) | NO | Self-hosted; SSRF guard applies. |
| Azure OpenAI / Bedrock / Vertex / Cohere | — | — | NOT IMPLEMENTED in code; do not buy keys yet. |
| STT: OpenAI/Deepgram/Google/AssemblyAI | API key per org | NO | Google needs `?key=` API key w/ Speech API enabled. |
| TTS: ElevenLabs/OpenAI/Google/Deepgram/Cartesia/custom | API key per org | NO | Voice replies unavailable until set (UI says so honestly). |
| OCR HTTP endpoint (optional) | `OCR_HTTP_URL/KEY/LANGUAGES/FORMATS` | NO | Alternative to Tesseract/AI-vision. |
| Tesseract data | `TESSDATA_DIR` or vendored `server/assets/tessdata` | PARTIAL | eng/amh/tir present; **orm missing**. |
| Composio | `COMPOSIO_API_KEY` (env fallback) or Owner Console entry; `COMPOSIO_WEBHOOK_SECRET`; `COMPOSIO_BASE_URL` optional | NO | Use project key with connected-accounts write; probe must pass. |

## OAuth apps (register redirect = `{APP_URL}/api/integrations/oauth/callback` — confirm exact path in UI at setup)
`GOOGLE_CLIENT_ID/SECRET` (Gmail/Drive/Sheets/Calendar) · `MICROSOFT_CLIENT_ID/SECRET` (Outlook/M365) ·
`SLACK_CLIENT_ID/SECRET` · `NOTION_CLIENT_ID/SECRET` · `GITHUB_CLIENT_ID/SECRET` · `HUBSPOT_CLIENT_ID/SECRET`.
None present locally. Leave pairs blank = feature visibly unavailable (correct behaviour).

## Channels
| Channel | Assets needed | Present |
|---|---|---|
| Telegram bots | BotFather tokens per bot (stored encrypted), public HTTPS `APP_URL` for webhooks | NO tokens |
| WhatsApp Cloud | Meta app: phone_number_id, WABA id, permanent access token, app secret, verify token; webhook subscribe | NO |
| Website widget / private links | `APP_URL` domain, allowed origins/domains per channel | NO (config) |
| Email OTP for links | Resend (above) | name only |

## Payments (configure ONE to sell paid plans; `changePlan` blocks paid upgrades until then)
Stripe (`secret_key`, webhook secret; test via `/v1/balance`) · Chapa · Telebirr · CBE Birr · PayPal (type exists) · Manual bank transfer (no checkout URL). Store via Owner payment-provider settings (encrypted), never in repo. None configured here.

## Storage (choose one)
Local disk: `DATA_DIR` persistent volume. Object storage: `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_REGION`, `S3_ENDPOINT` (R2/MinIO ok), `S3_FORCE_PATH_STYLE`. NOTE: local `AWS_*` names do **not** feed this driver — set `S3_*` explicitly. Bucket policy must be private; keys prefixed `orgs/{orgId}/…` by app.

## Hosting / ops external accounts
Neon (project + prod branch + PITR/backups — verify in console) · Hostinger (Node app `agents.creovatehq.com`, SSL) OR container host (Render blueprint exists; Dockerfile needs Playwright build fix for browser features) · Optional: Redis (future scale-out), Sentry-class error reporting (absent), Uptime monitor on `/health`.

## Local env inventory (names only, from `.env.local`)
`RESEND_API_KEY`, `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `NEON_BRANCH`, `NEON_BRANCH_ID`, `NEON_FUNCTION_HOST_SUFFIX`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL_S3`, `AWS_REGION`. No `.env` file exists. Everything else above: **not configured**.
