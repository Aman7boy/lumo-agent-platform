# Lumo — Production Readiness Scorecard

**No numeric score is given** — readiness percentages would be fabricated without a configured environment or executed tests. Verdicts below are evidence-based qualitative calls from source inspection. Live behaviour everywhere: `UNVERIFIED`.

| Domain | Verdict | Basis (short) |
|---|---|---|
| Boot & config | NOT READY | Prod secrets absent in this workspace; boot gate (correctly) refuses. |
| Auth & sessions | CODE-READY, UNVERIFIED LIVE | Custom scrypt/cookie/CSRF/MFA complete in code; mail + MFA enrolment unproven. Better Auth ≠ app auth. |
| Tenant isolation | CONDITIONAL | RLS sound on withTenant paths; owner-query bypass needs test proof (Stage 1 gate). |
| Database | CONDITIONAL | Schema/migrations real; no rollback/backups in repo — PITR must be proven. |
| AI runtime | CODE-READY, UNCONFIGURED | Real loop/tools/approvals; needs ≥1 key per provider + cost table. |
| Knowledge/RAG | CONDITIONAL | Works lexically by default; semantic needs provider embeddings. |
| Composio | UNCONFIGURED | Key absent; client+probe honest. |
| Direct/OAuth integrations | UNCONFIGURED | 19 connectors coded; 0 credential pairs present. |
| Browser automation | BLOCKED ON HOST | Engine real; Docker/Hostinger paths cannot run Chromium. |
| Delivery (link/widget) | CODE-READY, UNCONFIGURED | Both stacks coded; needs domain/mail verification. |
| Telegram | CODE-READY, UNCONFIGURED | ×3 stacks; pick one, cut over deliberately. |
| WhatsApp | UNCONFIGURED | Meta assets absent; adapter honest. |
| OCR/documents | CONDITIONAL | Pipeline real; orm data missing; per-language accuracy unmeasured. |
| Voice/STT | CONDITIONAL | Real calls; fake-green STT test to fix; ET languages unverified. |
| Jobs/workers | CONDITIONAL | DB queue survives restart; single-process, no DLQ. |
| Storage | CONDITIONAL | Local disk works; S3 driver unwired (env-name mismatch). |
| Billing/payments | NOT READY TO SELL | No provider configured; cost_usd=0; invoice lifecycle unverified. Paid upgrades correctly blocked. |
| Owner Console | CODE-READY | Broad admin surface, masked secrets; live UNVERIFIED. |
| Security ops | CONDITIONAL | Strong code controls; no monitoring/alerting/backup proof. |
| Testing | UNVERIFIED | Suites exist, 6/10 wired, **not run** in this audit. No isolation/load/E2E suites. |
| CI/CD & rollback | NOT READY | No CI, no deploy rollback, manual packaging only. |
| Observability | NOT READY | Logs+audit+health only; no error reporting/alerts. |

## Launch gates (all must pass; in order)
1. Stage 1: prod env boots, owner+MFA proven, Resend flows proven, cross-tenant test green, backup restore proven.
2. Stage 2: ≥3 AI providers live-smoke + non-zero reconciled costs.
3. Stage 4/8 host: Chromium proof **or** browser features explicitly disabled at launch.
4. Stage 5: one channel (link or Telegram) proven end-to-end with isolation test; WhatsApp only after Meta approval.
5. Stage 6: language-support matrix published = fixture-proven (fix orm claim).
6. Stage 7: sandbox→live payment purchase proven before paid plans are offered.
7. Stage 8: CI green on wired suites, alerts firing, restore drill on final host.

## Honest one-liner
Lumo's *codebase* is well past prototype — multi-tenant runtime, tools, approvals, channels, OCR, billing scaffolding and an owner console are real — but its *deployment* is at day-zero: no production credentials, no Chromium-capable host proven, no costed billing, and no executed test evidence in this audit. Stages 1–2 convert it from "buildable" to "demonstrable"; Stages 5–8 make it sellable. Nothing here was fabricated, and nothing in this scorecard should be quoted as a live-verified result.
