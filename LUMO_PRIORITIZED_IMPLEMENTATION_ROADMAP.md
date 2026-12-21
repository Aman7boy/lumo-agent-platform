# Lumo — Prioritized Implementation Roadmap (no work starts without approval)

Order rationale: you cannot verify any feature until secrets+DB boot (Stage 1); AI runtime truth + cost (2) gates billing honesty (7); browser needs a real host before delivery demos rely on it (4 before 5); delivery consolidation (5) reduces security surface before public channels open; OCR language honesty (6) before marketing ET-language support. Deployment hardening (8) starts in parallel from Stage 1 essentials (backups/monitoring) and finishes last.

## Stage 1 — Critical foundation (auth, tenancy, DB, secrets, security)
Tasks: provision prod env (MASTER_KEY, SESSION_SECRET, APP_URL, OWNER, Neon pooled URL) per checklist; enable Neon PITR + scheduled dump + restore drill; decide migration discipline (branch-test migrations, document `022` skip); cross-tenant isolation test suite (2 orgs × all routes incl. owner-query paths) + owner-query allow-list lint; production refusal for `SSRF_ALLOW_PRIVATE`; confirm Resend domain auth + test verify/reset/OTP mail; enrol owner MFA; rotate any secret ever committed/shared.
Deps: Neon account, domain+TLS. Deliverables: bootable prod/staging with logged-in owner, isolation test report, backup restore proof. Acceptance: two test tenants cannot read each other's data via any sampled endpoint; restore drill succeeds; mail flows arrive. Complexity: Medium. Risks: MASTER_KEY loss; auto-migrate on boot surprises — mitigate with Neon branch rehearsal.

## Stage 2 — AI intelligence (providers, runtime, cost truth)
Tasks: connect one org each in OpenAI/Anthropic/Gemini + one OpenAI-compatible (e.g. DeepSeek/Groq) and run chat+tools+streaming smoke; verify/strengthen provider failover in chat path; implement price table → real `cost_usd` (keep estimates labelled); decide structured-outputs scope (code) or explicitly de-scope; set default embedding provider per workspace + re-embed path labelling (lexical vs semantic in UI).
Deps: Stage 1 keys. Deliverables: verified provider matrix (live dates), costed usage. Acceptance: same prompt/tools succeed on ≥2 native + 1 compat provider; usage shows non-zero cost reconciled to provider bill (±estimate tolerance). Complexity: Medium. Risks: provider rate limits; embedding dimension mixing.

## Stage 3 — Integration infrastructure (Composio, direct, OAuth)
Tasks: set Composio key via Owner Console, run probe to `operational`, subscribe webhook, execute one toolkit action end-to-end as an agent tool with logs+revoke test; register Google + Microsoft OAuth apps first (highest value), then Slack/Notion/GitHub/HubSpot as needed; verify one direct connector per type (Telegram send, Slack webhook, custom REST with schema+approval).
Deps: Stage 2 agent/tool approval flow; public APP_URL. Deliverables: live Composio + ≥2 OAuth connectors proven. Acceptance: connected account per tenant isolation spot-check; revoked account stops executions. Complexity: Medium. Risks: OAuth consent-screen verification timelines (Google); Composio key permissions (401/403 handling already coded).

## Stage 4 — Automation (Playwright host, workers)
Tasks: move browser to Chromium-capable host (fix Docker base image or VPS), install deps, smoke navigate/scrape/screenshot/download + saved-session login persistence; separate worker process if host allows; add DLQ view (failed jobs already queryable) + replay; per-tenant browser/job concurrency caps; scheduled workflow + browser-step soak test.
Deps: hosting decision (Stage 8 host choice made early). Deliverables: browser E2E proof run, worker ops notes. Acceptance: login-walled site session persists across restart (encrypted state), SSRF private-IP probe blocked, concurrency cap enforced. Complexity: Medium–High. Risks: Chromium memory; host process limits.

## Stage 5 — Agent delivery (links, Telegram, WhatsApp, widget)
Tasks: freeze legacy deployment stack (no new features); put clients/channels (delivery.ts) as the only new surface; migrate/configure private-link + OTP + onboarding flows; connect one Telegram bot per stack → migrate to Telegram Center or delivery channels (pick ONE, record decision), verify webhook secret, linking, group policy, file intake; WhatsApp: Meta app setup, webhook verify, send/receive test, template-message policy for >24h windows; widget embed test on external origin; approval inbox via delivery used by agents on all channels.
Deps: Stages 1–4; Meta review lead time for WhatsApp. Deliverables: one agent reachable identically via link+Telegram+WhatsApp+widget. Acceptance: same conversation continuity + usage attribution across channels; cross-client isolation test. Complexity: High (Meta/compliance). Risks: triple-stack drift during migration; WhatsApp policy.

## Stage 6 — Document intelligence (OCR completeness)
Tasks: ship `orm.traineddata` or remove orm from Tesseract claims (UI/copy); build real-file fixture set (en/amh/orm/tir × invoice/receipt/ID-ish docs, scanned PDF, photo) and score accuracy; fix STT test to really probe + verify ET-language STT per provider with audio fixtures; confirm AI-vision fallback policy per org; storage lifecycle (S3 per Stage 8).
Deps: Stage 4 worker capacity. Deliverables: language×provider accuracy table. Acceptance: published support matrix matches fixtures; Telegram photo→scan→agent answer demo in amh + en. Complexity: Medium. Risks: Tesseract quality on photos (pre/skew) — may need vision provider for photos.

## Stage 7 — SaaS operations (billing, Owner Console polish)
Tasks: configure one payment provider (Stripe first) in sandbox→live, checkout→webhook→plan activation E2E; invoice generation from payments + customer billing views; dunning/retry + downgrade scheduling; browser/integration/storage price hooks into cost_usd; Owner Console: alerts on failed jobs/security events (consume existing audit), quota overrides audit trail check.
Deps: Stage 2 costs. Deliverables: paid-plan purchase proven in test mode. Acceptance: sandbox purchase activates correct plan/limits; failed payment does not grant plan; usage invoice reconciles to usage_records. Complexity: Medium–High. Risks: webhook ordering/idempotency — billing_webhook_events table exists; verify dedupe live.

## Stage 8 — Production readiness (deployment, scale, observability)
Tasks: final host per compatibility report (splitting workers when RAM demands); CI pipeline running wired suites + new isolation suite on Neon branch; error reporting + uptime/job-lag/security alerts; backup automation + restore drill #2 on final host; load smoke (concurrent chats, OCR burst, browser cap); retention jobs (sessions, OTPs, webhook deliveries, audit export); runbooks (key rotation, suspend/purge, incident).
Deps: all prior. Deliverables: launch checklist signed. Acceptance: CI green, alerts fire on synthetic failure, restore from backup on clean host, p95 chat stream acceptable at target concurrency. Complexity: High. Risks: single-process ceilings — accept explicitly or fund Redis/worker split (G20).

**Explicitly NOT in roadmap unless promised:** MCP (G7), Azure/Bedrock/Vertex/Cohere (G9), structured outputs (G8) — each needs separate approval as new features.
