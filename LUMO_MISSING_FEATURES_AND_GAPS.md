# Lumo — Missing Features & Gaps (each item: exists / missing / why / deps / type / complexity / priority)

### G1. Production credential set for this environment
- Exists: boot gate requires DB/MASTER_KEY/SESSION_SECRET/APP_URL/OWNER email. Missing: all of them here (only Resend+Neon+AWS names in `.env.local`). Why: nothing external can be verified or launched. Deps: Neon DB, secret generation. Type: credentials+config. Complexity: Low. **P1.**

### G2. Object storage actually enabled
- Exists: SigV4 S3 driver. Missing: driver reads `S3_BUCKET/S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY/S3_REGION/S3_ENDPOINT`; local env provides unrelated `AWS_*` names → silently local-disk. Why: multi-instance/ephemeral hosts lose files; backups impossible. Type: config+external bucket. Complexity: Low. **P1.**

### G3. Playwright-capable host + image fix
- Exists: full browser engine. Missing: Chromium+OS libs in Dockerfile; Hostinger shared unsuitable. Why: every browser tool fails on current deploy paths. Type: deployment infra. Complexity: Medium. **P1 if browser is a launch feature, else P2.**

### G4. Provider keys per tenant (AI/STT/TTS/OCR-vision)
- Exists: encrypted per-org providers + catalog. Missing: keys (none in this env). Why: agents cannot run. Type: credentials. Complexity: Low (ops). **P1.**

### G5. Composio platform key + webhook subscription
- Exists: client, settings store, probe-gated operational status. Missing: `COMPOSIO_API_KEY` (or Owner Console entry) + public webhook URL. Why: 100+ toolkits dark. Type: credentials+config. Complexity: Low. **P2** (after Stage 2 verified).

### G6. OAuth app registrations ×10
- Exists: OAuth connectors. Missing: `<GOOGLE|MICROSOFT|SLACK|NOTION|GITHUB|HUBSPOT>_CLIENT_ID/SECRET` (10 pairs in example file; connectors list also Gmail/Drive/Sheets/Calendar/Outlook under Google/Microsoft apps) + matching redirect URIs in each cloud console. Why: Connect buttons must fail closed. Type: external accounts. Complexity: Medium (per provider). **P2.**

### G7. MCP (client and/or server)
- Exists: nothing (zero matches). Why it matters: only if product promises it — currently it must not be claimed. Type: code. Complexity: Medium–High. **P3 / NOT APPLICABLE unless promised.**

### G8. Structured outputs
- Exists: free-text + tool-call streaming. Missing: `response_format`/JSON-schema mode in adapters+runtime. Why: reliable parsers/extraction features. Type: code. Complexity: Medium. **P3.**

### G9. Azure/Bedrock/Vertex/Cohere adapters
- Exists: honest `implemented:false`. Missing: SigV4 (Bedrock), service-account OAuth (Vertex), Azure deployment routing, Cohere API. Type: code+accounts. Complexity: Medium each. **P3** (only if customers demand).

### G10. Cost accounting (`cost_usd`)
- Exists: token counts + estimated fallback. Missing: provider price table; writers default cost 0. Why: margins, usage-based billing, abuse economics all blind. Type: code+data. Complexity: Medium. **P1 for billing honesty.**

### G11. Invoice generation + subscription lifecycle/dunning
- Exists: invoices/payments/refunds tables, webhook event mapping, manual admin assignment. Missing: verified auto-generation from payments, renewal/dunning/retry, customer invoice views/downloads (UNVERIFIED). Type: code+payment creds. Complexity: Medium–High. **P2.**

### G12. Afaan Oromoo OCR data (`orm.traineddata`) — CLOSED 2026-12-14
- Resolved by correcting the claim: no official Tesseract `orm` model exists (tessdata and tessdata_best return 404). `orm` is now detection-only, removed from the default OCR languages, and refused by the engine, the documents page and the Telegram menu. Visible in `GET /admin/ocr` and `ocrCapabilities`. See `ETHIOPIAN_OCR_LANGUAGE_SUPPORT.md`.
- Remaining optional work: if a validated community `orm` model is ever added, measure it before advertising it.

### G13. STT truthfulness + language matrix
- Exists: real provider calls. Missing: test endpoint actually probes provider; Amharic/Oromo/Tigrinya support per provider is mostly `en`-only in `LANGUAGE_SUPPORT` while Google config passes alternatives — needs per-provider verification with real audio fixtures. Why: voice users in ET languages are a core use case. Type: code+tests+keys. Complexity: Medium. **P2.**

### G14. Delivery-stack consolidation
- Exists: 3 working stacks. Missing: single channel/bot/conversation source of truth, migration of legacy deployments/telegram-center bots. Why: triple security patching, confusing admin. Type: code. Complexity: High. **P2–P3** (freeze new features on legacy stack first).

### G15. WhatsApp go-live assets
- Exists: Meta Cloud adapter. Missing: Meta app, WABA, phone number id, permanent token, app secret, verify token, webhook subscription on `APP_URL`. Type: external+config. Complexity: Medium. **P2.**

### G16. Job DLQ, worker separation, quotas
- Exists: DB queue w/ retries. Missing: dead-letter view/replay, dedicated worker deployment, per-tenant concurrency caps, browser/OCR resource isolation. Type: code+infra. Complexity: Medium. **P2.**

### G17. Backups, migration rollback, restore drill
- Exists: transactional forward migrations. Missing: down migrations or expand/contract discipline, scheduled dumps/PITR verification, restore runbook test. Why: boot-time auto-migrate + no undo = outage risk. Type: ops+infra. Complexity: Medium. **P1.**

### G18. Observability (error reporting, metrics, alerting)
- Exists: structured logger, audit tables, health endpoints. Missing: Sentry-class reporting, uptime/latency alerts, job-lag alerts, security-event alerts. Type: external+config. Complexity: Low–Medium. **P1–P2.**

### G19. CI + full test wiring
- Exists: 10 suites, 6 wired. Missing: browser/composio/delivery/telegram-menu in scripts/CI; multi-tenant isolation suite; load tests; browser E2E. Why: regressions ship silently. Type: code+CI. Complexity: Medium. **P1 (wiring) / P2 (new suites).**

### G20. Distributed-readiness (rate-limit store, live browser sessions)
- Exists: single-process assumptions flagged in code. Missing: Redis-backed limiter, externalised/pinned browser sessions if scaling beyond 1 instance. Type: infra+code. Complexity: Medium. **P3** (avoid by staying single-instance + bigger box initially).

### G21. Semantic embeddings by default
- Exists: lexical fallback (honest in code comments/UI?). Missing: default provider embedding or clear product labelling + re-embed migration tooling when switching. Why: retrieval quality expectation gap. Type: config+code. Complexity: Low–Medium. **P2.**

### G22. Migration 022 mystery + repo hygiene
- Exists: 001–021, 023–029. Missing: confirmation 022 was intentionally skipped (no-op) vs lost. Also many stale root `*.md`/preview PNGs from prior claims. Type: verification+cleanup (needs approval). Complexity: Low. **P3.**

### G23. Scheduled scraping / pagination productisation
- Exists: bounded same-origin crawl in browser service + workflow browser steps/schedules. Missing: first-class paginated scheduled scrape jobs w/ diffing if promised. Type: code. Complexity: Medium. **P3 unless promised.**

### Duplicate/conflicting implementations (summary)
Telegram×3, delivery×2, auth naming×2, storage drivers×2 (fine), DB drivers×2 (fine), Discord connector reuses Slack-shape operations (verify payload differences live). See architecture map.
