# Multi-channel E2E test report

Date: 2026-12-13. Environment: Linux, Node v24, PGlite (test database), local model stub.

## Commands and results

```
npx tsc -p tsconfig.json --noEmit          → exit 0
npx tsc -p tsconfig.client.json --noEmit   → exit 0
npx tsx tests/delivery.test.ts             → Delivery tests: 61 passed, 0 failed
npx tsx tests/api.test.ts                  → 163 passed, 0 failed
```

## What `tests/delivery.test.ts` runs

Boots the real API (`server/index.ts`) with a temporary PGlite DB and the real migration chain, plus a local OpenAI-compatible model stub. It then:

**A. Private link**
- Create provider, agent, approval-gated tool, client, deployment, publish v1.
- Public mode blocked without `publicAgent`.
- Locked link → 401; wrong password → 401; correct password → session.
- Chat through the real runtime; history stored; unknown conversation id empty.
- Sign-out revokes the session.

**B. Website widget**
- Domain allowlist rejects `evil-site.test`, accepts `client-site.test`.
- Chat works from the allowed origin, visitor is `verified: false`, tool executions stay at 0.

**C. Unified runtime**
- Link and widget messages are recorded against one deployment.
- Both reach the same agent row and provider.

**D. Approvals**
- Verified client message triggers `approvalRequired` with `APPROVE <code>`.
- Unknown code refused.
- Correct code executes the tool once (echo server received 1 request).
- Approval row ends `approved`.

**E. Identity**
- Identity created; WhatsApp number linked and marked verified.
- Duplicate link returns 409.

**F. Onboarding**
- Invitation opens without an account; verification honest without mail; completion issues a link session; client chats immediately.

**G. Security**
- WhatsApp HMAC valid/invalid/missing.
- Unknown WhatsApp/Telegram webhook → 404.
- Invalid Telegram token → rejected, no active channel.
- Cross-tenant reads → 404, empty approvals/deployments.
- Client suspension and deployment pause block access.

**H. Lifecycle**
- Publish history, rollback to v1, usage metering (`messages_7d > 0`).

## Not covered (no credentials)

- Real WhatsApp send/receive.
- Real Telegram bot message.
- Real email OTP delivery.
- Client-owned OAuth.

## Previously delivered tests still passing

`tests/browser.test.ts` was not re-run in this pass (it needs the Playwright library path); `tests/api.test.ts` (163) covers the existing platform and passed.
