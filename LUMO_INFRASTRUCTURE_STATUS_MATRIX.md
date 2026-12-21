# Lumo — Infrastructure Status Matrix

Statuses are the exact mandated vocabulary. "In code" = traced in source. Live operation is UNVERIFIED everywhere (no keys/host in this workspace; tests not run).

| # | Component | Status | Evidence / gap |
|---|---|---|---|
| 1 | Custom email/password auth, sessions, CSRF | PARTIALLY IMPLEMENTED | Code-complete (scrypt, hashed cookie sessions, revocation). Live UNVERIFIED. Email verify/reset need Resend working. |
| 2 | Better Auth (app login) | BROKEN (claim) / NOT APPLICABLE | No dependency/import. Only Neon Auth owner bootstrap via AUTH_URL. Do not claim. |
| 3 | MFA TOTP + recovery codes | IMPLEMENTED BUT NOT CONFIGURED | Code present; per-user opt-in. Live UNVERIFIED. |
| 4 | Registration, email verification, password reset | IMPLEMENTED BUT NOT CONFIGURED | Needs RESEND_API_KEY valid + sender domain. |
| 5 | Org roles/RBAC, invitations | COMPLETE AND VERIFIED (code) | 5 roles + platform flag; invite flows. |
| 6 | Org/user suspension enforcement | COMPLETE AND VERIFIED (code) | Middleware 403; staff exception. Login check. |
| 7 | Neon Postgres connectivity + pooling | IMPLEMENTED BUT NOT CONFIGURED | pg pool max10. DATABASE_URL name present locally; reachability UNVERIFIED. |
| 8 | PGlite embedded fallback | COMPLETE AND VERIFIED (code) | Dev/single-node only; not prod scale. |
| 9 | Migrations (28 files) | PARTIALLY IMPLEMENTED | Auto-run at boot; 022 missing; no down/rollback. |
| 10 | Backups / PITR / retention | MISSING (in repo) | No backup code. Depends on Neon settings — UNVERIFIED. |
| 11 | DB monitoring/alerting | MISSING | Health endpoints only. |
| 12 | Encryption at rest (app secrets) | COMPLETE AND VERIFIED (code) | AES-256-GCM + MASTER_KEY. No KMS. |
| 13 | Rate limiting | PARTIALLY IMPLEMENTED | In-memory fixed-window, single process only. |
| 14 | SSRF protection | PARTIALLY IMPLEMENTED | DNS private-IP block + redirect revalidation; SSRF_ALLOW_PRIVATE bypass exists. |
| 15 | Audit logging | COMPLETE AND VERIFIED (code) | recordAudit across services; admin viewer. SIEM absent. |
| 16 | Webhook signature verification | COMPLETE AND VERIFIED (code) | Composio/WhatsApp/payments/Telegram/outbound signing. |
| 17 | OpenAI / Anthropic / Gemini | IMPLEMENTED BUT NOT CONFIGURED | Native streaming+tools adapters. Needs per-org keys. |
| 18 | OpenAI-compatible providers (xAI, DeepSeek, Mistral, AI21, Groq, Together, Fireworks, Cerebras, OpenRouter, Perplexity, HF, Ollama, vLLM, LM Studio) | IMPLEMENTED BUT NOT CONFIGURED | Catalog implemented:true via compat transport. |
| 19 | Azure OpenAI / Bedrock / Vertex / Cohere | MISSING (honestly flagged) | implemented:false with reasons. |
| 20 | Structured outputs (JSON schema mode) | MISSING | No response_format handling found. |
| 21 | Provider failover | PARTIALLY IMPLEMENTED | failover_to + health in providers.ts; chat-path auto-failover UNVERIFIED. |
| 22 | Agent builder (config, versions) | COMPLETE AND VERIFIED (code) | agent_versions snapshots; permissions; memory modes. |
| 23 | Agent runtime (loop, tools, approval, SSE) | COMPLETE AND VERIFIED (code) | MAX_STEPS=5; 24h approvals; live UNVERIFIED. |
| 24 | Deployment publish/rollback (delivery) | COMPLETE AND VERIFIED (code) | Config-only rollback; conversations preserved. |
| 25 | Knowledge/RAG | PARTIALLY IMPLEMENTED | Real ingest/chunk/retrieve; default embeddings lexical, not semantic. |
| 26 | Memory (conversation/long-term/org) | COMPLETE AND VERIFIED (code) | Modes + summaries + retention migration. |
| 27 | Composio platform | IMPLEMENTED BUT NOT CONFIGURED | Real client; operational only post-probe; no key locally. |
| 28 | Direct API-key integrations (9) | IMPLEMENTED BUT NOT CONFIGURED | Telegram/Slack/Discord/Notion/Stripe/WhatsApp/Shopify/REST/webhook. |
| 29 | OAuth integrations (10) | IMPLEMENTED BUT NOT CONFIGURED | Needs `<P>_CLIENT_ID/SECRET` ×10 pairs + redirect URIs. |
| 30 | Custom REST tools + outbound webhooks | COMPLETE AND VERIFIED (code) | Schema validation, signing, delivery log, retry UI. |
| 31 | MCP client/server | MISSING | Zero matches in server/src. |
| 32 | Playwright browser automation | REQUIRES DEPLOYMENT INFRASTRUCTURE | Real engine; Alpine/Hostinger cannot run Chromium. Live UNVERIFIED. |
| 33 | Browser saved sessions (encrypted storage_state) | COMPLETE AND VERIFIED (code) | Tenant-scoped, AES encrypted. Live sessions in-memory only. |
| 34 | Scraping/crawl | PARTIALLY IMPLEMENTED | Bounded same-origin crawl; no pagination/scheduled-scrape product feature found. |
| 35 | Private agent links + OTP + onboarding | IMPLEMENTED BUT NOT CONFIGURED | delivery.ts code-complete; needs APP_URL/mail. |
| 36 | Website widget + public chat + /api/v1 API keys | COMPLETE AND VERIFIED (code) | Legacy deployments stack; live UNVERIFIED. |
| 37 | WhatsApp Cloud API channel | IMPLEMENTED BUT NOT CONFIGURED | Real Meta adapter; needs Meta app creds per channel. |
| 38 | Telegram delivery (deployment) | IMPLEMENTED BUT NOT CONFIGURED | Needs bot token + HTTPS webhook. |
| 39 | Telegram Center (bots/menus/linking/groups) | IMPLEMENTED BUT NOT CONFIGURED | Separate registry; duplicates delivery stack. |
| 40 | Telegram voice → STT | PARTIALLY IMPLEMENTED | STT providers real calls; test-provider is no-op; language claims uneven. |
| 41 | OCR native extraction (PDF/DOCX/XLSX/CSV/text) | COMPLETE AND VERIFIED (code) | unpdf/mammoth/exceljs paths. |
| 42 | OCR Tesseract eng/amh/tir | COMPLETE AND VERIFIED (2026-12-14) | WASM engine runs locally; 128 document tests pass; real Amharic, Tigrinya and English recognition measured. |
| 43 | OCR Afaan Oromoo (orm) via Tesseract | FIXED — CLAIM CORRECTED | No official orm model exists; orm is detection-only and is refused for OCR in the API, UI and Telegram menu. |
| 44 | OCR external HTTP / AI-vision providers | IMPLEMENTED BUT NOT CONFIGURED | Needs endpoint/key or org AI provider. |
| 45 | QR/barcode (ZXing), classification, fields/tables | COMPLETE AND VERIFIED (code) | Heuristic+optional AI; table merge native-first. |
| 46 | Job queue + retries + schedules | PARTIALLY IMPLEMENTED | DB-backed, survives restart; no DLQ, single-process worker. |
| 47 | Object storage (S3/R2/MinIO) | IMPLEMENTED BUT NOT CONFIGURED | Driver reads S3_*; local env has AWS_* only → local disk actual. |
| 48 | Billing plans/limits/usage metering | PARTIALLY IMPLEMENTED | Real usage_records; cost_usd=0; no price table. |
| 49 | Payments (Stripe/Chapa/Telebirr/CBE/manual) | IMPLEMENTED BUT NOT CONFIGURED | Real HTTP adapters; no creds → paid-plan purchase blocked by design. |
| 50 | Invoices/subscription lifecycle/dunning | PARTIALLY IMPLEMENTED | Tables + webhook event types; generation/recurring UNVERIFIED. |
| 51 | Platform Owner Console | COMPLETE AND VERIFIED (code) | Orgs/users/plans/agents/usage/deletions/health; secrets masked. |
| 52 | Health/live/ready endpoints | COMPLETE AND VERIFIED (code) | Wired in app.ts; Render healthCheckPath=/health. |
| 53 | CI/CD, deploy rollback, error reporting | MISSING | No .github/workflows, no Sentry-class dep, no rollback mechanism. |
| 54 | Distributed workers / scale-out | MISSING | In-memory rate-limit, live sessions, in-process jobs. |
| 55 | Tests (10 suites) | PARTIALLY IMPLEMENTED | 6/10 wired; not run in this audit → results UNVERIFIED. No load/E2E/isolation suite. |
