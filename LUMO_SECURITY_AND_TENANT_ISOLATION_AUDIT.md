# Lumo — Security & Tenant Isolation Audit (inspection only)

## Verified controls (in code)
- **Passwords/sessions:** scrypt; session tokens SHA-256-hashed at rest, httpOnly cookies, revocation/list; login lockout + `login_attempts`; CSRF = HMAC(session token) checked on mutations; TOTP MFA + recovery codes; email verify + reset tokens.
- **Secrets:** AES-256-GCM (`MASTER_KEY`), masked hints returned to UI, decrypted only in service layer.
- **Headers/CORS:** production security headers + CSP in `app.ts`; CORS wildcard only on `/api/public` and `/api/v1` (API-key surface) — authenticated app uses cookie origin checks in config.
- **SSRF:** `lib/ssrf.ts` resolves DNS and blocks private/loopback/link-local, revalidates redirects (`lib/http.ts` safeFetch), applied to custom HTTP tools, provider base URLs, browser navigation (route interception). Browser downloads land on disk — validate before any auto-open/execution path.
- **Webhooks:** outbound signed (`signPayload`); inbound verified — WhatsApp HMAC-SHA256 timing-safe, Composio HMAC + 10-min replay window, Telegram `x-telegram-bot-api-secret-token`, payments HMAC per provider.
- **Approvals:** tool executions requiring approval are bound to tenant+agent+tool+args hash with 24h expiry; expired approvals cannot execute (403) — good design.
- **Uploaded content:** OCR validates magic signatures vs declared format, size caps; document text handed to agent is delimited as untrusted data with anti-injection instruction.
- **Audit:** `recordAudit` on auth/admin/billing/document/integration mutations; owner console viewers exist.

## Tenant isolation — the central finding
Two access paths coexist:
1. `withTenant()` — transaction sets `ROLE nexus_app` + `app.org_id`; FORCE RLS policies (`tenant_isolation`) from `007_rls.sql` onward. **Sound.**
2. `dbQuery/dbOne` (owner) — **bypasses RLS**. Routes add ~no `org_id` predicates; each service query must. Spot-verified correct usages exist (OCR reads/deletes filter `org_id`; Telegram fetch filters deployment `org_id`; STT update/delete filter `org_id`), but there is no compiler/test guarantee across ~40 services. One missed predicate = cross-tenant read/write.

**Required hardening (roadmap Stage 1):** (a) automated cross-tenant tests hitting every route with two orgs; (b) lint/grep gate: owner queries only in an allow-list with mandatory org predicate; (c) medium-term: default-deny — make owner path require explicit `platformAdmin` or system-job justification.

## Findings ranked
| Sev | Finding | Status |
|---|---|---|
| High | Owner-connection RLS bypass across most services/routes — isolation by convention | PARTIALLY IMPLEMENTED control |
| High | `MASTER_KEY` decrypts everything; key + DB dump = all tenant/provider/bot credentials. No KMS/rotation runbook found | IMPLEMENTED, fragile ops |
| High | No backup/rollback/migration-down: a bad auto-migration at boot can brick prod; recovery depends on Neon PITR (UNVERIFIED) | MISSING |
| Med | In-memory rate-limit resets/multiplies per instance; auth brute-force protection weakens when scaled or restarted | PARTIALLY IMPLEMENTED |
| Med | `SSRF_ALLOW_PRIVATE` env bypass — must be unset/false in prod; add startup refusal in production | IMPLEMENTED BUT dangerous if set |
| Med | CORS `*` on public/v1 — acceptable for API-key/widget only; ensure no cookie-authenticated route is mounted there | Verify at deploy |
| Med | Three Telegram/delivery webhook surfaces — patch-one-forget-two risk; consolidate authz checks | PARTIALLY IMPLEMENTED |
| Med | STT test endpoint marks provider OK without calling it — operators may trust a dead provider | BROKEN diagnostic |
| Low | No security-event monitoring/alerting (login storms, cross-tenant probes invisible except audit tables) | MISSING |
| Low | Owner Console org/agent detail views expose operational metadata (masked secrets verified); keep audit-on-view | COMPLETE AND VERIFIED (code) |
| Info | Better Auth is NOT the app auth (Neon Auth bootstrap only) — avoid audit/compliance claims naming it | Claim risk |

## Per-area verdicts
AuthN: PARTIALLY IMPLEMENTED (custom, solid, needs live pen-test) · AuthZ/RBAC: COMPLETE AND VERIFIED in code · Tenant isolation: PARTIALLY IMPLEMENTED · Secrets: IMPLEMENTED BUT NOT CONFIGURED (no prod keys here) · Input validation: zod + schema-validated tools (COMPLETE AND VERIFIED in code) · SQL injection: parameterised queries throughout targeted search (no string-concat SQL found in sampled services) · Webhook verification: COMPLETE AND VERIFIED in code · Token expiry/revocation: sessions + approvals + link OTPs present.

*No penetration test was performed; no live tenant was probed. All live properties UNVERIFIED.*
