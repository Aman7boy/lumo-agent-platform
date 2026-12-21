# Lumo Automation — Security Audit

Date: 2026-12-21
Scope: Playwright browser automation changes in this task. This is a code and test review, not a penetration test of the production site.

## 1. Controls added or strengthened

### SSRF and network boundaries
- `assertPublicUrl` (`server/lib/ssrf.ts`) always blocks private, loopback, link-local, metadata (`169.254.169.254`), multicast and reserved addresses. It ignores `SSRF_ALLOW_PRIVATE`; that flag is only kept for the older `assertSafeUrl` path used by non-browser tools.
- Browser URL guard `assertBrowserUrl` checks scheme (http/https), SSRF rules, and the website's allowed domains on each navigation and redirect. Redirects are intercepted in the browser context and re-checked; a redirect off the allowlist fails the step.
- Domain matching is exact host or subdomain (`allowedDomains: ["example.com"]` allows `app.example.com`, not `example.com.evil.test`).
- A website pointing at a metadata endpoint is rejected with 400.
- The worker also runs behind the same guard when the test/private-network env flags are not set.

### Tenant isolation
- New tables `browser_websites`, `browser_approvals`, `browser_org_limits` have organization RLS policies and grants for the app role.
- Every browser service query filters by `org_id` through `withTenant`.
- Tests confirmed tenant B cannot list, edit or verify tenant A's websites/accounts, cannot approve tenant A's approvals, cannot read tenant A's artifacts, and gets 404 for tenant A's executions.
- Worker requests carry only the job payload for one organization; the worker has no tenant data store.

### Secret and session-state protection
- Browser account storage state is encrypted with AES-256-GCM using `MASTER_KEY`.
- API responses return safe metadata only: name, label, origin, login URL, status, timestamps, `hasSavedState`. Cookies and storage state are never returned by the list/create/update/verify/disconnect/reconnect responses.
- Disconnect (`revoked`) clears encrypted state and blocks use until reconnect.
- Worker token is sent as `Authorization: Bearer`, compared with `timingSafeEqual`, and is never returned to organization users. In Configuration Manager it is a secret field and masked.
- Worker refuses to start without `BROWSER_WORKER_TOKEN`.
- Worker holds storage state in memory only, returns state only when `collectSessionState` is requested by the backend for save/verify, and writes no database or tenant files.
- Artifacts are downloaded through `/api/browser/artifacts/:id/download` with tenant scoping; files are stored per organization directory.

### Approval enforcement
- `submit` always requires approval.
- `click`, `press`, `select_option` and similar steps require approval when selector/label matches sensitive keywords (send, publish, submit, pay, payment, purchase, buy, order, checkout, delete, remove, confirm, transfer, share, apply). Step-level `requiresApproval` is also supported.
- Approval creates a persistent row; approve requires `tool.approve` permission and tenant match; reject cancels without opening the browser.
- Tests showed the run pauses (`waiting_for_approval`), does not execute the browser step, resumes on approval, reaches the result page, and is cancelled on reject with no browser step run.
- Financial transactions and irreversible actions therefore cannot run silently.

### Worker authentication and exposure
- Every worker endpoint except `/v1/health/live` requires the Bearer token. Missing token and wrong token both return 401 (tested).
- Worker health/liveness do not expose storage state or tokens.
- Deployment guide requires HTTPS, firewall on the worker port, and a strong random token.

### Quotas, resource limits and cleanup
- Per-organization daily run limit, max concurrency, and max duration (`browser_org_limits` with env defaults). Over-limit runs fail with a clear error.
- Global `BROWSER_MAX_CONCURRENCY` and step/page/step-count/download-size limits apply.
- Hourly cleanup deletes expired artifacts/extractions and files and marks expired accounts.

### Audit and monitoring
- Audit entries for account create/update/delete/disconnect/verify, website changes, approvals and execution actions.
- Executions record organization, user, agent, workflow, browser account, timestamps, status, action log, error, artifacts and results.
- Platform admin endpoints expose worker health/capacity and limit overrides; they require platform admin access.

## 2. Controls deliberately NOT added

- No CAPTCHA solving, MFA bypass, stealth/anti-detection plugin, or bypass of website access controls.
- No password storage. Interactive login relies on a person signing in; only Playwright storage state is saved, encrypted.
- No automatic financial transactions. Sensitive actions wait for human approval.

## 3. Verified by tests

- Unauthenticated and wrong-token worker requests → 401.
- Worker workflow run with real screenshots, downloads, extraction, and artifact persistence.
- Worker down → health unavailable, run fails with worker error; worker restart → recovery.
- Approval pause/resume and reject/cancel with real browser.
- Tenant isolation for websites, accounts, approvals, executions and artifacts.
- Domain allowlist blocks a different website's domain and a different hostname on the same port; allowed hostname succeeds.
- Metadata endpoint website rejected.

## 4. Residual risks and recommendations

| Risk | Level | Recommendation |
| --- | --- | --- |
| `MASTER_KEY` compromise decrypts stored browser state | High | Keep `MASTER_KEY` only in host secrets; plan rotation (re-encrypt rows); restrict DB and env access. |
| Worker exposed without TLS or with weak token | High | Use HTTPS only, long random token, firewall/allowlist, keep worker patched. |
| Prompt-injected agent asks browser to do something sensitive | Medium | Approval gate covers submit/keyword actions; review `requiresApproval` for other risky sites and use site instructions to limit scope. |
| Domain allowlist includes broad shared-hosting domains | Medium | Register specific domains, not whole platforms like `*.vercel.app` or `*.sharepoint.com`. |
| Stored storage state in worker memory during a run | Medium | Worker is trusted infrastructure; use dedicated host, do not run untrusted code on it. |
| Real third-party sites change DOM or add challenges | Medium | Workflows fail honestly; person handles login/MFA; keep selectors accessible-first. |
| UI not manually reviewed in a real browser | Low | Do a UI walkthrough after deploy, especially approvals and account panels. |
| Existing production CSP/headers and rate limits not re-audited | Note | Prior security audits apply; no production settings were changed here. |

## 5. Production readiness checklist (operator)

- [ ] Set `BROWSER_WORKER_URL` and a strong `BROWSER_WORKER_TOKEN` on the backend; do not set `SSRF_ALLOW_PRIVATE` or `BROWSER_ALLOW_TEST_SITE` in production.
- [ ] Deploy worker with HTTPS, firewall, and restart policy.
- [ ] Confirm `GET /api/browser/health` shows worker connected and an available engine.
- [ ] Review organization limits and adjust via admin UI/API.
- [ ] Run one real workflow on an authorized site with a test account and verify artifacts/approval.
- [ ] Back up Neon and keep `MASTER_KEY` safe before enabling real accounts.
