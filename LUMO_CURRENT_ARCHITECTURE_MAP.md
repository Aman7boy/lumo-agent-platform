# Lumo — Current Architecture Map (as-built, verified from source)

## Runtime shape
```
Browser (React 19 SPA, Vite build → dist/client)
  │  fetch + SSE (no WebSocket)
  ▼
Express 4 single process  ── server/index.ts (boot: env gate → migrations → owner bootstrap → worker)
  ├─ /api/auth, /api/invitations, /api/orgs
  ├─ /api/agents, /api/conversations, /api/deployments
  ├─ /api/providers, /api/voice, /api/tools, /api/integrations
  ├─ /api/knowledge, /api/documents (OCR)
  ├─ /api/delivery, /api/telegram, /api/browser, /api/workflows, /api/webhooks
  ├─ /api/dashboard, /api/api-keys
  ├─ /api/public (+plans), /api/public/delivery, /api/v1 (API-key)
  ├─ /api/admin, /api/admin/telegram        [platform-admin only]
  └─ static dist/client + /widget.js + /health, /api/health/live|ready
Global: security headers/CSP (prod), CORS (open on public/v1), attachAuth, in-memory rate-limit
```

## Data & jobs
```
PostgreSQL (Neon via pg pool max10  |  PGlite embedded fallback)
  ├─ ~80 tables, 28 migrations (001–021, 023–029; 022 absent), auto-applied at boot, no rollback
  ├─ withTenant(): txn + SET LOCAL ROLE nexus_app + app.org_id → FORCE RLS tenant_isolation
  ├─ dbQuery/dbOne: owner connection → BYPASSES RLS (explicit org_id required)
  ├─ jobs table → in-process poller (1500ms default), SKIP LOCKED claim, retry ≤3, backoff ≤900s
  └─ pgvector chunks (1536-dim normalised) + ILIKE fallback retrieval
Storage: local disk DATA_DIR/uploads  OR  SigV4 S3 driver (S3_BUCKET+keys; AWS_* names NOT read)
```

## Request execution (traced)
```
UI page → lib/api.ts (auth cookie + CSRF) → routes/* (requireAuth/requireOrg/RBAC)
  → services/* (withTenant or owner query; audit write)
  → chat runtime (chat.ts): context(memory+knowledge) → provider stream (ai/*.ts)
      → tool loop ≤5 steps (tool-engine.ts): builtin | http | integration(Composio/direct/OAuth)
      → approval pause (24h, arg-bound) → resume
      → usage_records (tokens; cost_usd=0) + emitEvent → webhook_deliveries (signed POST)
  → DB tables → SSE frames to browser / send via Telegram|WhatsApp|widget back to client
Background: jobs poller → workflow runs/schedules, OCR process/fetch, webhook deliver, browser sweep
```

## External systems (all code-present, none configured in this workspace)
AI: OpenAI/Anthropic/Gemini native; OpenAI-compat (xAI, DeepSeek, Mistral, AI21, Groq, Together,
Fireworks, Cerebras, OpenRouter, Perplexity, HF, Ollama, vLLM, LM Studio); Azure/Bedrock/Vertex/Cohere = catalog-only.
Integrations: Composio REST v3.1 (platform key) · direct API-key connectors (9) · OAuth connectors (10).
Channels: Telegram Bot API (×3 stacks) · Meta WhatsApp Cloud · website widget/public links · email OTP (Resend).
Payments: Stripe/Chapa/Telebirr/CBE Birr HTTP adapters + manual. Browser: Playwright Chromium.
OCR: Tesseract.js (eng/amh/tir data present, orm absent) · HTTP OCR · AI-vision. STT: OpenAI/Deepgram/Google/AssemblyAI/custom. Voice: ElevenLabs/OpenAI/Google/Deepgram/Cartesia/custom (per-org keys).

## Duplication / known seams
- Delivery ×3: `deployments.ts`+`public.ts` (legacy) · `delivery.ts`+`delivery-public.ts` (clients/channels) · `telegram-center.ts` (bot registry/menus). One chat core underneath.
- Auth ×2 names: custom cookie auth (real) vs Neon Auth/Better Auth (owner bootstrap only).
- Two DB drivers, two storage drivers, native+OpenAI-compat AI transports — intentional adapters, keep.
- Single process hosts API + worker + OCR + Playwright → CPU/noisy-neighbour and one-instance pinning (rate-limit, live browser sessions in memory).

## Trust boundaries
Browser ──(cookie+CSRF / API key / channel OTP-link)──► API ──(RLS or org_id predicates)──► Postgres ──(pg)──► Neon
API ──(MASTER_KEY AES-GCM)──► encrypted secrets at rest · Webhooks verified HMAC · SSRF guard on outbound fetch/browser nav.
Weak seam: owner-connection queries bypass RLS; MASTER_KEY colocated with DB ciphertext.
